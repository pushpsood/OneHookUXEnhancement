import { checkCompletion, FilteredCompletion, isFilterError } from './guardrails';
import type { AzureOpenAI } from 'openai';

interface RoutingBudget {
  readonly simple: boolean;
  fallbackUsed: boolean;
}

export interface ChatModel {
  complete(system: string, question: string, signal: AbortSignal, budget?: RoutingBudget): Promise<string>;
}

// The caller owns both the deadline and retry budget across the whole plan.
// All providers must be explicitly configured and approved for this context.
export class ModelRouter implements ChatModel {
  constructor(
    private readonly primary: ChatModel,
    private readonly fast?: ChatModel,
    private readonly fallback?: ChatModel,
  ) {}

  async complete(system: string, question: string, signal: AbortSignal, budget: RoutingBudget = { simple: false, fallbackUsed: false }) {
    signal.throwIfAborted();
    const target = budget.simple && this.fast ? this.fast : this.primary;
    const start = performance.now();
    let route = target === this.primary ? 'primary' : 'fast';
    try {
      return await target.complete(system, question, signal);
    } catch (error) {
      if (isFilterError(error)) throw new FilteredCompletion();
      const status = (error as { status?: number } | null)?.status;
      if (!this.fallback || this.fallback === target || signal.aborted || budget.fallbackUsed ||
        !status || ![408,429,500,502,503,504].includes(status)) throw error;
      budget.fallbackUsed = true;
      route = 'fallback';
      return await this.fallback.complete(system, question, signal);
    } finally {
      console.info('Model timing', { route, durationMs: Math.round(performance.now() - start) });
    }
  }
}

export class AzureChatModel implements ChatModel {
  constructor(private readonly client: AzureOpenAI, private readonly deployment: string) {}

  async complete(system: string, question: string, signal: AbortSignal) {
    const result = await this.client.chat.completions.create({
      model: this.deployment,
      messages: [{ role: 'system', content: system }, { role: 'user', content: question }],
      response_format: { type: 'json_object' },
      max_tokens: 900,
    }, { signal, maxRetries: 0 });
    checkCompletion(result);
    if (result.usage) console.info('Model tokens', { input: result.usage.prompt_tokens, output: result.usage.completion_tokens });
    const text = result.choices[0]?.message?.content;
    if (!text) throw new Error('Missing model response');
    return text;
  }
}
