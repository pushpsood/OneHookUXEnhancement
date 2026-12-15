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
  poetry: /\b(poetry|poems|poet)\b/i,
  gardening: /\b(gardening|gardens|gardener)\b/i,
  games: /\b(board games|video games|gaming|chess|games)\b/i,
  volunteering: /\b(volunteering|volunteers|community service)\b/i,
  languages: /\b(languages|language learning)\b/i,
  writing: /\b(writing|writer|storytelling)\b/i,
  theatre: /\b(theater|theatre|plays)\b/i,
  coffee: /\b(coffee|cafes)\b/i,
  cricket: /\bcricket\b/i,
  football: /\b(football|soccer)\b/i,
  tennis: /\btennis\b/i,
  swimming: /\bswimming\b/i,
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

export const reuseInterests = /^preview my saved interests for discover[.!?]?$/i;

/** Only a direct, personal request can turn validated interests into a proposed
 * replacement. Never use general memory, model text or prior turns as write input. */
export function interestPreview(input: ContextualChatInput, saved?: readonly string[]) {
  if (reuseInterests.test(input.message)) {
    const list = saved?.join(', ');
    if (!list) return { guidance: 'I couldn’t find saved interests to preview. Discover is unchanged. Type “Find me someone who enjoys” and add the interests you want to share.' };
    const suggestion = discoverRequest({ ...input, message: 'Find me someone who enjoys ' + list });
    if (suggestion) return { suggestion };
    return { guidance: 'Choose up to four interests to preview. Your saved interests are ' + list + '. Discover is unchanged.' };
  }
  if (/^(?:please )?find me someone who enjoys\b/i.test(input.message)) {
    return { guidance: 'Discover is unchanged. I couldn’t safely include everything you asked for. Try one to four positive interests, such as ' +
      (saved?.slice(0, 3).join(', ') || 'photography, reading or hiking') + '. You can also set your filters directly in Discover.' };
  }
  return {};
}

export function discoverRequest(input: ContextualChatInput): MatchSuggestion | undefined {
  if (input.matchId || input.attachmentIds.length || input.contextRequestId) return;
  const command = /^(?:onehook[, ]+)?(?:please |can you |could you )?(?:find|suggest|look for|show) (?:me )?(?:someone|people|a match|matches|a partner) ([a-z, &-]+)[.!?]?$/i.exec(input.message);
  if (!command) return;

  // Consume the entire preference. Never invert a negation or silently omit
  // unsupported qualifiers from a request that replaces an existing preference.
  let rest = command[1]!.toLowerCase();
  const selected: string[] = [];
  for (const [topic, pattern] of Object.entries(interests)) {
    if (!pattern.test(rest)) continue;
    selected.push(topic);
    rest = rest.replace(new RegExp(pattern.source, 'gi'), ' ');
  }
  rest = rest.replace(/\b(who|is|are|a|an|likes?|loves?|enjoys?|into|values?|with|and|also|interested in|wants?|looking for)\b/g, '');
  if (!selected.length || selected.length > 4 || /[^ ,&]/.test(rest)) return;
  const focus = selected.join(', ');
  return { prompt: 'This member is looking for someone who values ' + focus + '.', reasoning: 'You mentioned ' + focus + '.' };
}

export const outcomes: Record<SuggestionStatus, string> = {
  RECORDED: 'I saved your preference for Discover.',
  MATCHING_OFF: 'Matching is off, so I didn’t update Discover.',
  PREMIUM_REQUIRED: 'Your current membership doesn’t include this Discover update.',
  UNAVAILABLE: 'I couldn’t confirm the Discover update. Please check your preferences.',
};

export async function applySuggestion(recorder: SuggestionRecorder, member: SuggestionMember, suggestion: MatchSuggestion, generation: number) {
  const status = await recorder.record(member, suggestion, generation).catch(() => 'UNAVAILABLE' as const);
  return { reply: outcomes[status], matchSuggestion: { status, reasoning: 'You confirmed this Discover preference.' } };
}
