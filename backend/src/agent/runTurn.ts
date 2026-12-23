import { execution, observed } from '../feedback/execution';
import { feedbackFields, restoredFeedback, reviewHistory } from '../feedback/turn';
import { topic } from './topics';
import { span } from '../telemetry';
import { restoredPlans } from './restoredPlans';
import { guardDraft, isFilterError, withheld, unsafeAssistant } from './guardrails';
import type { FeedbackPort } from '../feedback/inbox';
import { browseRules, contradictsPlanRules, myPlan, planAnswer, planRules } from '../knowledge/plans';
import type { ContextualFeatureConfig } from '../contextConfig';
import type { ContextualChatInput } from '../contextTypes';
import type { MrOneHookPlan, ProductConnectionChatResponseContent as Answer } from '../generated/mrOneHookModels';
import type { ChatQuota } from '../chatQuota';
import { unavailableChatQuota } from '../chatQuota';
import { disabledSuggestionRecorder, type SuggestionRecorder } from '../matchingSuggestionClient';
import type { SessionStore, ChatSession } from '../plaintextChatSessionStore';
import type { MessageCertificateVerifier } from '../messageCertificates';
import type { OneHookDataClient } from '../oneHookDataClient';
import type { Progress } from './channel';
import type { OneHookAgent } from './orchestrator';
import { urgentSupport } from './support';
import type { MemberMemory } from './memory';
import type { DiscoveryReview } from './discoveryReview';
import { memberControl } from './memberControls';
import { decision, type ActionStore } from './actions';
import { latest } from './followUp';
import { reviewQuestion } from './discoveryReview';
import { memoryCommand } from './memory';
import { applySuggestion, discoverRequest, reviewInterests, nextStep, outcomes } from './discover';
import { type Claim, TurnConflict, type TurnJournal } from './turnJournal';
import { Refusal, turnContext, type AttachmentServices } from './turnContext';
import { saveTurn } from './turnStorage';

import type { RecommendationPlanner } from './recommendations';
export interface TurnServices {
  recommendations?: RecommendationPlanner;
  feedback?: FeedbackPort;
  chatQuota?: ChatQuota;
  dataClient: Pick<OneHookDataClient, 'getAiVisibleMatch'>;
  sessionStore: SessionStore;
  messageCertificates?: MessageCertificateVerifier;
  attachments?: AttachmentServices;
  suggestionRecorder?: SuggestionRecorder;
  journal?: TurnJournal;
  actions?: ActionStore;
  memory?: MemberMemory;
  reviewDiscovery?: DiscoveryReview;
}

interface Turn {
  canSaveDiscover?: boolean;
  subject: string;
  memberToken: string;
  requestId: string;
  retryable: boolean;
  progress?: Progress;
  input: ContextualChatInput;
  plan: MrOneHookPlan;
}

function summary({ sessionId, updatedAt, expiresAt, messages }: ChatSession) {
  return { sessionId, updatedAt, expiresAt, messageCount: messages.length };
}

function localAnswer(reply: string): Awaited<ReturnType<OneHookAgent['run']>> {
  return { step: undefined, answer: { reply, mood: 'Neutral' }, calls: 0, contextUsed: {
    profile: false, match: false, messageHistory: false, messageCount: 0, chatSession: false, sessionMessageCount: 0,
  } };
}

export async function runTurn(
  config: ContextualFeatureConfig,
  services: TurnServices,
  agent: Pick<OneHookAgent, 'run'> & Partial<Pick<OneHookAgent, 'classifyInterests'>>,
  { input, plan, subject, requestId, memberToken, retryable, progress, canSaveDiscover }: Turn,
): Promise<Answer> {
  const trace = execution();
  const proof = (reply: string, kind?: string, session?: ChatSession, saved = false, restricted = false) => {
    if (!services.feedback) return {};
    if (trace && kind) trace.action = kind;
    const privateContext = restricted || !!input.attachmentIds.length || !!input.contextRequestId || !!input.ephemeralMessageContext;
    return feedbackFields(services.feedback, subject, {
      requestId, question: input.message, reply, connected: !!input.matchId, privateContext,
      kind: input.attachmentIds.length ? 'files' : kind,
      ...(saved && {sessionId:input.sessionId ?? requestId}),
      ...(!privateContext && !input.matchId && session && sessionPolicy &&
        {prior:reviewHistory(session.messages.slice(-(sessionPolicy.maxMessages - sessionPolicy.maxMessages % 2)))}),
    });
  };
  const urgent = urgentSupport(input.message);
  if (urgent) {
    if (trace) trace.route = 'support';
    return { ...proof(urgent, 'support', undefined, false, true), reply: urgent, mood: 'Neutral', requestId, plan, contextUsed: localAnswer(urgent).contextUsed };
  }
  const sessionPolicy = input.persistSession ? config.sessionPlanPolicies[plan] : undefined;
  if (input.persistSession && !config.sessionStorageReady) throw new Refusal(503, 'CHAT_SESSION_STORAGE_NOT_CONFIGURED');
  if (input.persistSession && !sessionPolicy) throw new Refusal(403, 'CHAT_SESSION_NOT_INCLUDED_IN_TIER');
  if (input.attachmentIds.length) {
    if (!services.attachments || !config.attachments.ready) throw new Refusal(503, 'ATTACHMENTS_NOT_CONFIGURED');
    if (plan !== 'PRO') throw new Refusal(403, 'PRO_REQUIRED');
  }

  const store = services.sessionStore;
  const lookupId = input.sessionId ?? (retryable && input.persistSession ? requestId : undefined);
  if (input.matchId || lookupId) progress?.('context');
  const [match, session] = await Promise.all([
    input.matchId ? span('match.read', () => services.dataClient.getAiVisibleMatch(subject, input.matchId!)) : undefined,
    lookupId ? span('session.load', () => store.get(subject, lookupId)) : undefined,
  ]);
  if ((input.sessionId && !session) || (session && session.matchId !== input.matchId)) {
    throw new Refusal(404, 'CHAT_SESSION_NOT_FOUND');
  }
  if (trace && session) trace.history.available = Math.floor(session.messages.length / 2);
  if (match) observed('match.read', match.profileAllowed ? 'permitted' : 'restricted');
  const quota = services.chatQuota ?? unavailableChatQuota;
  let claim: Claim | undefined;
  let remainingMessages: number | undefined;
  let committed = false;
  try {
    if (retryable && services.journal) {
      const entry = await span('journal.begin', () => services.journal!.begin(subject, requestId, input));
      if ('finish' in entry) claim = entry;
      else {
        // Reuse only an answer the member can still read from a live session.
        // Never recreate a deleted session, re-consume files or replay a write.
        const { suggestionStatus, ...receipt } = entry;
        const previous = session?.messages.slice(-(sessionPolicy?.maxMessages ?? 0))
          .find(m => m.exchangeId === requestId && m.role === 'assistant');
        if (!session || !previous || plan !== receipt.plan
          || (receipt.contextUsed.profile && !match?.profileAllowed)
          || ((receipt.contextUsed.messageHistory || input.attachmentCertificates) && !match?.messageHistoryAllowed)) {
          throw new TurnConflict('TURN_ALREADY_COMPLETED');
        }
        const restored = restoredPlans(previous);
        const rating = restoredFeedback(services.feedback,subject,!!session.matchId,session.messages,
          session.messages.indexOf(previous),session.sessionId);
        return { ...receipt, ...rating, requestId, ...(restored.nextStep && { nextStep: restored.nextStep }), session: summary(session), reply: restored.content, mood: previous.mood ?? 'Neutral',
          ...(suggestionStatus && { matchSuggestion: { status: suggestionStatus, reasoning: discoverRequest(input)?.reasoning ?? 'You confirmed this Discover preference.' } }),
        };
      }
    }
    if (session && (!input.sessionId || session.messages.some(m => m.exchangeId === requestId))) {
      throw new TurnConflict('TURN_ALREADY_COMPLETED');
    }
    const { attachments, excerpts, promptAttachments, verifiedMessageCount } = await span('member.context', () => turnContext(subject, input, match, config, services));
    const legacyDecision = decision(input);
    const command = services.recommendations ? undefined : legacyDecision;
    if ((input.contextRequestId || command) && !services.actions) throw new Refusal(503, 'ACTIONS_NOT_CONFIGURED');
    if (input.contextRequestId && !match?.messageHistoryAllowed) throw new Refusal(403, 'MESSAGE_CONTEXT_NOT_ALLOWED');
    const personal = !input.matchId && !input.contextRequestId && !input.attachmentIds.length;
    const prior = latest(session?.messages ?? []);
    const reply = await span('member.control', () => memberControl(input, subject, plan, session, services, memberToken));
    if (reply) {
      committed = true;
      const { answer, contextUsed } = localAnswer(reply);
      const options = personal && myPlan.test(input.message) ? nextStep('plans', {})
        : personal && reviewQuestion.test(input.message) ? nextStep('review', { replies: ['Find a match', 'Is matching optional?'] })
        : personal && memoryCommand(input.message) ? nextStep('memory', { replies: ['Show my memory', services.recommendations ? 'Find a match' : 'Preview my saved interests for Discover'] }) : undefined;
      if (trace) trace.route = options?.kind ?? 'control';
      observed('member.control', 'answered');
      const rating = proof(reply, options?.kind, session, false, !!memoryCommand(input.message) || !!reviewQuestion.test(input.message));
      const result = { ...rating, reply, mood: answer.mood, contextUsed, requestId, plan, ...(options && { nextStep: options }) };
      if (claim) await span('journal.finish', () => claim!.finish(result));
      return result;
    }
    const requested = !services.recommendations && discoverRequest(input);
    // Distinguish an empty memory from a failed read. The latter may hide an opt-out.
    let canLearn = true;
    const memory = !command && !requested && personal && services.memory
      ? span('memory.read', () => services.memory!.read(subject)).catch(() => {
        canLearn = false;
        return undefined;
      }) : undefined;
    if (!command && plan === 'FREE') {
      const decision = await span('quota.consume', () => quota.consume(subject));
      if (!decision.allowed) throw new Refusal(402, 'MESSAGE_LIMIT_REACHED');
      remainingMessages = decision.remaining;
    }

    if (input.contextRequestId) await span('action.resume', () => services.actions!.resume(subject, input, verifiedMessageCount));
    const start = performance.now();
    const preferences = await memory;
    if (trace) {
      trace.memory = !memory ? 'skipped' : !canLearn ? 'unavailable' : preferences ? 'loaded' : 'empty';
      if (preferences) trace.preferences = {
        interests: (preferences.interests ?? []).flatMap(t => topic(t) ?? []).slice(0, 16),
        ...(preferences.goal && ['friendship','dating','marriage','long-term relationship','companionship','exploring'].includes(preferences.goal) && {goal:preferences.goal}),
        ...(preferences.style && ['direct','gentle','brief','reflective'].includes(preferences.style) && {style:preferences.style}),
      };
    }
    const recommendation = personal && services.recommendations && !planAnswer(input.message)
      ? legacyDecision ? { reply: 'That previous action is no longer available. Ask me for matches here.', calls: 0, usedHistory: false }
        : await services.recommendations.run(input, subject, memberToken, requestId, prior, preferences, canLearn ? services.memory : undefined, true)
          .catch(error => {
            if (isFilterError(error)) return { reply: withheld, calls: 0, usedHistory: false };
            throw error;
          }) : undefined;
    const preview = !services.recommendations && personal && !command && !planAnswer(input.message)
      ? await span('matching.review', () => reviewInterests(input.message, prior, preferences?.interests, agent.classifyInterests?.bind(agent))) : undefined;
    const suggestion = preview?.suggestion;
    if (personal && !command && !suggestion && prior?.code && prior.code !== preview?.step?.code) {
      await services.actions?.discard(subject, input.sessionId, prior.code);
    }
    const { answer: draft, contextUsed, calls, step } = recommendation ? { ...localAnswer(recommendation.reply),
      calls: recommendation.calls, step: 'step' in recommendation ? recommendation.step : undefined } : command ? localAnswer('Cancelled. Discover is unchanged.')
      : preview?.guidance ? localAnswer(preview.guidance) : suggestion ? localAnswer('') : await span('agent.run', () => agent.run({
      preferences, progress,
      input, match, excerpts, attachments: promptAttachments,
      history: session && sessionPolicy ? session.messages.slice(-(sessionPolicy.maxMessages - sessionPolicy.maxMessages % 2)) : [],
      contextLimit: config.contextRequestMaxMessages,
    })).catch(error => {
      if (isFilterError(error)) return localAnswer(withheld);
      throw error;
    });
    const safe = guardDraft(draft);
    const corrected = calls > 0 && contradictsPlanRules(safe.reply);
    const answer = corrected ? localAnswer(planRules).answer : safe;
    let options = answer.reply === withheld ? undefined : corrected ? nextStep('plans', {}) : preview?.step ?? step;
    if (preview?.usedHistory || recommendation?.usedHistory) {
      contextUsed.chatSession = true;
      contextUsed.sessionMessageCount = 2;
    }
    const { matchSuggestion: proposed, needsMoreContext, contextRequest, ...text } = answer;
    let outcome: Pick<Answer, 'matchSuggestion'> = {};
    if (command) {
      const approved = await span('action.consume', () => services.actions!.consume(subject, input));
      committed = true;
      if (approved) {
        const applied = await span('matching.apply', () => applySuggestion(services.suggestionRecorder ?? disabledSuggestionRecorder,
          { userId: subject, idToken: memberToken }, approved.proposal, approved.generation));
        text.reply = applied.reply;
        outcome = { matchSuggestion: applied.matchSuggestion };
        if (applied.matchSuggestion.status === 'PREMIUM_REQUIRED') {
          // Matching remains authoritative if membership changed after the preview.
          options = nextStep('discoverMembership', {});
        }
      }
    } else if (suggestion || proposed) {
      if (services.recommendations) {
        text.reply = 'To ask for profiles, use personal chat and say “Find a match”.';
        options = undefined;
      } else if (!suggestion) {
        text.reply = input.matchId
          ? 'I haven’t changed Discover. Ask me in a separate chat without a connection if you’d like to update your preferences.'
          : 'I haven’t changed Discover. Tell me directly what you’d like, for example “Find me someone who enjoys hiking.”';
      } else {
        const browseOnly = preview?.step?.kind === 'browse';
        const mode = await services.suggestionRecorder?.mode?.(subject).catch(() => undefined);
        if (!mode || mode.status !== 'ON' || !services.actions) {
          const status = mode && mode.status !== 'ON' ? 'MATCHING_OFF' : 'UNAVAILABLE';
          if (prior?.code) await services.actions?.discard(subject, input.sessionId, prior.code);
          options = nextStep('interest', { topics: preview!.step!.topics!, ...(browseOnly && { browseOnly: true }), replies: ['Review my matches'] });
          text.reply = suggestion.reasoning + (status === 'UNAVAILABLE'
            ? ' I couldn’t check Discover right now. Nothing has changed.'
            : mode?.status === 'ERASING'
              ? ' Your matching profile is being removed. Wait for that to finish before setting up Discover again.'
              : ' Matching is off, so I didn’t update Discover. To see profiles, finish your matching profile and turn on matching in Discover.');
          outcome = { matchSuggestion: { status, reasoning: suggestion.reasoning } };
        } else if (browseOnly || canSaveDiscover === false) {
          // Keep the existing browse contract for older apps. No confirmation code or pending write.
          if (prior?.code) await services.actions.discard(subject, input.sessionId, prior.code);
          options = nextStep('browse', { topics: preview!.step!.topics! });
          text.reply = browseOnly && canSaveDiscover !== false
            ? 'Use Show profiles to search Discover for ' + options.topics!.join(' or ') + '. Your saved preference stays unchanged.'
            : suggestion.reasoning + ' ' + browseRules;
        } else {
          const id = input.persistSession ? input.sessionId ?? requestId : undefined;
          const code = await span('action.propose', () => services.actions!.propose(subject, id, suggestion, mode.generation));
          options = nextStep('discover', { topics: preview!.step!.topics!, code });
          text.reply = suggestion.reasoning + ' Replace your current Discover preference with this one? Nothing has changed yet.\n\nReply “Confirm ' + code + '” or “Cancel ' + code + '” in this chat within five minutes.';
        }
      }
    }
    if (needsMoreContext && contextRequest) {
      if (!services.actions) throw new Refusal(503, 'ACTIONS_NOT_CONFIGURED');
      await span('action.pause', () => services.actions!.pause(subject, requestId, input, contextRequest.maxMessages));
    }
    if (preferences?.nextCheckIn && preferences.nextCheckIn <= Date.now() && !needsMoreContext && !proposed
      && /^(?:plan a date|give me an icebreaker|date ideas?|improve my matches)[!?.]?$/i.test(input.message)
      && await services.memory?.due(subject).catch(() => false)) {
      text.reply += '\n\nReady for your weekly check-in? Say “Weekly check-in” to start or “Disable weekly check-ins” to stop reminders.';
    }
    if (needsMoreContext) options = undefined;
    if (unsafeAssistant(text.reply, options)) {
      text.reply = withheld;
      text.mood = 'Neutral';
      options = undefined;
    }
    answer.reply = text.reply;
    console.info('Agent response', { calls: calls + (preview?.calls ?? 0), durationMs: Math.round(performance.now() - start), resumed: !!input.contextRequestId });
    if (sessionPolicy && !needsMoreContext) progress?.('saving');
    if (trace) {
      trace.context = {profile:contextUsed.profile, connection:!!input.matchId, excerpts:excerpts.length,
        files:attachments.length, sessionMessages:contextUsed.sessionMessageCount, canSaveDiscover:canSaveDiscover !== false};
      if (command || preview || recommendation) trace.route = 'discover';
      if (corrected || text.reply === withheld) trace.guard = corrected ? 'plan' : 'filtered';
      if (outcome.matchSuggestion) observed('matching.apply', outcome.matchSuggestion.status);
      if (attachments.length) observed('attachments', 'restricted', attachments.length);
      if (excerpts.length) observed('connection', 'restricted', excerpts.length);
    }
    const rating = needsMoreContext ? {} : proof(text.reply, options?.kind, session, !!sessionPolicy);
    const { storedSession, evictedSessionIds } = await span('session.save', () => saveTurn(store, services.attachments?.store,
      subject, requestId, input, sessionPolicy, answer, attachments, options, rating.feedbackToken, session));
    committed = true;
    const result: Answer = {
      ...text, ...outcome, ...rating, contextUsed, requestId, plan,
      ...(options && { nextStep: options }),
      ...(needsMoreContext && contextRequest && { needsMoreContext, contextRequest: { ...contextRequest, requestId } }),
      ...(remainingMessages !== undefined && { remainingMessages }),
      ...(storedSession && { session: summary(storedSession) }),
      ...(evictedSessionIds.length > 0 && { evictedSessionIds }),
    };
    if (claim) await span('journal.finish', () => claim!.finish(result));
    if (recommendation && 'commit' in recommendation && options?.kind === 'matches' && !corrected && text.reply !== withheld) {
      await recommendation.commit?.();
    }
    return result;
  } catch (error) {
    if (!committed) {
      if (remainingMessages !== undefined) await span('quota.release', () => quota.release(subject));
      await claim?.cancel();
    }
    throw error;
  }
}
