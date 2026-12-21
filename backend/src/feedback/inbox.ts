import { recordError } from '../telemetry';
import type { ContainerClient } from '@azure/storage-blob';
import { stableReference } from '../plaintextChatSessionStore';
import { clean, type Exchange, type Receipt, type Receipts } from './receipt';
import { eventFor, type ReviewQueue } from './queue';
import type { Evidence, Ticket } from './reviewer';

import type { ReplyRating } from '../generated/mrOneHookModels';

export const explanationWindowMs = 5 * 60_000;
const typingExtensionMs = 2 * 60_000;
const extensionThresholdMs = 30_000;
interface Pending {
  sealed: string;
  due: number;
  attempts: number;
  at: number;
  explainUntil?: number;
  extensionUsed?: boolean;
  hasDetail?: boolean;
}
interface Retention {
  rev: string;
  previous?: string;
  fault?: boolean;
}
interface Record {
  evidence?: Retention;
  cleanupReady?: boolean;
  closure?: { id: string; reason: string; actor: string; at: string; request: string };

  version: 1;
  helpful: boolean;
  pending?: Pending;
  ticket?: Ticket;
  guidance?: {
    caseKey: string;
    cycle: number;
    focus: string;
    expectation: string;
    actor: string;
    id: string;
  };
  delivery?: { attempts: number; dequeueCount: number; revision: string };
}
export interface InboxStore {
  read(path: string): Promise<{ data: Record; etag: string } | undefined>;
  write(path: string, data: Record, etag?: string): Promise<boolean>;
  due(now: number): AsyncIterable<string>;
  reconcile?(path: string, data: Record, keys: Receipts): Promise<string | undefined>;
  existing?(prefix: string, wanted: Set<string>): Promise<string[]>;
}
const conflicts = (error: unknown) => [409, 412].includes((error as { statusCode: number }).statusCode);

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
      if ((error as { statusCode: number }).statusCode !== 404) throw error;
      return undefined;
    }
  }
  async write(path: string, data: Record, etag?: string) {
    try {
      await this.container.getBlockBlobClient(path).uploadData(Buffer.from(JSON.stringify(data)), {
        conditions: etag ? { ifMatch: etag } : { ifNoneMatch: '*' },
        metadata: {
          ...(data.cleanupReady && data.evidence && { cleanup: 'pending' }),
          due: String(data.pending?.due ?? 0),
          dispatch:
            data.ticket?.status === 'synthetic' ||
            data.ticket?.engineering?.action === 'praise' ||
            (!!data.ticket?.engineering.caseKey && !data.closure && !data.guidance && !data.evidence?.fault)
              ? 'complete'
              : 'pending',
          status: data.pending ? 'pending' : data.ticket!.status,
        },
      });
      return true;
    } catch (error) {
      if (!conflicts(error)) throw error;
      return false;
    }
  }
  // Only the intake worker can decrypt. The two replicas live outside session
  // retention but under the member's erase prefix. No path comes from a model.
  async reconcile(path: string, data: Record, keys: Receipts) {
    const proof = data.evidence;
    if (!proof) return data.pending?.sealed;
    const rev = proof.rev;
    if (![rev, proof.previous ?? rev].every((r) => /^[\w-]{43}$/.test(r)))
      throw Error('Bad evidence revision');
    const load = async (id: string, role: string) => {
      const blob = this.container.getBlockBlobClient(path + '.evidence/' + id + '/' + role);
      try {
        const { etag, readableStreamBody } = await blob.download();
        if (!etag || !readableStreamBody) throw Error('Incomplete evidence read');
        const bytes: Buffer[] = [];
        for await (const part of readableStreamBody) bytes.push(Buffer.from(part));
        return { blob, etag, value: Buffer.concat(bytes).toString() };
      } catch (e) {
        if ((e as { statusCode?: number }).statusCode !== 404) throw e;
        return { blob, etag: undefined, value: '' };
      }
    };
    const replicas = (id: string) => Promise.all(['primary', 'recovery'].map((role) => load(id, role)));
    const copies = await replicas(rev);
    const purge = data.cleanupReady && ['resolved', 'synthetic'].includes(data.ticket?.status ?? '');
    const value = [data.pending?.sealed, ...copies.map((c) => c.value)].find(
      (x) => x && stableReference(x) === rev,
    );
    if (!purge) {
      if (!value) throw Error('Feedback evidence unavailable');
      try {
        keys.open(path, value);
      } catch {
        throw Error('Feedback evidence unavailable');
      }
    }
    const target = purge ? '' : value!;
    const changes = copies.filter((c) => c.value !== target);
    if (purge && proof.previous) changes.push(...(await replicas(proof.previous)).filter((c) => c.value));
    if (!changes.length && !purge && !proof.fault && (!data.pending || data.pending.sealed === target))
      return target;
    const row = await this.read(path);
    if (row?.data.evidence?.rev !== rev || !!row.data.cleanupReady !== !!data.cleanupReady) return;
    for (const { blob, etag } of changes) {
      try {
        const saved = await blob.uploadData(Buffer.from(target), {
          conditions: etag ? { ifMatch: etag } : { ifNoneMatch: '*' },
          metadata: { status: purge ? 'purged' : 'protected' },
        });
        // Account erasure can race an absent-copy repair. Never leave an orphan.
        if (!purge && !(await this.read(path))) {
          await blob.uploadData(Buffer.alloc(0), { conditions: { ifMatch: saved.etag! } });
          return;
        }
      } catch (e) {
        if (!conflicts(e)) throw e;
        if ((await blob.downloadToBuffer()).toString() !== target) throw Error('Evidence repair conflict');
      }
    }
    const fresh = row.data;
    if (purge) {
      delete fresh.evidence;
      delete fresh.cleanupReady;
    } else {
      if (!fresh.evidence?.fault && (!fresh.pending || fresh.pending.sealed === target)) return target;
      delete fresh.evidence!.fault;
      if (fresh.pending) fresh.pending.sealed = target;
    }
    if (!(await this.write(path, fresh, row.etag))) throw Error('Evidence reconciliation conflict');
    return target;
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
      if (!item.name.endsWith('.json')) continue;
      if (
        item.metadata?.cleanup === 'pending' ||
        (item.metadata?.status === 'open' &&
          item.metadata.dispatch === 'complete' &&
          item.name.charCodeAt(53) % 12 === Math.floor(now / 300000) % 12)
      )
        yield item.name;
      else if (
        item.metadata?.status === 'open' &&
        item.metadata.dispatch !== 'complete' &&
        Number(item.metadata.due ?? 0) <= now
      )
        yield item.name;
      else if (!item.metadata || (item.metadata.status === 'pending' && Number(item.metadata.due) <= now))
        yield item.name;
    }
  }
}

export class InvalidVote extends Error {}
type FeedbackConflict =
  | 'FEEDBACK_VOTE_REQUIRED'
  | 'FEEDBACK_VOTE_LOCKED'
  | 'FEEDBACK_DETAIL_LOCKED'
  | 'FEEDBACK_WINDOW_EXPIRED'
  | 'FEEDBACK_EXTENSION_TOO_EARLY'
  | 'FEEDBACK_EXTENSION_USED';

export class VoteLocked extends Error {
  constructor(
    readonly code: FeedbackConflict,
    readonly rating?: ReplyRating,
  ) {
    super(code);
    this.name = 'VoteLocked';
  }
}
function project(data: Record, now: number): ReplyRating {
  const p = data.pending;
  const hasDetail = data.ticket?.hasDetail ?? p?.hasDetail ?? false;
  return {
    helpful: data.helpful,
    hasDetail,
    ...(!hasDetail && p && !p.attempts && p.explainUntil && now < p.explainUntil
      ? {
          explainUntil: new Date(p.explainUntil).toISOString(),
          ...(p.extensionUsed && { extensionUsed: true }),
        }
      : {}),
  };
}
export interface FeedbackPort {
  issue(subject: string, exchange: Exchange): string | undefined;
  record(subject: string, input: unknown): Promise<{ reviewed: boolean; rating: ReplyRating }>;
  ratings(subject: string, exchanges: string[]): Promise<Map<string, ReplyRating>>;
}

// One immutable vote per member + response. Only a winning conditional
// write may publish a new encrypted revision or enqueue a delivery.
export class FeedbackInbox implements FeedbackPort {
  constructor(
    private readonly store: InboxStore,
    private readonly receipts: Receipts,
    private readonly queue: ReviewQueue,
    private readonly now: () => number = Date.now,
  ) {}
  issue(subject: string, turn: Exchange) {
    return this.receipts.issue(subject, turn, this.now());
  }

  async ratings(subject: string, exchanges: string[]) {
    const ratings = new Map<string, ReplyRating>();
    if (!exchanges.length) return ratings;
    const prefix = 'feedback/' + stableReference(subject) + '/';
    const ids = new Map(
      exchanges.map((exchange) => [
        prefix + stableReference(JSON.stringify([subject, exchange])) + '.json',
        exchange,
      ]),
    );
    const paths =
      ids.size > 2 && this.store.existing
        ? await this.store.existing(prefix, new Set(ids.keys()))
        : [...ids.keys()];
    for (let i = 0; i < paths.length; i += 6) {
      await Promise.all(
        paths.slice(i, i + 6).map(async (path) => {
          const id = ids.get(path);
          if (!id) return;
          const row = await this.store.read(path);
          if (row) ratings.set(id, project(row.data, this.now()));
        }),
      );
    }
    return ratings;
  }

  async submit(subject: string, input: unknown) {
    return (await this.record(subject, input)).reviewed;
  }

  async record(subject: string, input: unknown) {
    if (
      !input ||
      typeof input !== 'object' ||
      Object.keys(input).some(
        (k) => !['helpful', 'feedbackToken', 'detail', 'extend', 'statusOnly'].includes(k),
      )
    )
      throw new InvalidVote();
    const { helpful, feedbackToken, detail, extend, statusOnly } = input as {
      helpful?: unknown;
      feedbackToken?: unknown;
      detail?: unknown;
      extend?: unknown;
      statusOnly?: unknown;
    };
    if (statusOnly !== undefined && (statusOnly !== true || extend !== undefined || detail !== undefined))
      throw new InvalidVote();
    if (extend !== undefined && (extend !== true || detail !== undefined)) throw new InvalidVote();
    if (
      typeof helpful !== 'boolean' ||
      typeof feedbackToken !== 'string' ||
      feedbackToken.length > 230000 ||
      (detail !== undefined && (typeof detail !== 'string' || detail.length > 1000 || !detail.trim()))
    )
      throw new InvalidVote();
    let receipt: Receipt;
    try {
      receipt = this.receipts.open(subject, feedbackToken);
    } catch {
      throw new InvalidVote();
    }
    const { id, expires, ...content } = receipt;
    const at = this.now();
    if (!id || !(expires > at)) throw new InvalidVote();
    const path = 'feedback/' + stableReference(subject) + '/' + id + '.json';
    const event: Evidence = { ...content, helpful, ...(detail && { detail: clean(detail.trim(), 1000) }) };
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const existing = await this.store.read(path);
        const now = this.now();
        let evidence = event;
        if (!existing) {
          if (extend || statusOnly) throw new VoteLocked('FEEDBACK_VOTE_REQUIRED');
        } else {
          // Every failed conditional write rechecks the winner and the clock. A status
          // read can never create a vote, change a deadline or publish a queue event.
          const previous = existing.data;
          const rating = project(previous, now);
          if (previous.helpful !== helpful) throw new VoteLocked('FEEDBACK_VOTE_LOCKED', rating);
          if (statusOnly) return { reviewed: !!previous.ticket, rating };
          if (!extend && !detail) throw new VoteLocked('FEEDBACK_VOTE_LOCKED', rating);
          if (rating.hasDetail) throw new VoteLocked('FEEDBACK_DETAIL_LOCKED', rating);
          const first = previous.pending;
          if (previous.ticket || !first || first.attempts || !first.explainUntil || now >= first.explainUntil)
            throw new VoteLocked('FEEDBACK_WINDOW_EXPIRED', rating);
          if (extend) {
            // Only an activity signal reaches the service. Never store a draft or track keystrokes.
            if (first.extensionUsed) throw new VoteLocked('FEEDBACK_EXTENSION_USED', rating);
            if (
              first.explainUntil !== first.at + explanationWindowMs ||
              now < first.explainUntil - extensionThresholdMs
            )
              throw new VoteLocked('FEEDBACK_EXTENSION_TOO_EARLY', rating);
            const due = first.explainUntil + typingExtensionMs;
            const data = { ...previous, pending: { ...first, due, explainUntil: due, extensionUsed: true } };
            if (!(await this.store.write(path, data, existing.etag))) continue;
            try {
              await this.queue.send(eventFor(path, first.sealed), due);
            } catch (error) {
              recordError(error, undefined, 'degraded');
            }
            return { reviewed: false, rating: project(data, this.now()) };
          }
          // A restored receipt cannot replace the evidence attached to the first vote.
          const sealed = (await this.store.reconcile?.(path, previous, this.receipts)) ?? first.sealed;
          const original: Evidence = this.receipts.open(path, sealed);
          evidence = { ...original, detail: event.detail! };
        }
        const start = existing?.data.pending?.at ?? now;
        const pending = {
          sealed: this.receipts.seal(path, evidence),
          at: start,
          attempts: 0,
          due: detail ? now : start + explanationWindowMs,
          hasDetail: !!detail,
          ...(!detail && { explainUntil: start + explanationWindowMs }),
        };
        const data: Record = {
          version: 1,
          helpful,
          pending,
          evidence: {
            rev: stableReference(pending.sealed),
            ...(existing?.data.evidence && { previous: existing.data.evidence.rev }),
          },
        };
        if (await this.store.write(path, data, existing?.etag)) {
          await this.store.reconcile?.(path, data, this.receipts);
          // The conditional write is the commit point. Failed or interrupted
          // sends leave a durable, independently recoverable pending record.
          try {
            await this.queue.send(eventFor(path, pending.sealed), pending.due);
          } catch (error) {
            recordError(error, undefined, 'degraded');
          }
          return { reviewed: false, rating: project(data, this.now()) };
        }
      } catch (error) {
        if (!conflicts(error)) throw error;
      }
    }
    throw new Error('Review busy');
  }
}
