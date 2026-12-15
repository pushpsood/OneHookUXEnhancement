import type { ContextualChatInput } from '../contextTypes';
import type { MatchSuggestion, SuggestionMember, SuggestionRecorder, SuggestionStatus } from '../matchingSuggestionClient';

// No model prose, old session, file, partner text or sensitive attribute can
// cross the write boundary. Only preferences stated in this direct command.
const interests: Record<string, RegExp> = {
  hiking: /\b(hik(?:e|es|ing)|trekking)\b/i,
  'the outdoors': /\b(outdoorsy|outdoors)\b/i,
  reading: /\b(reading|reader|books|literature)\b/i,
  music: /\b(music|concerts|musician|jazz)\b/i,
  cooking: /\b(cook(?:s|ing)?|baking)\b/i,
  cycling: /\b(cycling|biking|cyclist)\b/i,
  travel: /\b(travel(?:s|l?ing|l?er)?)\b/i,
  art: /\b(art|artist|painting|museums)\b/i,
  cinema: /\b(films|movies|cinema)\b/i,
  photography: /\b(photography|photographer)\b/i,
  dancing: /\b(dance|dancing)\b/i,
  fitness: /\b(fitness|running|sports|yoga)\b/i,
  pets: /\bpets\b/i,
  cats: /\bcats\b/i,
  dogs: /\bdogs\b/i,
  kindness: /\b(kind|kindness|caring)\b/i,
  humour: /\b(funny|humou?r)\b/i,
  'a long-term relationship': /\blong[- ]term relationship\b/i,
};

export function discoverRequest(input: ContextualChatInput): MatchSuggestion | undefined {
  const { message } = input;
  if (input.matchId || input.attachmentIds.length || input.contextRequestId
    || !/^(?:onehook[, ]+)?(?:please |can you |could you )?(?:find|suggest|look for|show) (?:me )?(?:someone|people|a match|matches|a partner)\b/i.test(message)
    || /\b(no|not|don't|don’t|never|avoid|without|except|dislikes?|hates?|stop|instead|exclude|ignore|doesn.t|isn.t|cancel|can.t|won.t|but|unless|hypothetically|pretend|only if|allergic|against|quit|less|isn|doesn|don)\b|[;\n"“”]|[.!?].+\w/i.test(message)) return;
  const selected = Object.keys(interests).filter(k => interests[k]!.test(message)).slice(0, 4);
  if (!selected.length) return;
  const focus = selected.join(', ');
  return { prompt: 'This member is looking for someone who values ' + focus + '.', reasoning: 'You mentioned ' + focus + '.' };
}

const outcomes: Record<SuggestionStatus, string> = {
  RECORDED: 'I saved your preference for Discover.',
  MATCHING_OFF: 'Matching is off, so I didn’t update Discover.',
  PREMIUM_REQUIRED: 'Your current membership doesn’t include this Discover update.',
  UNAVAILABLE: 'I couldn’t confirm the Discover update. Please check your preferences.',
};

export async function applySuggestion(recorder: SuggestionRecorder, member: SuggestionMember, suggestion: MatchSuggestion) {
  const status = await recorder.record(member, suggestion).catch(() => 'UNAVAILABLE' as const);
  return { reply: outcomes[status], matchSuggestion: { status, reasoning: suggestion.reasoning } };
}
