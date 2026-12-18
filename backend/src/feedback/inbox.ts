import { recordError } from '../telemetry';
import { createHash } from 'node:crypto';
import type { ContainerClient } from '@azure/storage-blob';
import { stableReference } from '../plaintextChatSessionStore';
import { clean, type Exchange, type Receipt, type Receipts } from './receipt';
import { eventFor, type ReviewQueue } from './queue';
import type { Evidence, Ticket } from './reviewer';

import type { ReplyRating } from '../generated/mrOneHookModels';

export const explanationWindowMs = 5 * 60_000;
const typingExtensionMs = 2 * 60_000;
const extensionThresholdMs = 30_000;
interface Pending { sealed: string; due: number; attempts: number; at: number; explainUntil?: number; extensionUsed?: boolean; hasDetail?: boolean }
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
  existing?(prefix: string, wanted: Set<string>): Promise<string[]>;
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
  // One member-scoped listing skips reads for unrated messages. Never scan another member's partition.
  async existing(prefix: string, wanted: Set<string>) {
    const found: string[] = [];
    for await (const item of this.container.listBlobsFlat({ prefix })) {
      if (wanted.has(item.name)) found.push(item.name);
      if (found.length === wanted.size) break;
    }
    return found;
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
export class VoteLocked extends Error {}
function project(data: Record, now: number): ReplyRating {
  const p = data.pending;
  const hasDetail = data.ticket?.hasDetail ?? p?.hasDetail ?? false;
  return { helpful: data.helpful, hasDetail,
    ...(!hasDetail && p && !p.attempts && p.explainUntil && now < p.explainUntil
      ? { explainUntil: new Date(p.explainUntil).toISOString(), ...(p.extensionUsed && { extensionUsed: true }) } : {}) };
}
export interface FeedbackPort {
  issue(subject: string, exchange: Exchange): string | undefined;
  record(subject: string, input: unknown): Promise<{reviewed: boolean; rating: ReplyRating}>;
  ratings(subject: string, exchanges: string[]): Promise<Map<string, ReplyRating>>;
}

// One authoritative envelope per member + response. A conditional replacement
// publishes the ticket and removes its raw evidence in the same atomic write.
export class FeedbackInbox implements FeedbackPort {
  constructor(private readonly store: InboxStore, private readonly receipts: Receipts, private readonly queue: ReviewQueue,
    private readonly now: () => number = Date.now) {}
  issue(subject: string, turn: Exchange) { return this.receipts.issue(subject, turn, this.now()); }

  async ratings(subject: string, exchanges: string[]) {
    const ratings = new Map<string, ReplyRating>();
    if (!exchanges.length) return ratings;
    const prefix = 'feedback/' + stableReference(subject) + '/';
    const ids = new Map(exchanges.map(exchange =>
      [prefix + stableReference(JSON.stringify([subject, exchange])) + '.json', exchange]));
    const paths = ids.size > 2 && this.store.existing ?
      await this.store.existing(prefix, new Set(ids.keys())) : [...ids.keys()];
    for (let i=0; i<paths.length; i+=6) {
      await Promise.all(paths.slice(i,i+6).map(async path => {
        const id = ids.get(path);
        if (!id) return;
        const row = await this.store.read(path);
        if (row) ratings.set(id, project(row.data, this.now()));
      }));
    }
    return ratings;
  }

  async submit(subject: string, input: unknown) {
    return (await this.record(subject, input)).reviewed;
  }

  async record(subject: string, input: unknown) {
    if (!input || typeof input !== 'object' || Object.keys(input).some(k => !['helpful','feedbackToken','detail','extend'].includes(k))) throw new InvalidVote();
    const { helpful, feedbackToken, detail, extend } = input as {
      helpful?: unknown; feedbackToken?: unknown; detail?: unknown; extend?: unknown;
    };
    if (extend !== undefined && (extend !== true || detail !== undefined)) throw new InvalidVote();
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
        const now = this.now();
        if (extend) {
          // Only a signal reaches the service. Never store a draft or track keystrokes.
          const p = existing?.data.pending;
          if (!existing || existing.data.helpful !== helpful || existing.data.ticket || !p ||
              p.attempts || p.hasDetail || !p.explainUntil || now >= p.explainUntil) throw new VoteLocked();
          if (p.extensionUsed) return { reviewed:false, rating:project(existing.data, now) };
          if (p.explainUntil !== p.at + explanationWindowMs || now < p.explainUntil - extensionThresholdMs)
            throw new VoteLocked();
          const due = p.explainUntil + typingExtensionMs;
          const data = { ...existing.data, pending: { ...p, due, explainUntil:due, extensionUsed:true } };
          // The worker compares the same ETag before claiming. The original wakeup reads the
          // new due time. The timer sweep recovers a failed publication of the second wakeup.
          if (!await this.store.write(path, data, existing.etag)) continue;
          try { await this.queue.send(eventFor(path, p.sealed), due); }
          catch (error) { recordError(error, undefined, 'degraded'); }
          return { reviewed:false, rating:project(data, this.now()) };
        }
        let evidence = event;
        if (existing) {
          const previous = existing.data;
          if (previous.helpful !== helpful) throw new VoteLocked();
          // A retry acknowledges the same record and never extends the window.
          if (!detail || previous.fingerprint === fingerprint)
            return { reviewed: !!previous.ticket, rating: project(previous, now) };
          const first = previous.pending;
          if (previous.ticket || !first || first.attempts || first.hasDetail ||
              !first.explainUntil || now >= first.explainUntil) throw new VoteLocked();
          // A restored receipt cannot replace the evidence attached to the first vote.
          const original: Evidence = this.receipts.open(path, first.sealed);
          evidence = { ...original, detail: event.detail! };
        }
        const start = existing?.data.pending?.at ?? at;
        const pending = { sealed: this.receipts.seal(path, evidence), at:start, attempts:0,
          due: detail ? now : start + explanationWindowMs, hasDetail:!!detail,
          ...(!detail && { explainUntil:start + explanationWindowMs }) };
        const data: Record = { version:1, fingerprint, helpful, pending };
        if (await this.store.write(path, data, existing?.etag)) {
          // The conditional write is the commit point. Failed or interrupted
          // sends leave a durable, independently recoverable pending record.
          try { await this.queue.send(eventFor(path, pending.sealed), pending.due); }
          catch (error) { recordError(error, undefined, 'degraded'); }
          return { reviewed:false, rating:project(data, this.now()) };
        }
      } catch (error) { if (!conflicts(error)) throw error; }
    }
    throw new Error('Review busy');
  }
}
