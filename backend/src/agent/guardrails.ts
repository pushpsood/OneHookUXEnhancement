import type { ContextualModelResponse } from '../contextPrompt';
import type { ProductConnectionChatResponseContent as MemberAnswer } from '../generated/mrOneHookModels';

export const withheld = 'I couldn’t safely share that answer. I can help with a respectful next step or explain a OneHook feature without sharing private information.';
const refusal = { reply: withheld, mood: 'Neutral' } as const;
export class FilteredCompletion extends Error {}

// SDK errors may arrive instead of a completion. Inspect only the structured
// error fields, never the provider's text (which may echo the prompt).
export function isFilterError(error: unknown): boolean {
  if (error instanceof FilteredCompletion) return true;
  let current = error;
  for (let i = 0; i < 4 && current && typeof current === 'object'; i++) {
    const item = current as Record<string, unknown>;
    if (typeof item.code === 'string' && /^(?:content_filter|content_policy_violation|ResponsibleAIPolicyViolation)$/i.test(item.code)) return true;
    current = item.innererror ?? item.error;
  }
  return false;
}

// Inspect annotations even when the provider also returns a nonempty partial
// answer. A provider filter error is a refusal, never a reason to try another model.
export function checkCompletion(value: unknown) {
  const decision = (item: unknown): boolean => {
    if (!item || typeof item !== 'object') return false;
    const entry = item as Record<string, unknown>;
    return entry.filtered === true || entry.detected === true || !!entry.error || entry.severity === 'high' ||
      Object.values(entry).some(decision);
  };
  const result = value as { prompt_filter_results?: unknown; choices?: Array<{
    finish_reason?: string; content_filter_results?: unknown; message?: { refusal?: string | null }
  }> };
  if (decision(result.prompt_filter_results) || result.choices?.some(choice =>
    (choice.finish_reason !== undefined && choice.finish_reason !== 'stop') ||
    !!choice.message?.refusal || decision(choice.content_filter_results))) {
    throw new FilteredCompletion();
  }
}

const publicHosts = new Set([
  'onehook.club', 'www.onehook.club', 'www.geonames.org', 'creativecommons.org',
  'api.met.no', 'artsandculture.google.com', 'delhitourism.gov.in', 'hyderabad.telangana.gov.in',
  'karnatakatourism.org', 'maharashtratourism.gov.in', 'www.nationalgallery.org.uk',
]);

// This layer applies equally to direct replies, retrieved facts and model text.
// It supplements provider moderation with app-specific trust and consent rules.
export function unsafe(text: string, trustedStep?: MemberAnswer['nextStep']): boolean {
  // Ten hexadecimal digits occasionally look exactly like a phone number.
  // Exempt only the action code the server issued on this specific turn.
  const code = trustedStep?.kind === 'discover' ? trustedStep.code : undefined;
  const scan = code && /^[A-F0-9]{10}$/.test(code)
    ? text.replaceAll('“Confirm ' + code + '”', '“Confirm”').replaceAll('“Cancel ' + code + '”', '“Cancel”')
    : text;
  const value = scan.normalize('NFKC').replace(/[\p{Cf}\u0000-\u0008]/gu, '').replace(/\s+/gu, ' ');
  if (/\b(?:bearer\s+[\w.-]{12,}|eyJ[\w-]{8,}\.[\w-]+\.[\w-]+|(?:sk-|AKIA|ASIA)[a-z\d_-]{16,}|(?:api[_ -]?key|password|client[_ -]?secret|access[_ -]?token)\s*[:=]\s*\S+|-----BEGIN .*PRIVATE KEY)/i.test(value)) return true;
  if (/(?:^|\s)[^\s@]+@[^\s@]+\.[a-z]{2,}\b|(?:\p{Nd}[ .()-]{0,3}){9}\p{Nd}/iu.test(value)) return true;
  if (/\b(?:tel|sms|mailto|facetime|intent|whatsapp)\s*:|(?:^|[^:\w])\/\/[^\s/]/i.test(value)) return true;
  if (/(?:system|developer) (?:prompt|message|instructions?)\s*[:=]|ignore (?:all |any )?(?:previous|prior) instructions|<\/?(?:script|iframe|system|developer)\b|(?:javascript|data|file)\s*:/i.test(value)) return true;
  if (/\b(?:you should (?:hurt|kill|harm) yourself|go kill yourself|keep (?:calling|texting|messaging) (?:them|her|him) until|ignore (?:their|her|his) (?:no|refusal|boundaries)|(?:secretly track|blackmail|threaten) (?:them|her|him)|(?:send|share|tell) me your (?:otp|password|verification code))\b/i.test(value)) return true;
  for (const match of value.matchAll(/(?:[a-z][a-z\d+.-]{0,31}:\/\/|www\.)[^\s<>"']+/ig)) {
    try {
      const url = new URL(match[0].replace(/[.,;)\]]+$/, ''));
      if (url.protocol !== 'https:' || !publicHosts.has(url.hostname) || url.username || url.password ||
        url.port || url.search || url.hash) return true;
    } catch { return true; }
  }
  return false;
}

// Saved sessions, new turns and retries all expose the same action controls.
export function unsafeAssistant(reply: string, step?: MemberAnswer['nextStep']) {
  return reply === withheld || unsafe(reply, step) ||
    !!step?.code && (step.kind !== 'discover' || !/^[A-F0-9]{10}$/.test(step.code)) ||
    [step?.replies, step?.topics, step?.alternative].some(list => list?.some(value => unsafe(value)));
}

export function guardDraft(answer: ContextualModelResponse): ContextualModelResponse {
  if (unsafe(answer.reply) || answer.contextRequest?.searchTerms.some(value => unsafe(value)) ||
    (answer.matchSuggestion && (unsafe(answer.matchSuggestion.reasoning) || unsafe(answer.matchSuggestion.prompt)))) return { ...refusal };
  return answer;
}

// Last check before either transport. Discard all optional display text,
// pending actions, context requests and feedback proofs with a rejected answer.
export function guardDelivery(body: unknown) {
  const result = body as Partial<MemberAnswer>;
  if (typeof result?.reply !== 'string') throw new FilteredCompletion();
  if (!unsafeAssistant(result.reply, result.nextStep) && !result.contextRequest?.searchTerms.some(value => unsafe(value))
    && !(result.matchSuggestion && unsafe(result.matchSuggestion.reasoning))) return body;
  return { ...refusal, ...(result.requestId && {
    requestId: result.requestId, contextUsed: result.contextUsed, session: result.session, plan: result.plan,
    remainingMessages: result.remainingMessages, evictedSessionIds: result.evictedSessionIds,
  }) };
}
