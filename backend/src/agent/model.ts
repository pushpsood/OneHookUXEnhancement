import { checkCompletion, FilteredCompletion, isFilterError } from './guardrails';
import type { AzureOpenAI } from 'openai';
import { setTimeout as delay } from 'node:timers/promises';
import { MemberOutputError, turnFormat, unwrapTurn } from './memberOutput';

export interface TurnFormat {
  reads: readonly string[];
  answerOnly?: boolean;
}

interface RoutingBudget {
  readonly simple: boolean;
  fallbackUsed: boolean;
}

export interface ChatModel {
  complete(system: string, question: string, signal: AbortSignal, budget?: RoutingBudget, format?: TurnFormat): Promise<string>;
}

// The caller owns both the deadline and retry budget across the whole plan.
// All providers must be explicitly configured and approved for this context.
export class ModelRouter implements ChatModel {
  constructor(
    private readonly primary: ChatModel,
    private readonly fast?: ChatModel,
    private readonly fallback?: ChatModel,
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
      return await (alternate ?? target).complete(system, question, signal, budget, format);
    } finally {
      console.info('Model timing', { route, durationMs: Math.round(performance.now() - start) });
    }
  }
}

export class AzureChatModel implements ChatModel {
  constructor(private readonly client: AzureOpenAI, private readonly deployment: string,
    private readonly structuredTurns = false) {}

  async complete(system: string, question: string, signal: AbortSignal, _budget?: RoutingBudget, format?: TurnFormat) {
    const structured = this.structuredTurns && format;
    const instructions = structured
      ? system + '\nPlace the decision inside the "turn" property of the supplied JSON schema. Use null when no date range is needed.'
      : system;
    const result = await this.client.chat.completions.create({
      model: this.deployment,
      messages: [{ role: 'system', content: instructions }, { role: 'user', content: question }],
      response_format: structured ? turnFormat(format.reads, format.answerOnly) : { type: 'json_object' },
      max_tokens: 900,
    }, { signal, maxRetries: 0 });
    checkCompletion(result);
    if (result.usage) console.info('Model tokens', { input: result.usage.prompt_tokens, output: result.usage.completion_tokens });
    const text = result.choices[0]?.message?.content;
    if (!text) throw new MemberOutputError('reply');
    return structured ? unwrapTurn(text) : text;
  }
}
