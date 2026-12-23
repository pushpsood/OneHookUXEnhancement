import { verifyEvidence, EvidenceIncident } from './integrity.cjs';
export { EvidenceIncident } from './integrity.cjs';
import { recordError, span } from '../telemetry';
import type { ContainerClient } from '@azure/storage-blob';
import { afterFeedback, sessionBlobName, stableReference } from '../plaintextChatSessionStore';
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
  format?: 'inline';
  ciphertext?: string;
  rev: string;
  previous?: string;
  fault?: boolean;
}
interface PositiveRating {
  at: number;
  explainUntil?: number;
  extensionUsed?: boolean;
  note?: string;
}
interface Record {
  positive?: PositiveRating;
  incident?: { code: string; at: string; notified?: boolean; retryAt?: number };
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
  protect?(subject: string, sessionId: string): Promise<(() => Promise<void>) | undefined>;
  read(path: string): Promise<{ data: Record; etag: string } | undefined>;
  write(path: string, data: Record, etag?: string): Promise<boolean>;
  due(now: number): AsyncIterable<{ path: string; auditOnly: boolean }>;
  verify(path: string, row: { data: Record; etag: string }, keys: Receipts): Promise<string>;
  cleanup(path: string, row: { data: Record; etag: string }): Promise<void>;
  existing?(prefix: string, wanted: Set<string>): Promise<string[]>;
}
const conflicts = (error: unknown) => [409, 412].includes((error as { statusCode: number }).statusCode);

export class BlobInbox implements InboxStore {
  constructor(
    private readonly container: ContainerClient,
    private readonly wake?: ReviewQueue,
    private readonly fence?: InboxStore['protect'],
  ) {}
  async protect(subject: string, sessionId: string) {
    if(this.fence)return this.fence(subject,sessionId);
    const lease = this.container.getBlockBlobClient(sessionBlobName(subject, sessionId)).getBlobLeaseClient();
    try {
      await afterFeedback(() => lease.acquireLease(15));
    } catch (error) {
      // The client can rate an already deleted chat. The bound receipt
      // contains the whole snapshot and does not require a session read.
      if ((error as { statusCode?: number }).statusCode === 404) return;
      throw error;
    }
    const renew = setInterval(() => {
      void lease.renewLease().catch((error) => recordError(error, 'storage', 'degraded'));
    }, 5000);
    renew.unref();
    return async () => {
      clearInterval(renew);
      try {
        await lease.releaseLease();
      } catch (error) {
        recordError(error, 'storage', 'degraded');
      }
    };
  }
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
          ...(data.incident && { integrity: data.incident.notified ? 'blocked' : 'notify' }),
          due: String(data.incident?.retryAt ?? data.pending?.due ?? 0),
          dispatch:
            data.positive ||
            data.ticket?.status === 'synthetic' ||
            data.ticket?.engineering?.action === 'praise' ||
            (!!data.ticket?.engineering?.caseKey && !data.closure && !data.guidance && !data.evidence?.fault)
              ? 'complete'
              : 'pending',
          status: data.positive ? 'positive' : data.pending ? 'pending' : data.ticket!.status,
        },
      });
      return true;
    } catch (error) {
      if (!conflicts(error)) throw error;
      return false;
    }
  }
  private legacy(path: string, rev: string, role: string) {
    return this.container.getBlockBlobClient(path + '.evidence/' + rev + '/' + role);
  }

  // A signed receipt is authenticated before use. Availability errors stay
  // retryable. Never turn a timeout, 403 or service failure into evidence loss.
  async verify(path: string, row: { data: Record; etag: string }, keys: Receipts): Promise<string> {
    const { data } = row;
    try {
      const ciphertext = await verifyEvidence(data, async (rev: string, role: string) =>
        (await this.legacy(path, rev, role).downloadToBuffer()).toString(),
      );
      try {
        const event = keys.open(path, ciphertext);
        if (
          event.helpful !== data.helpful ||
          !!event.detail !== !!(data.pending?.hasDetail ?? data.ticket?.hasDetail)
        )
          throw new Error();
      } catch {
        throw new EvidenceIncident('corrupt');
      }
      return ciphertext;
    } catch (error) {
      if (!(error instanceof EvidenceIncident)) throw error;
      if (!data.incident) {
        await signalIncident(error);
        const incident = { code: error.code, at: new Date().toISOString() };
        // Never overwrite an erasure, a new rating revision or a concurrent
        // decision. The next attempt must revalidate the winning revision.
        if (await this.write(path, { ...data, incident }, row.etag)) {
          // A notification is a reference only. The minute sweep retries
          // delivery until the engineering worker acknowledges the alert.
          try {
            await this.wake?.send(eventFor(path, incident.at), Date.now());
          } catch (failure) {
            recordError(failure, undefined, 'degraded');
          }
        }
      }
      throw error;
    }
  }

  // Only synchronized resolutions and explicit test fixtures are eligible.
  // External legacy objects can be cleared, never created or reconstructed.
  async cleanup(path: string, row: { data: Record; etag: string }) {
    const { data } = row;
    if (
      !data.cleanupReady ||
      data.incident ||
      data.evidence?.fault ||
      (!data.positive && !['resolved', 'synthetic'].includes(data.ticket?.status ?? ''))
    )
      return;
    if (data.evidence) {
      for (const rev of [data.evidence.format ? undefined : data.evidence.rev, data.evidence.previous]) {
        if (!rev) continue;
        if (!/^[\w-]{43}$/.test(rev)) throw Error('Invalid evidence revision');
        for (const role of ['primary', 'recovery']) {
          const blob = this.legacy(path, rev, role);
          try {
            const { etag } = await blob.getProperties();
            if (!etag) throw Error('Missing revision');
            await blob.uploadData(Buffer.alloc(0), {
              conditions: { ifMatch: etag },
              metadata: { status: 'purged' },
            });
          } catch (error) {
            if ((error as { statusCode?: number }).statusCode !== 404) throw error;
          }
        }
      }
    }
    const { evidence: _release, cleanupReady: _ready, ...audit } = data;
    if (!(await this.write(path, audit, row.etag))) throw Error('Evidence cleanup conflict');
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
      if (!item.name.endsWith('.json') || item.metadata?.integrity === 'blocked') continue;
      const meta = item.metadata;
      if (!meta || meta.cleanup === 'pending' || meta.status === 'open' || meta.status === 'pending') {
        yield {
          path: item.name,
          auditOnly: !!meta && (meta.dispatch === 'complete' || Number(meta.due) > now),
        };
      }
    }
  }
}

export async function signalIncident(error: InstanceType<typeof EvidenceIncident>) {
  await span('feedback.evidence', async () =>
    recordError(error, error.code === 'missing' ? 'evidence.missing' : 'evidence.corrupt'),
  );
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
  const p = data.positive ?? data.pending;
  const hasDetail = data.positive
    ? !!data.positive.note
    : (data.ticket?.hasDetail ?? data.pending?.hasDetail ?? false);
  return {
    helpful: data.helpful,
    hasDetail,
    ...(!hasDetail && p && !data.pending?.attempts && p.explainUntil && now < p.explainUntil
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
    const { id, expires, sessionId, ...content } = receipt;
    const at = this.now();
    if (!id || !(expires > at)) throw new InvalidVote();
    const path = 'feedback/' + stableReference(subject) + '/' + id + '.json';
    const event: Evidence = { ...content, helpful, ...(detail && { detail: clean(detail.trim(), 1000) }) };
    // Only an authenticated, server-issued session binding can fence deletion.
    // Keep model work and queue latency entirely outside the critical section.
    let unlock =
      !helpful && !statusOnly && sessionId ? await this.store.protect?.(subject, sessionId) : undefined;
    const release = async () => {
      const finish = unlock;
      unlock = undefined;
      await finish?.();
    };
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          const existing = await this.store.read(path);
          const now = this.now();
          // Positive feedback completes in the request. Never persist the
          // exchange or enqueue an investigation for it. Older, already pending
          // votes use the worker's guarded transition below.
          if (helpful && (!existing || existing.data.positive)) {
            const prior = existing?.data;
            const positive = prior?.positive;
            if (!prior && (statusOnly || extend)) throw new VoteLocked('FEEDBACK_VOTE_REQUIRED');
            if (prior && positive) {
              const rating = project(prior, now);
              if (statusOnly) return { reviewed: false, rating };
              if (!extend && !detail) throw new VoteLocked('FEEDBACK_VOTE_LOCKED', rating);
              if (positive.note) throw new VoteLocked('FEEDBACK_DETAIL_LOCKED', rating);
              if (!rating.explainUntil) throw new VoteLocked('FEEDBACK_WINDOW_EXPIRED', rating);
              if (extend) {
                if (positive.extensionUsed) throw new VoteLocked('FEEDBACK_EXTENSION_USED', rating);
                if (now < positive.at + explanationWindowMs - extensionThresholdMs)
                  throw new VoteLocked('FEEDBACK_EXTENSION_TOO_EARLY', rating);
              }
            }
            const start = positive?.at ?? now;
            const data: Record = {
              version: 1,
              helpful: true,
              positive: event.detail
                ? { at: start, note: this.receipts.seal('positive:' + path, { detail: event.detail }) }
                : {
                    at: start,
                    explainUntil: start + explanationWindowMs + (extend ? typingExtensionMs : 0),
                    ...(extend && { extensionUsed: true }),
                  },
            };
            if (!(await this.store.write(path, data, existing?.etag))) continue;
            return { reviewed: false, rating: project(data, this.now()) };
          }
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
            if (
              previous.ticket ||
              !first ||
              first.attempts ||
              !first.explainUntil ||
              now >= first.explainUntil
            )
              throw new VoteLocked('FEEDBACK_WINDOW_EXPIRED', rating);
            const sealed = await this.store.verify(path, existing, this.receipts);
            if (extend) {
              // Only an activity signal reaches the service. Never store a draft or track keystrokes.
              if (first.extensionUsed) throw new VoteLocked('FEEDBACK_EXTENSION_USED', rating);
              if (
                first.explainUntil !== first.at + explanationWindowMs ||
                now < first.explainUntil - extensionThresholdMs
              )
                throw new VoteLocked('FEEDBACK_EXTENSION_TOO_EARLY', rating);
              const due = first.explainUntil + typingExtensionMs;
              const data = {
                ...previous,
                pending: { ...first, due, explainUntil: due, extensionUsed: true },
              };
              if (!(await this.store.write(path, data, existing.etag))) continue;
              await release();
              try {
                await this.queue.send(eventFor(path, first.sealed), due);
              } catch (error) {
                recordError(error, undefined, 'degraded');
              }
              return { reviewed: false, rating: project(data, this.now()) };
            }
            // A restored receipt cannot replace the evidence attached to the first vote.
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
              format: 'inline',
              ...(existing?.data.evidence &&
                !existing.data.evidence.format && { previous: existing.data.evidence.rev }),
            },
          };
          if (await this.store.write(path, data, existing?.etag)) {
            await release();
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
    } finally {
      await release();
    }
  }
}
