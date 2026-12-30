import type { TokenCredential } from '@azure/core-auth';
import type { ContainerClient } from '@azure/storage-blob';
import { QueueClient } from '@azure/storage-queue';
import type { AttachmentProcessingQueue } from './attachmentProcessor';
import type { AttachmentRecord, AttachmentStore } from './attachmentStore';
import { isUuid } from '../contextTypes';
import { SealedEnvelope, envelopeKey } from '../sealedEnvelope';
import { traceparent, job } from '../telemetry';

const purpose = 'mr-media-gamma/v1';
export const queueName = 'mr-media-gamma';

export function mediaClient(account: string, credential: TokenCredential, poison = false) {
  if (account !== 'onehookstorageag8rob') throw Error('Expected gamma media storage');
  return new QueueClient('https://' + account + '.queue.core.windows.net/' + queueName + (poison ? '-poison' : ''),
    credential, { retryOptions: { maxTries: 2 } });
}

export async function mediaKey(container: ContainerClient, create: boolean) {
  return new SealedEnvelope(await envelopeKey(container, 'media-keys/v1', create));
}

export class MediaPublisher {
  constructor(private readonly keys: () => Promise<SealedEnvelope>,
    private readonly publish: (token: string, delay: number) => Promise<void>) {}

  isAbandoned(record: AttachmentRecord) {
    return record.status === 'PROCESSING' && (!record.leaseUntil || Date.parse(record.leaseUntil) <= Date.now());
  }

  async prepare(subject: string, attachmentId: string, lease: string) {
    await this.send(subject, attachmentId, lease);
  }

  async enqueue(subject: string, attachmentId: string) {
    await this.send(subject, attachmentId);
  }

  private async send(subject: string, attachmentId: string, lease?: string) {
    const keys = await this.keys();
    await this.publish(keys.seal(purpose, { subject, attachmentId, lease, at: Date.now(), parent: traceparent() }), lease ? 3 : 0);
  }
}

export function mediaPublisher(account: string, container: ContainerClient, credential: TokenCredential) {
  const queue = mediaClient(account, credential);
  let key: Promise<SealedEnvelope> | undefined;
  return new MediaPublisher(() => key ??= mediaKey(container, true).catch(e => { key = undefined; throw e; }),
    async (token, delay) => {
      await queue.sendMessage(token, {visibilityTimeout:delay, abortSignal:AbortSignal.timeout(5000)});
    });
}

// The queue can win the race with the upload, or the host can die with a lease.
// Acknowledge only terminal records. Deleted uploads never recreate member data.
export async function deliverMedia(text: string, keys: SealedEnvelope, store: Pick<AttachmentStore, 'get'>,
  processor: Pick<AttachmentProcessingQueue, 'process'>, now = Date.now()) {
  const { subject, attachmentId, lease, at, parent } = keys.open(purpose, text);
  if (typeof subject !== 'string' || !subject || typeof attachmentId !== 'string' || !isUuid(attachmentId) ||
      !Number.isSafeInteger(at) || (lease !== undefined && !Number.isFinite(Date.parse(lease)))) throw Error('Invalid media event');
  const before = await store.get(subject, attachmentId);
  if (!before) {
    if (lease && now - at < 180000) throw Error('Upload not committed');
    return;
  }
  if (before.record.status !== 'PROCESSING') return;
  await job('attachment.process', () => processor.process(subject, attachmentId, lease ?? false), parent);
  if ((await store.get(subject, attachmentId))?.record.status === 'PROCESSING') throw Error('Extraction pending');
}

type DeliveryQueue = Pick<QueueClient,'receiveMessages'|'deleteMessage'>;
export async function receiveMedia(queue: DeliveryQueue, poison: Pick<QueueClient,'sendMessage'>,
  handle: (text: string) => Promise<void>) {
  const response = await queue.receiveMessages({ numberOfMessages: 1, visibilityTimeout: 240 });
  for (const message of response.receivedMessageItems) {
    try { await handle(message.messageText); }
    catch {
      if (message.dequeueCount < 5) throw Error('Media will retry');
      await poison.sendMessage(message.messageText);
      await queue.deleteMessage(message.messageId, message.popReceipt);
      throw Error('Media moved to poison queue');
    }
    await queue.deleteMessage(message.messageId, message.popReceipt);
  }
}
