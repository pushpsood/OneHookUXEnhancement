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
import { applySuggestion, discoverRequest } from './discover';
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

export async function runTurn(
  config: ContextualFeatureConfig,
  services: TurnServices,
  agent: Pick<OneHookAgent, 'run'>,
  { input, plan, subject, requestId, memberToken, retryable }: Turn,
): Promise<Answer> {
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
          ...(suggestionStatus && { matchSuggestion: { status: suggestionStatus, reasoning: discoverRequest(input)?.reasoning ?? '' } }),
        };
      }
    }
    if (session && (!input.sessionId || session.messages.some(m => m.exchangeId === requestId))) {
      throw new TurnConflict('TURN_ALREADY_COMPLETED');
    }
    const { attachments, excerpts, promptAttachments } = await turnContext(subject, input, match, config, services);
    if (plan === 'FREE') {
      const decision = await quota.consume(subject);
      if (!decision.allowed) throw new Refusal(402, 'MESSAGE_LIMIT_REACHED');
      remainingMessages = decision.remaining;
    }

    const start = performance.now();
    const { answer, contextUsed, calls } = await agent.run({
      input, match, excerpts, attachments: promptAttachments,
      history: session && sessionPolicy ? session.messages.slice(-(sessionPolicy.maxMessages - sessionPolicy.maxMessages % 2)) : [],
      contextLimit: config.contextRequestMaxMessages,
    });
    console.info('Agent response', { calls, durationMs: Math.round(performance.now() - start) });
    const { matchSuggestion: proposed, needsMoreContext, contextRequest, ...text } = answer;
    const suggestion = proposed && discoverRequest(input);
    let outcome: Pick<Answer, 'matchSuggestion'> = {};
    if (suggestion) {
      // Keep the claim on an ambiguous network/storage failure after dispatch.
      committed = true;
      const applied = await applySuggestion(services.suggestionRecorder ?? disabledSuggestionRecorder,
        { userId: subject, idToken: memberToken }, suggestion);
      answer.reply = text.reply = applied.reply;
      outcome = { matchSuggestion: applied.matchSuggestion };
    } else if (proposed) {
      answer.reply = text.reply = input.matchId
        ? 'I haven’t changed Discover. Ask me in a separate chat without a connection if you’d like to update your preferences.'
        : 'I haven’t changed Discover. Tell me directly what you’d like, for example “Find me someone who enjoys hiking.”';
    }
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
