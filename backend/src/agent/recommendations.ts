import { execution, observed } from '../feedback/execution';
import { randomUUID } from 'node:crypto';
import type { ContextualChatInput } from '../contextTypes';
import type { ChatNextStep, ChatRecommendation } from '../generated/mrOneHookModels';
import type { RecommendProfilesInternalRequestContent, RecommendProfilesInternalResponseContent } from '../generated/recommendProfiles';
import { stableReference } from '../plaintextChatSessionStore';
import { errorCodeOf } from '../oneHookApiClient';
import { unsafe, withheld } from './guardrails';
import type { ChatModel } from './model';
import type { MemberMemory, Preferences } from './memory';
import { emptyMemory, observe, remember, type MatchMemory, type Act, type DeliveredAct, type Response } from './matchMemory';
import { knownTopics, requestTerms, topic } from './topics';

import { draft, instructions, reflect, select, TurnBudget, within, type Option } from './actPlanner';

export type Retrieve = (input: RecommendProfilesInternalRequestContent & {memberToken: string}, signal: AbortSignal)
  => Promise<RecommendProfilesInternalResponseContent>;
type Result = { reply: string; step?: ChatNextStep; calls: number; usedHistory: boolean; commit?: () => Promise<void> };
type Proposal = Option & { empty?: boolean; profiles?: Omit<ChatRecommendation,'receipt'>[]; viewPass?: string };
const matchAsk = /\b(?:recommend|suggest|show|find|meet|introduce|match me|look for|looking for|search for|browse|see|pick)\b.{0,60}\b(?:matches|match|profiles?|people|someone|partner|anyone|women|men|girls|guys|singles|person)\b|\b(?:recommendations? for me|match me|show my picks|who (?:should|could) I meet|discover by interest|refine my matches)\b/i;
// A question about how matching works or about the caller's own profile grants no retrieval.
const advice = /^(?:how|why|when|where|what|can i|could i|should i|do i|is it|is there|does|explain|teach me)\b|\b(?:show me how|(?:my|my own) (?:dating |matching )?profile|can'?t (?:find|meet)|struggling to (?:find|meet))\b/i;
const rejection = /^(?:no\b|nope\b|wrong\b|not (?:really|these|interested|my type|what)|that(?:'s| is) not|none\b|skip\b|i (?:hate|dislike|don'?t like) (?:them|these|any))|\b(?:not what i want|stop repeating|same (?:ones|people)|feel the same|going in circles|bad match)\b/i;
const change = /^(?:stop|never ?mind|change (?:the )?(?:subject|topic)|let['’]?s (?:pause|talk)|just (?:chat|listen)|no more (?:matches|profiles))/i;
const unrelated = /^(?:plan |help me |give me |what (?:is|are) |how (?:do|can|to) |tell me |draft |weekly |why |write |i feel |weather |can you help)/i;
const explicit = /^(?:remember (?:that )?)?i (?:prefer|like|love|don'?t like|do not like|dislike|hate|avoid) (.+)$/i;
// A short follow-up is only a search request when the whole instruction
// refers back to this task. "Next week" and "more date ideas" start other tasks.
const continuationPrefix = /^(?:more|next|again|try again|different (?:ones|people)|show (?:me )?(?:more|others)|someone else|surprise me)\b/;
const repeatRequest = /^(?:more(?: (?:profiles|matches|people))?|next(?: (?:one|match|profile))?|again|try again|different (?:ones|people)|show (?:me )?(?:more|others)|someone else|surprise me|show my picks)(?:,? please)?$/;
const smallerBatch = /^show (?:me )?(?:(?:just|only) )?(?:one|two|three|four|five|[1-9]|a single)(?: more)?(?:,? please)?$/;
const declineSearch = /\b(?:don'?t|do not|never|rather not|no longer|not) (?:want (?:you )?to )?(?:show|find|suggest|recommend|match|see|meet|look for|looking for|interested in seeing)\b/;
function renewsSearch(text: string) {
  const [request, ...explanation] = text.split(/[.!?]+\s*/);
  if (!request || !(repeatRequest.test(request) || smallerBatch.test(request))) return false;
  // A complaint can accompany a renewed request. Other instructions need
  // their own routing decision before any profile lookup.
  return explanation.every(part => rejection.test(part) && !unrelated.test(part));
}
const differences: Record<string, string> = {
  height: 'height range', interests: 'interests', preferredLanguages: 'languages', smoking: 'smoking',
  drinking: 'drinking', cannabis: 'cannabis', drugs: 'substance use', religion: 'religion', familyPlans: 'family plans',
  exercise: 'exercise', educationLevel: 'education', politicalView: 'politics', starSigns: 'star sign',
  relationshipType: 'relationship type', wantsKids: 'plans for children',
};

function terms(message: string) {
  const literal = requestTerms(message) ?? explicit.exec(message)?.[1]
    ?? /\b(?:profiles?|people|matches|someone|women|men|girls|guys|singles|person) (.+)$/.exec(message)?.[1] ?? message;
  const normalized = literal.replace(/^(?:who )?(?:likes?|enjoys?|loves?) (?:to )?/, '');
  return knownTopics(normalized.replace(/^(?:what about|how about|instead|try|also|and|for|into|people who enjoy) /i, '')) ?? [];
}

// A complaint about repetition is a strategy signal, never a dislike by itself.
function corrections(text: string) {
  const liked: string[] = [], avoided: string[] = [];
  for (const part of text.split(/\s*(?:[.,;!]|\bbut\b|\band (?=i )|actually,?)\s*/).slice(0, 6)) {
    const value = explicit.exec(part)?.[1];
    if (!value) continue;
    const list = /^(?:remember (?:that )?)?i (?:dislike|don'?t like|do not like|avoid|hate)/.test(part)
      ? avoided : liked;
    list.push(...(knownTopics(value) ?? []));
  }
  return {liked:liked.filter(t => !avoided.includes(t)).slice(0, 4), avoided:avoided.slice(0, 4)};
}

function heightPreference(text: string) {
  const match = /\b(prefer|like|love|dislike|hate|avoid|don'?t like|do not like|want) (?:someone |a |people who are )?(tall|short)(?:er)?\b/i.exec(text);
  if (!match) return;
  const negative = /dislike|hate|avoid|don|do not/i.test(match[1]!);
  return (match[2] === 'tall') !== negative ? 'taller' : 'shorter';
}

// Memory help handles unsupported requests. Let the editor handle recognized corrections.
export function matchPreferenceEdit(message: string) {
  const text = message.toLowerCase().replaceAll('’', "'").trim().replace(/[!.?]+$/, '');
  return !!heightPreference(text) || explicit.test(text) && terms(text).length > 0;
}

function batchSize(text: string) {
  const match = /\b(?:just|only|show|suggest|find|recommend|give)(?: me)? (one|two|three|four|five|[1-9]|a single)\b|\b(one|two|three|four|five|[1-9]) (?:profiles?|matches|match|people|person)\b/i.exec(text);
  const term = match?.[1] ?? match?.[2];
  if (!term) return 5;
  return Math.min(5, Number(term) || ['a single','one','two','three','four','five'].indexOf(term) || 1);
}
const generic = 'What’s one activity you’d enjoy sharing with someone?';
const pause = 'We can leave matches here. What would you like to talk about?';

export class RecommendationPlanner {
  constructor(private readonly quick: ChatModel, private readonly advisor: ChatModel,
    private readonly retrieve?: Retrieve, private readonly now = Date.now,
    private readonly mode?: (subject: string) => Promise<{status: string}>) {}

  async run(input: ContextualChatInput, subject: string, token: string, requestId: string,
    prior: ChatNextStep | undefined, prefs: Preferences | undefined, memory?: MemberMemory, deferCommit = false): Promise<Result | undefined> {
    if (input.matchId || input.contextRequestId || input.attachmentIds.length) return;
    const now = this.now();
    const text = input.message.toLowerCase().replaceAll('’', "'").trim().replace(/[!.?]+$/, '');
    const learning = !!memory && !prefs?.noLearning && !/\b(?:don'?t|do not|without) (?:save|remember|saving)\b/.test(text);
    const state = structuredClone(learning && prefs?.matches || emptyMemory());
    const scope = input.sessionId ?? (input.persistSession ? requestId : 'temporary');
    const active = state.scope === scope && (state.until ?? 0) > now && !!state.last;
    const inFlow = active || prior?.kind === 'matches';
    if (!active) {
      state.turns = [];
      state.outcomes = [];
      state.lessons = [];
      delete state.last;
      state.focus = [];
    }
    const goal = prefs?.goal ?? 'matches';
    state.lessons = state.lessons.filter(l => (!l.expires || l.expires > now) && (!l.goal || l.goal === goal));
    const signals = observe(state, input.recommendationEvents ?? [], now);
    for (const item of state.impressions) {
      if (active && item.pendingSkip) signals.skipped++;
      delete item.pendingSkip;
    }
    const asksForAdvice = advice.test(text) && !/^(?:what|how) about /.test(text);
    const direct = !asksForAdvice && (matchAsk.test(text) || !!requestTerms(text) || /^preview my saved interests for discover$/.test(text));
    const height = heightPreference(text);
    const known = terms(text);
    const changes = corrections(text);
    const editing = !!height || !!(changes.liked.length + changes.avoided.length) ||
      !!explicit.test(text) && (inFlow || known.length > 0 || /\b(?:women|girls|men|guys|matches|partners)\b/.test(text));
    const stop = (inFlow || direct) && (change.test(text) || declineSearch.test(text));
    const renewed = inFlow && renewsSearch(text);
    const otherTask = !renewed && continuationPrefix.test(text);
    const save = async () => {
      if (!learning) return;
      state.revision = requestId;
      await memory!.saveMatches(subject, state, prefs).catch(() => false);
    };
    if (!stop && !direct && !editing && (!inFlow || asksForAdvice || otherTask || unrelated.test(text) || text.length > 300)) {
      if (active) {
        state.outcomes = [...state.outcomes, 'switched' as const].slice(-6);
        delete state.last;
        state.focus = [];
      }
      if (active || signals.opened || signals.skipped) await save();
      return;
    }
    if (unsafe(input.message)) return { reply: withheld, calls: 0, usedHistory: false };
    const budget = new TurnBudget(this.quick, this.advisor);
    const trace = execution();
    const usedHistory = !!prior && inFlow;
    if (stop) {
      delete state.last;
      state.focus = [];
      state.turns = [];
      state.lessons = [];
      state.outcomes = [];
      await save();
      observed('matching.selection','stop',0);
      return {reply: pause, calls: 0, usedHistory};
    }

    const last = state.turns?.at(-1);
    const permission = /^(?:yes|go ahead|yes please)$/.test(text) && last?.question === 'permission';
    const rejected = inFlow && (rejection.test(text) || signals.skipped > 0 ||
      /\b(?:not every|every date|every time|keep showing|tired of|all (?:look|seem) the same)\b/.test(text));
    const repeated = active && state.outcomes.length >= 2 &&
      state.outcomes.slice(-2).every(o => ['ignored','passive','rejected'].includes(o));
    const continuation = inFlow && (permission || renewed ||
      known.length > 0 && !editing && (last?.question !== 'interest' || /^(?:what|how) about /.test(text)));
    const negative = /^(?:remember (?:that )?)?i (?:dislike|don'?t like|do not like|avoid|hate)/.test(text);
    if (height) state.height = height;
    if (editing) {
      if (explicit.test(text) && known.length) remember(state, negative ? [] : known, negative ? known : []);
      else remember(state, changes.liked, changes.avoided);
    }
    const answered = last?.question === 'interest' && known.length > 0 && !direct && !continuation;
    if (answered && !editing) remember(state, known, []);
    const topics = negative ? [] : known.length ? known : active && !direct && !editing ? state.focus
      : /^preview my saved/.test(text) && learning ? (prefs?.interests ?? []).slice(0, 4) : [];
    const detail = requestTerms(text) ?? /\b(?:who|interested in|into|with|for) (.+)$/.exec(text)?.[1];
    const needsClarification = direct && !topics.length && !height && !!detail &&
      !/^(?:me|discover|near me|nearby|for me|my preferences|based on my preferences)$/.test(detail)
      && !/^preview my saved/.test(text);
    // Retrieval permission is independent of reflection, model output and browsing signals.
    const wants = !needsClarification && !/^(?:don'?t|do not|never|stop|no more)\b/.test(text)
      && (direct || continuation);
    const ambiguous = inFlow && !wants && !editing && !known.length && !needsClarification;
    const confirm = answered && !rejected && !repeated && !editing;
    const contested = rejected || repeated || ambiguous || (wants && editing);
    const allowed: Act[] = wants ? ['recommender', 'editor', 'chitchat'] : ['editor','chitchat'];
    const preferred = [...new Set([...state.liked, ...(learning ? prefs?.interests ?? [] : []),
      ...Object.keys(state.scores).filter(k => state.scores[k]! >= 2)])].filter(t => !state.avoided.includes(t)).slice(0, 8);
    const turns = state.turns ??= [];
    const boundary = turns.map(t => t.reaction === 'rejected' || t.result === 'empty').lastIndexOf(true);
    const history = { turns: turns.slice(boundary + 1), signals, goal: learning ? prefs?.goal : undefined,
      preferred, avoided: state.avoided, height: state.height, topics, needsClarification,
      last: state.last, outcomes: state.outcomes, lesson: state.lessons.at(-1) };
    const message = input.message.slice(0,450);
    const feedback = contested ? await reflect(budget, allowed, { ...history, message, rejected, repeated, wants }) : undefined;
    const outcome: Response = rejected ? 'rejected' : ambiguous && feedback?.response ? feedback.response
      : answered || editing ? 'answered' : ambiguous ? (text.length < 9 ? 'passive' : 'ignored') : 'engaged';
    state.outcomes = [...state.outcomes, outcome].slice(-6);
    if (last) last.reaction = outcome;
    if (outcome === 'switched') {
      delete state.last;
      state.focus = [];
      await save();
      return;
    }
    const failed = repeated || ['rejected','ignored','passive'].includes(outcome);
    if (failed) {
      const guidance = feedback?.guidance ?? (repeated || outcome === 'passive' ? 'pause' : 'narrow');
      state.lessons.push({ after: state.last ?? 'recommender', pattern: repeated ? 'repeated' : outcome, guidance,
        next: feedback?.next ?? (guidance === 'pause' ? 'chitchat' : 'editor'), advice: feedback?.advice ?? {},
        expires: now + 600_000, goal });
    } else if (editing || answered) state.lessons = [];
    const lesson = state.lessons.at(-1);
    const guidance = { ...lesson?.advice, ...feedback?.advice };
    const shared = { ...history, lesson, outcome, interactionWeights: state.scores };
    const context = { ...shared, message };
    const consult: Act[] = feedback?.consult.length ? feedback.consult : [wants ? 'recommender' : 'editor'];
    // Explicit requests get a shortlist. A frustrated continuation may need clarification first.
    if (direct && wants && !consult.includes('recommender')) consult.push('recommender');
    if ((editing || needsClarification) && !consult.includes('editor')) consult.push('editor');
    const signal = budget.begin('proposals', consult.length > 1);
    if (trace) {
      const tags = (list: string[]) => list.flatMap(t => topic(t) ?? []).slice(0,16);
      trace.match = {
        topics: tags(topics), preferred: tags(preferred), avoided: tags(state.avoided),
        ...(state.height && {height:state.height}), excluded:state.impressions.length, learning,
        consulted:consult, selected:'pending', feedback:outcome, clarification:needsClarification,
        weights:Object.entries(state.scores).filter(([tag]) => !!topic(tag)).slice(0,16),
      };
    }
    const search = async (): Promise<Proposal> => {
      const act = 'recommender';
      if (!token || !this.retrieve) return { act, reply: 'I can’t check matches right now. Please try again later.' };
      const changeAngle = !direct && !known.length && (guidance.recommender ?? lesson?.guidance) === 'changeAngle';
      const query = { memberToken: token, topics: changeAngle ? [] : topics, preferred, avoided: state.avoided,
        useHistory: learning, exclude: state.impressions.map(i => i.target), ...(state.height && {heightDirection: state.height}) };
      let batch: RecommendProfilesInternalResponseContent;
      try {
        if (this.mode && (await within(signal, () => this.mode!(subject))).status !== 'ON') {
          observed('matching.mode','off');
          return { act, reply: 'Matching is off. Turn on matching before asking for profiles.' };
        }
        signal.throwIfAborted();
        batch = await within(signal, () => this.retrieve!(query, signal));
        observed('matching.search','returned',batch?.profiles?.length ?? 0);
      } catch (error) {
        const paused = ['MATCHING_OFF','DISCOVERY_PAUSED'].includes(errorCodeOf(error) ?? '');
        observed('matching.search',paused ? 'paused' : 'unavailable');
        return { act, reply: paused ? 'Matching is off or paused. Check your matching status and available hook slots.'
          : 'I couldn’t check matches right now. Please try again later.' };
      }
      const strict = /\b(?:strictly|no exceptions|only within|stick to)\b/.test(text) ||
        lesson?.guidance === 'stayClose' || guidance.recommender === 'stayClose';
      const instruction = guidance.recommender ?? lesson?.guidance;
      return this.recommend(batch, { ...shared, guidance: instruction && instructions[instruction] },
        budget, batchSize(text), strict, state.avoided);
    };
    const ack = height ? 'I’ll favor ' + height + ' matches without assuming a cutoff. '
      : editing && known.length ? (negative ? 'I’ll avoid ' : 'I’ll prioritize ') + known.join(' and ') + '. ' : '';
    const [texts, rec] = await Promise.all([
      confirm ? [{act:'editor' as const, reply:'Would you like me to show you matches for ' + topics.join(' and ') + '?'}]
        : draft(budget, consult, context, guidance, ack),
      consult.includes('recommender') ? search() : undefined,
    ]);
    const options: Proposal[] = [...texts];
    if (rec?.profiles?.length) options.push(rec);
    const fallback: Proposal = rec ?? texts.find(t => t.act === (lesson?.next ?? 'editor')) ?? texts[0] ??
      (consult.includes('editor') ? {act:'editor', reply:ack + (failed ? 'What would you change about the last suggestions?' : generic)}
        : {act:'chitchat', reply:'We can take a break from looking at profiles.'});
    // Operational failures must reach the member. A valid empty search may benefit from a question.
    const winner = rec && !rec.profiles && !rec.empty ? rec : await select(budget, options, context, fallback);
    const cards = winner.profiles?.map(card => ({ ...card, receipt: randomUUID() }));
    if (trace?.match) {
      trace.match.selected = winner.act;
      if (!cards && trace.match.ranking) trace.match.ranking.selected = [];
    }
    observed('matching.selection',winner.act,cards?.length ?? 0);
    console.info('MACRS selection', { consulted: consult, selected: winner.act, calls: budget.calls,
      profiles: cards?.length ?? 0, reflected: contested, alternatives: options.length });
    const commit = async () => {
      if (!learning) return;
      if (rec?.empty) state.lessons.push({after:'recommender', pattern:'empty', next:'editor', guidance:'changeAngle',
        goal, expires:this.now() + 600_000});
      state.lessons = state.lessons.slice(-3);
      state.last = winner.act;
      state.scope = scope;
      state.until = this.now() + 600_000;
      state.focus = topics;
      const shown = winner.summary?.flatMap(c => c.tags) ?? [];
      const question = confirm ? 'permission' : winner.act === 'editor' || winner.empty ? 'interest' : 'none';
      const delivered: DeliveredAct = {act:winner.act, topics:[...new Set(shown.length ? shown : topics)].slice(0,5),
        question, result: cards ? 'cards' : winner.empty ? 'empty' : winner.act === 'recommender' ? 'unavailable'
          : question === 'interest' ? 'question' : 'acknowledged'};
      state.turns = [...turns, delivered].slice(-6);
      cards?.forEach(({receipt,userId},i) => state.impressions.push({receipt, target:stableReference(userId),
        tags:winner.summary?.[i]?.tags ?? [], until:this.now()+600_000}));
      state.impressions = state.impressions.slice(-20);
      await save();
    };
    if (!deferCommit) await commit();
    const disclosure = learning && !prefs?.matches
      ? ' I learn from opens and skips. Say “Disable match learning” to stop.' : '';
    return { reply: winner.reply + disclosure, calls: budget.calls, usedHistory, ...(deferCommit && {commit}),
      step: { kind: 'matches', expiresAt: new Date(this.now() + 300_000).toISOString(),
        ...(cards && winner.viewPass && { profiles: cards, viewPass: winner.viewPass }),
        replies: cards ? ['Show me more', 'Not my type', 'Just chat'] : ['Show my picks', 'Just chat'] } };
  }

  private async recommend(batch: RecommendProfilesInternalResponseContent, context: object,
    budget: TurnBudget, limit: number, strict: boolean, avoided: string[]): Promise<Proposal> {
    const act = 'recommender';
    const seen = new Set<string>();
    const validPass = typeof batch?.viewPass === 'string' && !!batch.viewPass.trim();
    const rows = (validPass && Array.isArray(batch.profiles) ? batch.profiles : []).slice(0, 5).filter(row => {
      if (!row || typeof row.userId !== 'string' || !row.userId || seen.has(row.userId)
        || typeof row.displayName !== 'string' || !row.displayName.trim() || row.displayName.length > 100
        || typeof row.reason !== 'string' || row.reason.length > 180 || unsafe(row.displayName) || unsafe(row.reason)
        || !Array.isArray(row.differences) || row.differences.some(k => !Object.hasOwn(differences,k))
        || !Array.isArray(row.interests) || row.interests.some(t => typeof t !== 'string')) return false;
      seen.add(row.userId);
      return true;
    });
    const tags = rows.map(row => row.interests.map(t => topic(t.replaceAll('_',' '))).filter((t): t is string => !!t).slice(0, 5));
    // Anonymous indexes only. Matching supplies names, explanations, eligibility and every difference.
    const ranking = rows.length ? await budget.ask('rank', 'Recommender. Return order (best first, zero-based integer indexes) '
      + 'and optionally one exception (integer index) only if a strong fit justifies a soft difference. Respect explicit dislikes.',
      { ...context, candidates: rows.map((r, index) => ({index, tags: tags[index], differences: r.differences})) }) : {};
    const order = Array.isArray(ranking.order) ? ranking.order.filter((i): i is number =>
      Number.isInteger(i) && i >= 0 && i < rows.length) : [];
    const cards: Omit<ChatRecommendation,'receipt'>[] = [];
    const summary: NonNullable<Option['summary']> = [];
    const match = execution()?.match;
    const rankingTrace = {eligible:rows.length, order:[...new Set(order)].slice(0,5),
      selected:[] as number[], differences:rows.map(row=>row.differences.length)};
    if (match) match.ranking = rankingTrace;
    for (const i of new Set(order.length ? order : rows.keys())) {
      const row = rows[i]!;
      if (row.differences.length && (strict || !order.includes(i) || ranking.exception !== i || tags[i]!.some(t => avoided.includes(t)))) continue;
      summary.push({tags: tags[i]!, differences: row.differences});
      // The media key belongs only on the live card, never in model input or match memory.
      const key = row.photoKey;
      const photoKey = typeof key === 'string' && !key.includes('..') &&
        /^media\/([^/]+)\/(?:chat|matching)\/[a-zA-Z0-9._/-]+$/.exec(key)?.[1] === row.userId ? key : undefined;
      rankingTrace.selected.push(i);
      cards.push({ userId: row.userId, displayName: row.displayName, reason: row.reason,
        ...(photoKey && { photoKey }),
        ...(row.differences.length && { difference: 'A little outside your usual preferences for '
          + row.differences.map(k => differences[k]).join(', ') + '.' }) });

      if (cards.length === limit) break;
    }
    if (!cards.length || typeof batch?.viewPass !== 'string' || !batch.viewPass) {

      return { act, empty: true, reply: 'I don’t have a new suggestion that fits right now. Which interest could we try instead?' };
    }
    return { act, reply: cards.length === 1 ? 'One person stood out. Tap to see their profile.'
      : 'Here are ' + cards.length + ' people you might like. Tap a card to see their profile.', profiles: cards, summary, viewPass: batch.viewPass };
  }
}
