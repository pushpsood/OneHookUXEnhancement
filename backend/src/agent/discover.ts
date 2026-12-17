import { discoverDenied } from '../knowledge/plans';
import type { ContextualChatInput } from '../contextTypes';
import type { MatchSuggestion, SuggestionMember, SuggestionRecorder, SuggestionStatus } from '../matchingSuggestionClient';
import type { ChatNextStep } from '../generated/mrOneHookModels';
import { knownTopics, literalTerms, splitTopics, topic } from './topics';

export const reuseInterests = /^preview my saved interests for discover[.!?]?$/i;
const find = /^(?:onehook[, ]+)?(?:please |can you |could you )?(?:find|suggest|look for|show|match me with) (?:me )?(?:someone|people|a match|matches|a partner)(?: (.*?))?[.!?]*$/iu;
function requestTerms(message: string) {
  const direct = find.exec(message)?.[1];
  if (direct) return direct;
  return /^(?:mujhe (?:koi )?aisa (?:insaan )?(?:chahiye|dhundo|dhoondo) (?:jise|jisko)|मुझे ऐसा कोई चाहिए जिसे) (.+?) (?:pasand (?:ho|hai)|पसंद हो)[.!?]*$/iu.exec(message)?.[1]
    ?? /^(?:busco|encuéntrame) a? ?alguien (?:a quien le (?:guste|gusten)|que disfrute de) (?:el |la |los |las )?(.+?)[.!?]*$/iu.exec(message)?.[1];
}

const begin = /^(?:find a match|find me someone|refine my matches|discover by interest|find me someone who enjoys)[.!?]*$/i;
const cancel = /^(?:cancel|stop|never ?mind|skip|new topic|forget it|start over|no thanks)[.!?]*$/i;

export function nextStep(kind: string, fields: Partial<Omit<ChatNextStep, 'kind' | 'expiresAt'>> = {}): ChatNextStep {
  return { kind, expiresAt: new Date(Date.now() + 300_000).toISOString(), ...fields };
}

function proposal(topics: string[]): MatchSuggestion {
  const focus = topics.join(', ');
  return { prompt: 'This member is looking for someone who values ' + focus + '.', reasoning: 'You mentioned ' + focus + '.' };
}

export function discoverRequest(input: ContextualChatInput): MatchSuggestion | undefined {
  if (input.matchId || input.attachmentIds.length || input.contextRequestId) return;
  const raw = requestTerms(input.message);
  const topics = raw && knownTopics(raw);
  return topics ? proposal(topics) : undefined;
}

interface Review {
  guidance?: string;
  step?: ChatNextStep;
  suggestion?: MatchSuggestion;
  usedHistory?: boolean;
  calls?: number;
}
type Classify = (terms: string[]) => Promise<boolean>;

// Selection and permission to save are independent. A browse instruction
// alone cannot resolve an outstanding choice between two sets of interests.
function searchIntent(message: string) {
  const text = message.trim().replace(/[.!?]+$/, '').trimEnd();
  // Do not steal full requests like "Show me people who enjoy cycling".
  const suffix = /(?:^|,\s*|\s+)(?:(?:and |but )?(?:please )?(?:don['’]?t|do not) save(?: it)?|without saving(?: it)?|just browse|browse only)(?: please)?$/i;
  const prefix = /^(?:(?:just )?browse(?: only)?|just (?:look|show me)|show (?:me )?(?:profiles|people|matches)(?: for)?(?= both\b|$)|show me(?= both\b)|(?:please )?(?:don['’]?t|do not) save(?: it)?)(?:$|[\s,]+)/i;
  const selection = text.replace(suffix, '').trimEnd().replace(prefix, '');
  return { selection, browseOnly: selection !== text };
}

// Only complete, affirmative phrases in the member's own words enter a preview.
// A classifier can veto a new phrase but can never supply text or issue a command.
export async function reviewInterests(
  message: string, previous?: ChatNextStep, saved?: readonly string[], classify?: Classify,
): Promise<Review | undefined> {
  const active = previous && ['interest', 'discover', 'refine', 'browse'].includes(previous.kind);
  const prior = active ? previous.topics ?? [] : [];
  const other = active ? previous.alternative : undefined;
  const intent = searchIntent(message);
  const text = intent.selection;
  const raw = requestTerms(text);
  const continuing = active && !raw && !begin.test(message) && !reuseInterests.test(message) && !cancel.test(message);
  const browseOnly = intent.browseOnly || (continuing && (previous.kind === 'browse' || previous.browseOnly === true));
  const browsing = browseOnly ? { browseOnly: true } : {};
  const question = (guidance: string, topics: string[] = [], replies?: string[]): Review =>
    ({ guidance, step: nextStep('interest', { topics, ...browsing, ...(replies && { replies }) }) });
  const ready = (topics: string[], usedHistory = false, browse = browseOnly): Review => topics.length > 4
    ? question('Which four should I prioritize? Discover is unchanged.', [], topics.slice(0, 4))
    : { suggestion: proposal(topics), step: nextStep(browse ? 'browse' : 'discover', { topics }), usedHistory };
  const clarify = (alternative: string[]): Review => ({
    guidance: (browseOnly ? 'Nothing will be saved. ' : '') + 'Keep ' + prior.join(', ') +
      ' and add ' + alternative.join(', ') + ', or just ' + alternative.join(', ') + '?',
    step: nextStep('refine', { topics: prior, alternative, ...browsing, replies: ['Both', 'Just ' + alternative.join(', ')] }),
    usedHistory: true,
  });
  if (cancel.test(message) && previous) {
    return { guidance: active ? 'Cancelled. Discover is unchanged.' : 'We can leave it there. What would you like to do next?', usedHistory: true };
  }
  if (reuseInterests.test(message)) {
    if (!saved?.length) return question('I couldn’t find saved interests to preview. What would you enjoy doing together?');
    const selected = saved.map(topic);
    if (!selected.every((value): value is string => !!value)) return question('Which interest would you like to use?');
    return ready([...new Set(selected)]);
  }
  if (begin.test(message)) return question('What would you enjoy sharing with someone? You can name a favourite food, activity or interest.');
  if (!raw && !active) return;
  if (!raw && intent.browseOnly && (!text || /^refine (?:the |my )?search$/i.test(text))) {
    if (other?.length) return clarify(other);
    if (prior.length) return ready(prior, true);
    return question('What should I search for? Nothing will be saved.');
  }
  if (!raw && other) {
    if (/^(?:both|combine|add (?:it|both)|all|dono(?: chalega)?|दोनों)$/i.test(text)) return ready([...new Set([...prior, ...other])], true);
    if (text.toLowerCase() === 'just ' + other.join(', ') || /^(?:replace|instead|second|the latter|just the new one)$/i.test(text)) return ready(other, true);
    if (/^(?:first|original|keep it)$/i.test(text)) return ready(prior, true);
  }
  if (!raw && /^(?:save(?: it| (?:it )?for discover)?|confirm|yes|go ahead|apply)$/i.test(text)) {
    // A typed save can request another preview with the latest membership.
    // Only the issued confirmation command can commit a preference.
    if (intent.browseOnly && prior.length) return other?.length ? clarify(other) : ready(prior, true);
    if (previous?.kind === 'browse' && prior.length && /^save\b/i.test(text)) return ready(prior, true, false);
    return { guidance: previous?.code ? 'Use Save for Discover to confirm this exact preference. Nothing has changed yet.'
      : 'Which interests should I use? Discover is unchanged.', step: previous!, usedHistory: true };
  }
  if (!raw && /^(?:how |why |when |what |where |i feel |i am |give me |plan |help me |weekly |start |tell me |review |memory |draft |can you )/i.test(text)) return;
  const addition = /^(?:also |add |and |include |plus )/i;
  const edit = /^(?:actually[ ,]+)?(?:only |just |instead |replace (?:it )?with |make it |switch to )?/i;
  const remove = /^(?:remove|drop|take out) (.+)$/i.exec(text);
  if (!raw && remove && prior.length) {
    const name = topic(remove[1]!) ?? remove[1]!.toLowerCase();
    if (!prior.includes(name)) return question('That wasn’t in the preview. Which interests should I keep?', prior);
    const left = prior.filter(t => t !== name);
    return left.length ? ready(left, true) : question('I cleared the preview. What should I look for instead?');
  }
  const updated = text.replace(addition, '').replace(edit, '').replace(/ (?:instead|only|too)$/i, '');
  const terms = splitTopics(raw ?? updated);
  let topics = knownTopics(raw ?? updated);
  let calls = 0;
  if (!topics) {
    const explicit = !!raw || addition.test(text) || previous?.kind === 'interest' || updated !== text;
    if (!explicit) return;
    if (classify && literalTerms(terms)) {
      calls++;
      if (await classify(terms).catch(() => false)) topics = [...new Set(terms.map(t => topic(t) ?? t))];
    }
    if (!topics) {
      if (!raw && !addition.test(text) && !literalTerms(terms)) return;
      const understood = terms.map(topic).filter((t): t is string => !!t);
      const hint = understood.length ? 'I understood ' + understood.join(', ') + '. What else should I include?'
        : 'What activity or interest should you both enjoy? I can’t apply exclusions or personal filters here.';
      return { ...question(hint + ' Discover is unchanged.', understood), calls };
    }
  }
  if (!raw && prior.length && (addition.test(text) || / too$/i.test(text))) return { ...ready([...new Set([...prior, ...topics])], true), calls };
  if (!raw && prior.length && updated === text && topics.some(t => !prior.includes(t))) {
    return { ...clarify(topics), calls };
  }
  return { ...ready(topics, !raw), calls };
}

export const outcomes: Record<SuggestionStatus, string> = {
  RECORDED: 'I saved your preference for Discover.',
  MATCHING_OFF: 'Matching is off, so I didn’t update Discover.',
  PREMIUM_REQUIRED: discoverDenied,
  UNAVAILABLE: 'I couldn’t confirm the Discover update. Please check your preferences.',
};

export async function applySuggestion(recorder: SuggestionRecorder, member: SuggestionMember, suggestion: MatchSuggestion, generation: number) {
  const status = await recorder.record(member, suggestion, generation).catch(() => 'UNAVAILABLE' as const);
  return { reply: outcomes[status], matchSuggestion: { status, reasoning: 'You confirmed this Discover preference.' } };
}
