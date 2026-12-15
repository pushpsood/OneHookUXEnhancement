import type { AzureOpenAI } from 'openai';

export interface ChatModel {
  complete(system: string, question: string, signal: AbortSignal): Promise<string>;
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
    const text = result.choices[0]?.message?.content;
    if (!text) throw new Error('Missing model response');
    return text;
  }
}
