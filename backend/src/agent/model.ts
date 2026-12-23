import { modelAttempt } from '../feedback/execution';
import { span } from '../telemetry';
import { checkCompletion, FilteredCompletion, isFilterError } from './guardrails';
import type { OpenAI } from 'openai';
import { setTimeout as delay } from 'node:timers/promises';

export interface TurnFormat {
  reads: readonly string[];
  recommendation?: { stage: 'plan' | 'draft' | 'rank' | 'select'; tokens: number };
  answerOnly?: boolean;
  structured?: ReturnType<OutputContract['format']>;
}

// Per-consumer output contracts keep this transport usable by the isolated
// feedback worker, which has no dependency on the member agent or its tools.
export interface OutputContract {
  instructions: string;
  format(options: TurnFormat): {
    type: 'json_schema';
    json_schema: { name: string; strict: true; schema: Record<string, unknown> };
  };
  decode(raw: string): string;
}

interface RoutingBudget {
  readonly simple: boolean;
  fallbackUsed: boolean;
}

export interface ChatModel {
  readonly byTask?: boolean;
  complete(system: string, question: string, signal: AbortSignal, budget?: RoutingBudget, format?: TurnFormat): Promise<string>;
}

// The caller owns both the deadline and retry budget across the whole plan.
// All providers must be explicitly configured and approved for this context.
export class ModelRouter implements ChatModel {
  constructor(
    private readonly primary: ChatModel,
    private readonly fast?: ChatModel,
    private readonly fallback?: ChatModel,
    readonly byTask = false,
  ) {}

  async complete(system: string, question: string, signal: AbortSignal, budget: RoutingBudget = { simple: false, fallbackUsed: false }, format?: TurnFormat) {
    signal.throwIfAborted();
    const target = budget.simple && this.fast ? this.fast : this.primary;
    const start = performance.now();
    let route = target === this.primary ? 'primary' : 'fast';
    try {
      return await target.complete(system, question, signal, budget, format);
    } catch (error) {
      if (isFilterError(error)) throw new FilteredCompletion();
      const status = (error as { status?: number } | null)?.status;
      if (signal.aborted || budget.fallbackUsed || !status ||
        ![408, 429, 500, 502, 503, 504].includes(status)) throw error;
      const alternate = this.fallback && this.fallback !== target ? this.fallback : undefined;
      // Only a read-only member inference may retry in place. Never replay
      // an entire turn or retry a throttle on the same deployment.
      if (!alternate && (!format || status === 429)) throw error;
      budget.fallbackUsed = true;
      route = alternate ? 'fallback' : 'retry';
      if (!alternate) await delay(120 + Math.random() * 80, undefined, { signal });
      return await span(alternate ? 'model.fallback' : 'model.retry', () =>
        (alternate ?? target).complete(system, question, signal, budget, format));
    } finally {
      console.info('Model timing', { route, durationMs: Math.round(performance.now() - start) });
    }
  }
}

// The deployment ID is server configuration. Never put it or the caller's text in telemetry.
export function inference<T>(deployment: string, call: () => Promise<T>) {
  return span('model.call', () => deployment === 'gpt-6-luna' ? span('model.luna', call)
    : deployment === 'gpt-6.2-sol' ? span('model.sol', call)
    : deployment === 'gpt-6.3-astra' ? span('model.astra', call) : call());
}

export function generation(deployment: string, limit: number, deliberate = false) {
  return deployment === 'gpt-6-luna' || deployment === 'gpt-6.2-sol' || deployment === 'gpt-6.3-astra'
    ? { max_completion_tokens: deliberate ? limit + 900 : limit, reasoning_effort: deployment === 'gpt-6-luna' ? 'none' as const : 'low' as const }
    : { max_tokens: limit };
}

export class AzureChatModel implements ChatModel {
  constructor(private readonly client: Pick<OpenAI, 'chat'>, private readonly deployment: string,
    private readonly contract?: OutputContract) {}

  async complete(system: string, question: string, signal: AbortSignal, _budget?: RoutingBudget, format?: TurnFormat) {
    const contract = format && this.contract;
    const instructions = contract ? system + '\n' + contract.instructions : system;
    const stage = format?.recommendation;
    const settings = generation(this.deployment, stage?.tokens ?? 900,
      !stage && !!(contract || format?.structured) && this.deployment !== 'gpt-6-luna');
    const started = performance.now();
    const success = modelAttempt(this.deployment, settings.max_completion_tokens ?? settings.max_tokens!,
      settings.reasoning_effort ?? 'default', format?.answerOnly ? 'repair' : contract ? 'member' : 'json');
    const result = await inference(this.deployment, () => this.client.chat.completions.create({
      model: this.deployment,
      messages: [{ role: 'system', content: instructions }, { role: 'user', content: question }],
      response_format: contract && format ? contract.format(format) : format?.structured ?? { type: 'json_object' },
      ...settings,
    }, { signal, maxRetries: 0 }));
    if (stage) console.info('Recommendation inference', {
      stage: stage.stage, durationMs: Math.round(performance.now() - started),
      inputTokens: result.usage?.prompt_tokens, outputTokens: result.usage?.completion_tokens,
    });
    return span('model.decode', async () => {
      checkCompletion(result);
      const text = result.choices[0]?.message?.content;
      if (contract) { const decoded = contract.decode(text ?? ''); success?.(); return decoded; }
      if (!text) throw new Error('Missing model response');
      success?.();
      return text;
    });
  }
}
