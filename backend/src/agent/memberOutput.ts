import { recordError } from '../telemetry';
import type { OutputContract } from './model';
import { modelMoods, validateModelResponse } from '../contextPrompt';

const text = { type: 'string' };
const optionalText = { type: ['string', 'null'] };
const object = (properties: Record<string, unknown>) => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
});
const answer = { reply: text, mood: { type: 'string', enum: modelMoods } };

// Azure requires an object at the root and every property to be required.
// Mutually exclusive branches keep a draft separate from a read or a proposal.
// The local validators remain authoritative for consent, limits and side effects.
function turnFormat(reads: readonly string[], answerOnly = false) {
  const choices = [object(answer)];
  if (!answerOnly) {
    choices.push(object({
      needsMoreContext: { type: 'boolean', enum: [true] },
      contextRequest: object({
        searchTerms: { type: 'array', items: text }, maxMessages: { type: 'integer' },
        dateRange: { anyOf: [{ type: 'null' }, object({ from: optionalText, to: optionalText })] },
      }),
      ...answer,
    }));
    if (reads.length) choices.push(object({ reads: { type: 'array', items: { type: 'string', enum: reads } } }));
    choices.push(object({ matchSuggestion: object({ prompt: text, reasoning: text }), ...answer }));
  }
  return {
    type: 'json_schema' as const,
    json_schema: { name: 'member_turn', strict: true as const, schema: object({ turn: { anyOf: choices } }) },
  };
}

export class MemberOutputError extends Error {
  constructor(readonly reason: 'json' | 'reply' | 'context' | 'tool') {
    super(reason === 'tool' ? 'Unknown read or tool budget exceeded' : 'Invalid member model output: ' + reason);
  }
}

export function validateMemberAnswer(value: unknown, limit: number) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new MemberOutputError('reply');
  const record = value as Record<string, unknown>;
  // Only the avatar depends on mood. Never relax checks on reply text,
  // consent, searches or actions, or pass an arbitrary string to the client.
  const mood = modelMoods.find(item => item === record.mood) ?? 'Neutral';
  if (mood !== record.mood) recordError(undefined, 'output.mood', 'degraded');
  try {
    return validateModelResponse({ ...record, mood }, limit);
  } catch {
    if (record.needsMoreContext === true || 'contextRequest' in record) throw new MemberOutputError('context');
    if ('matchSuggestion' in record) throw new MemberOutputError('tool');
    throw new MemberOutputError('reply');
  }
}

// Only the provider adapter uses the wire envelope. Other ChatModel implementations
// can continue to supply the original plain decision.
function unwrapTurn(raw: string) {
  let value;
  try { value = JSON.parse(raw); } catch { throw new MemberOutputError('json'); }
  if (value === null || typeof value !== 'object' || !Object.hasOwn(value, 'turn') ||
      Object.keys(value).length !== 1) throw new MemberOutputError('reply');
  const turn = value.turn;
  const range = turn?.contextRequest?.dateRange;
  if (range === null) delete turn.contextRequest.dateRange;
  else if (range && typeof range === 'object') {
    if (range.from === null) delete range.from;
    if (range.to === null) delete range.to;
  }
  return JSON.stringify(turn);
}

export const memberOutput: OutputContract = {
  instructions: 'Place the decision inside the "turn" property of the supplied JSON schema. Use null when no date range is needed.',
  format: ({ reads, answerOnly }) => turnFormat(reads, answerOnly),
  decode: unwrapTurn,
};
