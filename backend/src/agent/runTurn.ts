import type { ContextualFeatureConfig } from '../contextConfig';
import type { ContextualChatInput } from '../contextTypes';
import type { MrOneHookPlan, ProductConnectionChatResponseContent as Answer } from '../generated/mrOneHookModels';
import type { ChatQuota } from '../chatQuota';
import { unavailableChatQuota } from '../chatQuota';
import { disabledSuggestionRecorder, type SuggestionRecorder } from '../matchingSuggestionClient';
import type { PlaintextChatSessionStore, ChatSession } from '../plaintextChatSessionStore';
import type { MessageCertificateVerifier } from '../messageCertificates';
import type { OneHookDataClient } from '../oneHookDataClient';
import type { OneHookAgent } from './orchestrator';
import { urgentSupport } from './support';
import { memoryCommand, type MemberMemory } from './memory';
import { decision, type ActionStore } from './actions';
import { applySuggestion, discoverRequest, outcomes } from './discover';
import { type Claim, TurnConflict, type TurnJournal } from './turnJournal';
import { Refusal, turnContext, type AttachmentServices } from './turnContext';
import { saveTurn } from './turnStorage';

export interface TurnServices {
  chatQuota?: ChatQuota;
  dataClient: Pick<OneHookDataClient, 'getAiVisibleMatch'>;
  sessionStore: PlaintextChatSessionStore;
  messageCertificates?: MessageCertificateVerifier;
  attachments?: AttachmentServices;
  suggestionRecorder?: SuggestionRecorder;
  journal?: TurnJournal;
  actions?: ActionStore;
  memory?: MemberMemory;
}

interface Turn {
  subject: string;
  memberToken: string;
  requestId: string;
  retryable: boolean;
  input: ContextualChatInput;
  plan: MrOneHookPlan;
}

function summary({ sessionId, updatedAt, expiresAt, messages }: ChatSession) {
  return { sessionId, updatedAt, expiresAt, messageCount: messages.length };
}

function localAnswer(reply: string): Awaited<ReturnType<OneHookAgent['run']>> {
  return { answer: { reply, mood: 'Neutral' }, calls: 0, contextUsed: {
    profile: false, match: false, messageHistory: false, messageCount: 0, chatSession: false, sessionMessageCount: 0,
  } };
}

export async function runTurn(
  config: ContextualFeatureConfig,
  services: TurnServices,
  agent: Pick<OneHookAgent, 'run'>,
  { input, plan, subject, requestId, memberToken, retryable }: Turn,
): Promise<Answer> {
  const urgent = urgentSupport(input.message);
  if (urgent) {
    return { reply: urgent, mood: 'Neutral', requestId, plan, contextUsed: localAnswer(urgent).contextUsed };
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
  const [match, session] = await Promise.all([
    input.matchId ? services.dataClient.getAiVisibleMatch(subject, input.matchId) : undefined,
    lookupId ? store.get(subject, lookupId) : undefined,
  ]);
  if ((input.sessionId && !session) || (session && session.matchId !== input.matchId)) {
    throw new Refusal(404, 'CHAT_SESSION_NOT_FOUND');
  }
  const quota = services.chatQuota ?? unavailableChatQuota;
  let claim: Claim | undefined;
  let remainingMessages: number | undefined;
  let committed = false;
  try {
    if (retryable && services.journal) {
      const entry = await services.journal.begin(subject, requestId, input);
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
        return { ...receipt, requestId, session: summary(session), reply: previous.content, mood: previous.mood ?? 'Neutral',
          ...(suggestionStatus && { matchSuggestion: { status: suggestionStatus, reasoning: discoverRequest(input)?.reasoning ?? 'You confirmed this Discover preference.' } }),
        };
      }
    }
    if (session && (!input.sessionId || session.messages.some(m => m.exchangeId === requestId))) {
      throw new TurnConflict('TURN_ALREADY_COMPLETED');
    }
    const { attachments, excerpts, promptAttachments } = await turnContext(subject, input, match, config, services);
    const command = decision(input);
    if ((input.contextRequestId || command) && !services.actions) throw new Refusal(503, 'ACTIONS_NOT_CONFIGURED');
    if (input.contextRequestId && !match?.messageHistoryAllowed) throw new Refusal(403, 'MESSAGE_CONTEXT_NOT_ALLOWED');
    const personal = !input.matchId && !input.contextRequestId && !input.attachmentIds.length;
    const control = personal && memoryCommand(input.message);
    const local = async (reply: string) => {
      const { answer, contextUsed } = localAnswer(reply);
      const result = { reply, mood: answer.mood, contextUsed, requestId, plan };
      await claim?.finish(result);
      return result;
    };
    if (control) {
      if (!services.memory) throw new Refusal(503, 'MEMORY_NOT_CONFIGURED');
      committed = true;
      return await local(await services.memory.control(subject, control));
    }
    if (personal && /^(?:what(?: is|['’]s) my (?:mr\.? onehook )?plan|am i (?:on )?pro)[?.!]?$/i.test(input.message)) {
      return await local('Your current Mr OneHook plan is ' + (plan === 'PRO' ? 'Pro.' : 'Free.'));
    }
    if (personal && /^(?:is (?:my )?matching (?:enabled|on|off)|why am i not getting (?:any )?matches|what is my matching status)[?.!]?$/i.test(input.message)) {
      const mode = await services.suggestionRecorder?.mode?.(subject).catch(() => undefined);
      return await local(!mode ? 'I can’t verify your matching status right now. Try again later.'
        : mode.status === 'ON' ? 'Matching is on. I can’t see the exact reason for a delay. Check whether all your hook slots are occupied, then review your preferences.'
        : mode.status === 'ERASING' ? 'Your matching profile is being removed. Discover updates are paused.'
        : 'Matching is off. You can keep chatting or turn matching on to use Discover.');
    }
    const suggestion = discoverRequest(input);
    const memory = !command && !suggestion && personal ? services.memory?.read(subject).catch(() => undefined) : undefined;
    if (!command && plan === 'FREE') {
      const decision = await quota.consume(subject);
      if (!decision.allowed) throw new Refusal(402, 'MESSAGE_LIMIT_REACHED');
      remainingMessages = decision.remaining;
    }

    if (input.contextRequestId) await services.actions!.resume(subject, input, input.ephemeralMessageContext?.certificates.length ?? 0);
    const start = performance.now();
    const preferences = await memory;
    const { answer, contextUsed, calls } = command ? localAnswer('Cancelled. Discover is unchanged.')
      : suggestion ? localAnswer('') : await agent.run({
      preferences,
      input, match, excerpts, attachments: promptAttachments,
      history: session && sessionPolicy ? session.messages.slice(-(sessionPolicy.maxMessages - sessionPolicy.maxMessages % 2)) : [],
      contextLimit: config.contextRequestMaxMessages,
    });
    const { matchSuggestion: proposed, needsMoreContext, contextRequest, ...text } = answer;
    let outcome: Pick<Answer, 'matchSuggestion'> = {};
    if (command) {
      const approved = await services.actions!.consume(subject, input);
      committed = true;
      if (approved) {
        const applied = await applySuggestion(services.suggestionRecorder ?? disabledSuggestionRecorder,
          { userId: subject, idToken: memberToken }, approved.proposal, approved.generation);
        text.reply = applied.reply;
        outcome = { matchSuggestion: applied.matchSuggestion };
      }
    } else if (suggestion || proposed) {
      if (!suggestion) {
        text.reply = input.matchId
          ? 'I haven’t changed Discover. Ask me in a separate chat without a connection if you’d like to update your preferences.'
          : 'I haven’t changed Discover. Tell me directly what you’d like, for example “Find me someone who enjoys hiking.”';
      } else {
        const mode = await services.suggestionRecorder?.mode?.(subject).catch(() => undefined);
        if (!mode || mode.status !== 'ON' || !services.actions) {
          const status = mode && mode.status !== 'ON' ? 'MATCHING_OFF' : 'UNAVAILABLE';
          text.reply = status === 'UNAVAILABLE' ? 'Discover is unavailable. Nothing has changed.' : outcomes[status];
          outcome = { matchSuggestion: { status, reasoning: suggestion.reasoning } };
        } else {
          const id = input.persistSession ? input.sessionId ?? requestId : undefined;
          const code = await services.actions.propose(subject, id, suggestion, mode.generation);
          text.reply = suggestion.reasoning + ' Replace your current Discover preference with this one? Nothing has changed yet.\n\nReply “Confirm ' + code + '” or “Cancel ' + code + '” in this chat within five minutes.';
        }
      }
    }
    if (needsMoreContext && contextRequest) {
      if (!services.actions) throw new Refusal(503, 'ACTIONS_NOT_CONFIGURED');
      await services.actions.pause(subject, requestId, input, contextRequest.maxMessages);
    }
    if (preferences?.nextCheckIn && preferences.nextCheckIn <= Date.now() && !needsMoreContext && !proposed
      && /^(?:plan a date|give me an icebreaker|date ideas?|improve my matches)[!?.]?$/i.test(input.message)
      && await services.memory?.due(subject).catch(() => false)) {
      text.reply += '\n\nReady for your weekly check-in? Say “Weekly check-in” to start or “Disable weekly check-ins” to stop reminders.';
    }
    answer.reply = text.reply;
    console.info('Agent response', { calls, durationMs: Math.round(performance.now() - start), resumed: !!input.contextRequestId });
    const { storedSession, evictedSessionIds } = await saveTurn(store, services.attachments?.store,
      subject, requestId, input, sessionPolicy, answer, attachments);
    committed = true;
    const result: Answer = {
      ...text, ...outcome, contextUsed, requestId, plan,
      ...(needsMoreContext && contextRequest && { needsMoreContext, contextRequest: { ...contextRequest, requestId } }),
      ...(remainingMessages !== undefined && { remainingMessages }),
      ...(storedSession && { session: summary(storedSession) }),
      ...(evictedSessionIds.length > 0 && { evictedSessionIds }),
    };
    await claim?.finish(result);
    return result;
  } catch (error) {
    if (!committed) {
      if (remainingMessages !== undefined) await quota.release(subject);
      await claim?.cancel();
    }
    throw error;
  }
}
