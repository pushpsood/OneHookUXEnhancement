import type { ContextualFeatureConfig } from '../contextConfig';
import { buildMessageExcerpts, type ContextualChatInput, type AiVisibleMatchContext, type MessageExcerpt } from '../contextTypes';
import type { PromptAttachment } from '../contextPrompt';
import type { StoredAttachment } from '../attachments/attachmentStore';
import type { ExcerptSpeaker } from '../generated/mrOneHookModels';
import { PROMPT_ATTACHMENT_CHARACTERS, PROMPT_CHARACTERS_PER_ATTACHMENT } from '../attachments/attachmentProcessor';
import {
  ATTACHMENT_KINDS, mergeCertifiedItems, MessageCertificateError, sameDigest,
  unavailableCertificateVerifier, type CertifiedItem, type MessageCertificateVerifier,
} from '../messageCertificates';
import type { AttachmentStore } from '../attachments/attachmentStore';
import type { AttachmentProcessor } from '../attachments/attachmentProcessor';
import type { AttachmentUsageLedger } from '../attachments/attachmentUsage';

export interface AttachmentServices {
  store: AttachmentStore;
  queue: {
    prepare?(subject: string, attachmentId: string, leaseUntil: string): Promise<void>;
    enqueue(subject: string, attachmentId: string, owned?: boolean): void | Promise<void>;
    isAbandoned(record: StoredAttachment['record']): boolean;
  };
  processor: AttachmentProcessor;
  usage: AttachmentUsageLedger;
}

export class Refusal extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

export async function turnContext(
  subject: string,
  input: ContextualChatInput,
  match: AiVisibleMatchContext | undefined,
  config: ContextualFeatureConfig,
  services: { attachments?: AttachmentServices; messageCertificates?: MessageCertificateVerifier },
) {
  // The files of this turn: the member's own, READY, and match-chat files only in that match's chat.
  const attachments: StoredAttachment[] = [];
  const files = await Promise.all(input.attachmentIds.map(id => services.attachments!.store.get(subject, id)));
  for (const found of files) {
    if (!found) throw new Refusal(404, 'ATTACHMENT_NOT_FOUND');
    const record = found.record;
    if (record.status === 'PROCESSING') {
      if (services.attachments!.queue.isAbandoned(record)) await services.attachments!.queue.enqueue(subject, record.attachmentId);
      throw new Refusal(409, 'ATTACHMENT_NOT_READY');
    }
    if (record.status === 'FAILED' || record.place === 'saved') throw new Refusal(400, 'ATTACHMENT_NOT_USABLE');
    // A match-chat file is bound below; one recorded without its message or hash is never usable.
    if (record.source === 'match_chat'
      && (record.matchId !== input.matchId || !match || !record.messageId || !record.sha256)) {
      throw new Refusal(400, 'ATTACHMENT_NOT_USABLE');
    }
    attachments.push(found);
  }

  if (input.ephemeralMessageContext && !match?.messageHistoryAllowed) throw new Refusal(403, 'MESSAGE_CONTEXT_NOT_ALLOWED');
  // Match messages and match-chat files only as Chat certificates, each verified (signature, audience,
  // purpose, this member, this match, not expired, limits). `ephemeralMessageContext` items become the
  // excerpts (certified sender, time and text) and may also bind files; `attachmentCertificates` items
  // only bind files. Together at most 30 unique messages; a message in both lists must be identical.
  const verifier = services.messageCertificates ?? unavailableCertificateVerifier;
  let contextItems: CertifiedItem[] = [];
  if (input.ephemeralMessageContext && match && input.matchId) {
    contextItems = await verifier.verify(
      input.ephemeralMessageContext.certificates,
      { subject, matchId: input.matchId, maxItems: config.maxEphemeralMessages },
    );
  }
  let fileItems: CertifiedItem[] = [];
  if (input.attachmentCertificates && input.matchId) {
    fileItems = await verifier.verify(input.attachmentCertificates, { subject, matchId: input.matchId });
  }
  const certified = mergeCertifiedItems([contextItems, fileItems]);
  // Binding: every match-chat file needs a certified item for its message, a file whose certified hash is
  // the uploaded bytes' hash. The sender comes from that item; a partner's file needs message history.
  const senders = new Map<string, ExcerptSpeaker>();
  for (const { record } of attachments) {
    if (record.source !== 'match_chat') continue;
    const certifiedItem = certified.get(record.messageId!);
    if (!certifiedItem) throw new MessageCertificateError('ATTACHMENT_NOT_CERTIFIED');
    const certifiedHash = ATTACHMENT_KINDS.has(certifiedItem.kind) ? certifiedItem.attachment?.sha256 : undefined;
    if (!certifiedHash || !sameDigest(certifiedHash, record.sha256!)) throw new Refusal(400, 'ATTACHMENT_HASH_MISMATCH');
    if (certifiedItem.sender === 'match' && (!match!.messageHistoryAllowed || !input.includeMessageHistory)) {
      throw new Refusal(403, 'MESSAGE_CONTEXT_NOT_ALLOWED');
    }
    senders.set(record.attachmentId, certifiedItem.sender);
  }
  const excerpts: MessageExcerpt[] = contextItems.length > 0
    ? buildMessageExcerpts(contextItems, config.maxInputCharacters, config.maxEphemeralCharacters)
    : [];
  let promptBudget = PROMPT_ATTACHMENT_CHARACTERS;
  const promptAttachments: PromptAttachment[] = attachments.map(({ record }) => {
    const full = record.extracted?.text ?? '';
    const allowed = Math.max(0, Math.min(PROMPT_CHARACTERS_PER_ATTACHMENT, promptBudget));
    promptBudget -= Math.min(full.length, allowed);
    return {
      name: record.name,
      kind: record.kind,
      sharedBy: senders.get(record.attachmentId) === 'match' ? 'your match' : 'you',
      content: full.slice(0, allowed),
      truncated: Boolean(record.extracted?.truncated) || full.length > allowed,
    };
  });
  // One certificate may cover many messages. Count before excerpt trimming.
  return { attachments, excerpts, promptAttachments, verifiedMessageCount: contextItems.length };
}
