import { recordError } from '../telemetry';
import { createHash } from 'node:crypto';
import type { ContainerClient } from '@azure/storage-blob';
import { stableReference } from '../plaintextChatSessionStore';
import { clean, type Exchange, type Receipt, type Receipts } from './receipt';
import { eventFor, type ReviewQueue } from './queue';
import type { Evidence, Ticket } from './reviewer';

interface Pending { sealed: string; due: number; attempts: number; at: number }
interface Record {
  version: 1;
  fingerprint: string;
  helpful: boolean;
  pending?: Pending;
  ticket?: Ticket;
  guidance?: { caseKey:string; cycle:number; focus:string; expectation:string; actor:string; id:string };
  delivery?: { attempts: number; dequeueCount: number; revision: string };
}
export interface InboxStore {
  read(path: string): Promise<{ data: Record; etag: string } | undefined>;
  write(path: string, data: Record, etag?: string): Promise<boolean>;
  due(now: number): AsyncIterable<string>;
}
const conflicts = (error: unknown) => [409,412].includes((error as {statusCode:number}).statusCode);

export class BlobInbox implements InboxStore {
  constructor(private readonly container: ContainerClient) {}
  async read(path: string) {
    const blob = this.container.getBlockBlobClient(path);
    try {
      // A second reviewer can claim the job between HEAD and GET. One download
      // returns a coherent version and body while writes still require its ETag.
      const { etag, readableStreamBody } = await blob.download();
      if (!etag || !readableStreamBody) throw new Error('Incomplete inbox read');
      const chunks: Buffer[] = [];
      for await (const chunk of readableStreamBody) chunks.push(Buffer.from(chunk));
      const bytes = Buffer.concat(chunks);
      return { data: JSON.parse(bytes.toString('utf8')) as Record, etag };
    } catch (error) {
      if ((error as {statusCode:number}).statusCode !== 404) throw error;
      return undefined;
    }
  }
  async write(path: string, data: Record, etag?: string) {
    try {
      await this.container.getBlockBlobClient(path).uploadData(Buffer.from(JSON.stringify(data)), {
        conditions: etag ? { ifMatch: etag } : { ifNoneMatch: '*' },
        metadata: { due: String(data.pending?.due ?? 0),
          dispatch: data.ticket?.engineering?.action === 'praise' ? 'complete' : 'pending', status: data.pending ? 'pending' : data.ticket!.status },
      });
      return true;
    } catch (error) {
      if (!conflicts(error)) throw error;
      return false;
    }
  }
  async *due(now: number) {
    for await (const item of this.container.listBlobsFlat({ prefix: 'feedback/', includeMetadata: true })) {
      if (item.metadata?.status === 'open' && item.metadata.dispatch !== 'complete'
        && Number(item.metadata.due ?? 0) <= now) yield item.name;
      else if (!item.metadata || (item.metadata.status === 'pending' && Number(item.metadata.due) <= now)) yield item.name;
    }
  }
}

export class InvalidVote extends Error {}
export interface FeedbackPort {
  issue(subject: string, exchange: Exchange): string | undefined;
  submit(subject: string, input: unknown): Promise<boolean>;
}

// One authoritative envelope per member + response. A conditional replacement
// publishes the ticket and removes its raw evidence in the same atomic write.
export class FeedbackInbox implements FeedbackPort {
  constructor(private readonly store: InboxStore, private readonly receipts: Receipts, private readonly queue: ReviewQueue,
    private readonly now: () => number = Date.now) {}
  issue(subject: string, turn: Exchange) { return this.receipts.issue(subject, turn, this.now()); }

  async submit(subject: string, input: unknown) {
    if (!input || typeof input !== 'object' || Object.keys(input).some(k => !['helpful','feedbackToken','detail'].includes(k))) throw new InvalidVote();
    const { helpful, feedbackToken, detail } = input as { helpful?: unknown; feedbackToken?: unknown; detail?: unknown };
    if (typeof helpful !== 'boolean' || typeof feedbackToken !== 'string' || feedbackToken.length > 12000 ||
      (detail !== undefined && (typeof detail !== 'string' || detail.length > 1000 || !detail.trim()))) throw new InvalidVote();
    let receipt: Receipt;
    try { receipt = this.receipts.open(subject, feedbackToken); } catch { throw new InvalidVote(); }
    const { id, expires, ...content } = receipt;
    const at = this.now();
    if (!id || !(expires > at)) throw new InvalidVote();
    const path = 'feedback/' + stableReference(subject) + '/' + id + '.json';
    const event: Evidence = { ...content, helpful, ...(detail && { detail: clean(detail.trim(), 1000) }) };
    const fingerprint = createHash('sha256').update(JSON.stringify([id, helpful, event.detail])).digest('hex');
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const existing = await this.store.read(path);
        if (existing?.data.fingerprint === fingerprint || (existing?.data.helpful === helpful && !detail)) return !!existing.data.ticket;
        const pending = { sealed: this.receipts.seal(path, event), at, due: at + (detail ? 0 : 15000), attempts: 0 };
        if (await this.store.write(path, { version: 1, fingerprint, helpful, pending }, existing?.etag)) {
          // The conditional write is the commit point. Failed or interrupted
          // sends leave a durable, independently recoverable pending record.
          try { await this.queue.send(eventFor(path, pending.sealed), pending.due); }
          catch (error) { recordError(error, undefined, 'degraded'); }
          return false;
        }
      } catch (error) { if (!conflicts(error)) throw error; }
    }
    throw new Error('Review busy');
  }
}
