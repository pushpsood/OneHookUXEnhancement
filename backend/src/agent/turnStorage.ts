import { recordError } from '../telemetry';
import type { ChatSessionPlanPolicy } from '../contextConfig';
import { ChatSessionLimitError, type SessionStore, type StoredAttachmentRef } from '../plaintextChatSessionStore';
import type { StoredAttachment, AttachmentStore } from '../attachments/attachmentStore';
import { SESSION_EXCERPT_CHARACTERS } from '../attachments/attachmentProcessor';
import type { ContextualChatInput } from '../contextTypes';
import type { ContextualModelResponse } from '../contextPrompt';

/**
 * Makes room for one new saved session: deletes the least recently active ones until the member is
 * below the plan's cap (Free 1: the previous session is replaced; Pro 3: the LRU one goes). Sessions the
 * member deleted themselves are already gone, so nothing else is touched.
 */
async function makeRoom(store: SessionStore, subject: string, policy: ChatSessionPlanPolicy, requestId: string): Promise<string[]> {
  const current = await store.list(subject);
  if (current.length < policy.maxSessions) return [];
  const evicted: string[] = [];
  // list() is newest first: drop from the end until there is room for one more.
  for (const old of current.slice(policy.maxSessions - 1).reverse()) {
    await store.delete(subject, old.sessionId);
    evicted.push(old.sessionId);
  }
  console.info('Replaced least recent chat sessions', { count: evicted.length });
  return evicted;
}

export async function saveTurn(
  store: SessionStore, files: AttachmentStore | undefined,
  subject: string, requestId: string, input: ContextualChatInput,
  sessionPolicy: ChatSessionPlanPolicy | undefined, result: ContextualModelResponse, attachments: StoredAttachment[],
  nextStep?: import('../generated/mrOneHookModels').ChatNextStep,
  feedbackProof?: string,
  base?:import('../plaintextChatSessionStore').ChatSession,
) {
  const finalAnswer = !result.needsMoreContext;
  // What the saved turn keeps of its files: uploads keep an id and an excerpt; match-chat files keep
  // only their name and kind (their content is never stored).
  const userAttachments: StoredAttachmentRef[] = attachments.map(({ record }) => record.source === 'upload'
    ? {
        attachmentId: record.attachmentId, name: record.name, kind: record.kind, sizeBytes: record.sizeBytes, source: record.source,
        ...(record.extracted?.text ? { excerpt: record.extracted.text.slice(0, SESSION_EXCERPT_CHARACTERS) } : {}),
      }
    : { name: record.name, kind: record.kind, source: record.source });
  const append = () => store.appendExchange({
    subject,
    ...(input.matchId ? { matchId: input.matchId } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    exchangeId: requestId,
    ...(base && {base}),
    userMessage: input.message,
    assistantMessage: nextStep?.kind === 'matches' && nextStep.profiles?.length
      ? 'Those profile previews were temporary. Ask me for fresh matches.' : result.reply,
    assistantMood: result.mood,
    ...(feedbackProof && {feedbackProof}),
    ...((input.attachmentIds.length || input.contextRequestId || input.ephemeralMessageContext) && {restricted:true}),
    // Profile cards and bearer passes are live-only. Keep the conversational act on replay.
    ...(nextStep && { nextStep: nextStep.kind === 'matches'
      ? { kind: nextStep.kind, expiresAt: nextStep.expiresAt } : nextStep }),
    ...(userAttachments.length > 0 ? { userAttachments } : {}),
    policy: sessionPolicy!,
  });
  // A NEW saved session at the plan's cap replaces the least recently active one(s), only once there is
  // an answer to save (a failed model call or a clarification deletes nothing). The store's index
  // re-checks the cap on save; a concurrent request that took the slot meanwhile is handled once more.
  const evictedSessionIds: string[] = [];
  let storedSession;
  if (sessionPolicy && finalAnswer) {
    if (!input.sessionId && !store.atomicQuota) evictedSessionIds.push(...await makeRoom(store, subject, sessionPolicy, requestId));
    try {
      storedSession = await append();
    } catch (error) {
      // A concurrent request filled the plan's last slot meanwhile: make room again, once.
      if (!(error instanceof ChatSessionLimitError) || input.sessionId) throw error;
      evictedSessionIds.push(...await makeRoom(store, subject, sessionPolicy, requestId));
      storedSession = await append();
    }
  }
  // Files are used once. Uploads move into the saved session (deleted with it) or are deleted;
  // match-chat files are always deleted. Only an actual client search keeps them for a retry.
  if (!result.contextRequest && attachments.length > 0) {
    for (const stored of attachments) {
      const keep = storedSession && stored.record.source === 'upload';
      try {
        if (keep) await files!.save(subject, stored, storedSession!.sessionId, storedSession!.expiresAt);
        else await files!.delete(subject, stored.record.attachmentId);
      } catch (error) {
        recordError(error, 'attachment', 'degraded');
      }
    }
  }
  return { storedSession, evictedSessionIds };
}
