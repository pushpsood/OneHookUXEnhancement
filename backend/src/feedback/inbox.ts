import { createHash } from 'node:crypto';
import type { ContainerClient } from '@azure/storage-blob';
import { stableReference } from '../plaintextChatSessionStore';
import { clean, type Exchange, type Receipt, type Receipts } from './receipt';
import { report, type Evidence, type Reviewer, type Ticket } from './reviewer';

interface Pending { sealed: string; due: number; attempts: number; at: number }
interface Record {
  version: 1;
  fingerprint: string;
  helpful: boolean;
  pending?: Pending;
  ticket?: Ticket;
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
      const { etag } = await blob.getProperties();
      if (!etag) throw new Error('No inbox ETag');
      const bytes = await blob.downloadToBuffer(0, undefined, { conditions: { ifMatch: etag } });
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
        metadata: { due: String(data.pending?.due ?? 0), status: data.pending ? 'pending' : data.ticket!.status },
      });
      return true;
    } catch (error) {
      if (!conflicts(error)) throw error;
      return false;
    }
  }
  async *due(now: number) {
    for await (const item of this.container.listBlobsFlat({ prefix: 'feedback/', includeMetadata: true })) {
      if (!item.metadata || (item.metadata.status === 'pending' && Number(item.metadata.due) <= now)) yield item.name;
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
  constructor(private readonly store: InboxStore, private readonly receipts: Receipts, private readonly reviewer: Reviewer,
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
        if (await this.store.write(path, { version: 1, fingerprint, helpful, pending }, existing?.etag)) return false;
      } catch (error) { if (!conflicts(error)) throw error; }
    }
    throw new Error('Review busy');
  }

  async process(path: string) {
    const current = await this.store.read(path);
    const pending = current?.data.pending;
    const now = this.now();
    if (!current || !pending || pending.due > now) return;
    // A bounded lease prevents several replicas calling the provider at once.
    const leased = { ...pending, due: now + 30000, attempts: pending.attempts + 1 };
    if (!await this.store.write(path, { ...current.data, pending: leased }, current.etag)) return;
    const claim = await this.store.read(path);
    if (!claim || claim.data.pending?.sealed !== leased.sealed || claim.data.pending.due !== leased.due) return;
    const event: Evidence = this.receipts.open(path, leased.sealed);
    let finding, fallback = false;
    try { finding = await this.reviewer.review(event); }
    catch {
      if (leased.attempts < 4 && now - leased.at < 3600000) {
        await this.store.write(path, { ...claim.data, pending: { ...leased, due: now + 15000 * 2 ** leased.attempts } }, claim.etag);
        console.warn('Feedback review deferred', { attempts: leased.attempts });
        return;
      }
      fallback = true;
      finding = 'other' as const;
    }
    const ticket = report(path.split('/').at(-1)!.slice(0, -5), leased.at, event, finding, fallback);
    const { pending: _discard, ...rest } = claim.data;
    if (await this.store.write(path, { ...rest, ticket }, claim.etag)) {
      console.info('Feedback ticket published', { finding, fallback, delayMs: now - leased.at });
    }
  }
  async drain() {
    const batch: Promise<void>[] = [];
    for await (const path of this.store.due(this.now())) {
      batch.push(this.process(path).catch(() => { console.error('Feedback review unavailable'); }));
      if (batch.length >= 4) await Promise.all(batch.splice(0));
    }
    await Promise.all(batch);
  }
}
