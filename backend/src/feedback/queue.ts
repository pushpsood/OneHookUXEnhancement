import { QueueClient } from '@azure/storage-queue';
import type { TokenCredential } from "@azure/core-auth";
import { stableReference } from '../plaintextChatSessionStore';

export interface ReviewEvent { v: 1; ref: string; rev: string }
export interface ReviewQueue { send(job: ReviewEvent, due: number): Promise<void> }

// The GCM nonce is fresh for every revision. Derive a stable delivery id from
// ciphertext so that existing pending records can also be recovered.
export function eventFor(ref: string, sealed: string): ReviewEvent {
  return { v: 1, ref, rev: stableReference(sealed) };
}

export function parseReview(raw: unknown): ReviewEvent {
  let job: unknown = raw;
  if (typeof job === 'string' && job.length <= 512) {
    try { job = JSON.parse(job); } catch { throw Error('Invalid review event'); }
  }
  const value = job as Partial<ReviewEvent> | null;
  if (!value || value.v !== 1 || Object.keys(value).length !== 3 ||
      typeof value.ref !== 'string' || !/^feedback\/[\w-]{43}\/[\w-]{43}\.json$/.test(value.ref) ||
      typeof value.rev !== 'string' || !/^[\w-]{43}$/.test(value.rev)) throw Error('Invalid review event');
  return { v: 1, ref: value.ref, rev: value.rev };
}

export class AzureReviewQueue implements ReviewQueue {
  private readonly client: QueueClient;
  constructor(account: string, credential: TokenCredential) {
    if (!/^[a-z0-9]{3,24}$/.test(account)) throw Error('Invalid queue account');
    this.client = new QueueClient('https://' + account + '.queue.core.windows.net/mr-feedback',
      credential, { retryOptions: { maxTries: 1 } });
  }
  async send(job: ReviewEvent, due: number) {
    await this.client.sendMessage(JSON.stringify(job), {
      visibilityTimeout: Math.max(0, Math.ceil((due - Date.now()) / 1000)),
      abortSignal: AbortSignal.timeout(1800),
    });
  }
}
