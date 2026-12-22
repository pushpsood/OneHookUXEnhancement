import { legacyPraise } from './integrity.cjs';
import { randomUUID } from 'node:crypto';
import { eventFor, type ReviewQueue } from './queue';
import type { Ticket } from './reviewer';
import type { FeedbackInvestigation } from '../generated/mrOneHookModels';
import policy from './reviewScope.json';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { ContainerClient } from '@azure/storage-blob';
import type { FeedbackTicket, ReviewChatFeedbackResponseContent } from '../generated/mrOneHookModels';
import type { Receipts } from './receipt';
import { EvidenceIncident, signalIncident, type InboxStore } from './inbox';
import { stableReference } from '../plaintextChatSessionStore';

// These are public identifiers from OneHook Admin's config.json. Member pool
// credentials are never accepted, even if the member has a similarly named role.
const issuer = 'https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_uuMBMzaxp';
const keys = createRemoteJWKSet(new URL(issuer + '/.well-known/jwks.json'));
export async function portalAdmin(authorization: string) {
  if (!authorization.startsWith('Bearer ')) return;
  const { payload } = await jwtVerify(authorization.slice(7), keys, {
    issuer,
    audience: '3nq2nom7s4o5lcnd2ldp3urmmi',
    algorithms: ['RS256'],
    requiredClaims: ['sub', 'exp'],
  });
  const groups = payload['cognito:groups'];
  if (
    payload.token_use === 'id' &&
    payload.sub &&
    Array.isArray(groups) &&
    groups.includes('portal-superadmins')
  ) {
    return stableReference(payload.sub);
  }
}

export class ReviewProblem extends Error {
  constructor(readonly status: 400 | 409) {
    super('Review request rejected');
  }
}
export interface AdminInbox {
  review(body: unknown, actor: string): Promise<ReviewChatFeedbackResponseContent>;
}

function investigation(ticket: Ticket): FeedbackInvestigation | undefined {
  const e = ticket.engineering;
  if (e?.status === 'needs evidence') return;
  if (!e || !e.caseKey || !/^[a-f0-9]{64}$/.test(e.caseKey)) return;
  if (
    e.action !== 'fix' &&
    !(
      e.action === 'investigate' &&
      e.replayOnly === true &&
      e.components.length === 1 &&
      e.components[0] === 'mr' &&
      ticket.scope === 'personal' &&
      !ticket.helpful
    )
  )
    return;
  const j = e.investigation;
  if (!j && e.action === 'fix' && e.status === 'unconfirmed')
    return {
      phase: 'paused',
      reason: 'legacy',
      canResume: true,
      cycle: 1,
      calls: 0,
      tokens: 0,
      tokenLimit: 240000,
      runs: 0,
      history: [],
    };
  if (
    !j ||
    !['paused', 'queued', 'running', 'exhausted', 'monitoring'].includes(j.phase) ||
    !/^[a-z_]{1,32}$/.test(j.reason) ||
    !Array.isArray(j.history) ||
    ![j.cycle, j.calls, j.tokens, j.tokenLimit, j.runs].every((n) => Number.isSafeInteger(n) && n >= 0)
  )
    return;
  return {
    phase: j.phase,
    reason: j.reason,
    cycle: j.cycle,
    calls: j.calls,
    tokens: j.tokens,
    tokenLimit: j.tokenLimit,
    runs: j.runs,
    canResume:
      e.status === 'paused' &&
      j.phase === 'paused' &&
      j.canResume === true &&
      j.cycle < 3 &&
      j.tokens < j.tokenLimit,
    history: j.history.filter((s) => typeof s === 'string' && /^[a-z_0-9 ]{1,100}$/.test(s)).slice(-24),
  };
}

export class TicketDesk implements AdminInbox {
  constructor(
    private readonly container: ContainerClient,
    private readonly store: InboxStore,
    private readonly keys: Receipts,
    private readonly queue?: ReviewQueue,
  ) {}
  private decode(kind: string, input: unknown) {
    if (typeof input !== 'string' || input.length > 4096) throw new ReviewProblem(400);
    try {
      return this.keys.open('admin:' + kind, input);
    } catch {
      throw new ReviewProblem(400);
    }
  }
  private async guard(path: string, row: Awaited<ReturnType<InboxStore['read']>>) {
    if (!row) {
      await signalIncident(new EvidenceIncident('missing'));
      throw new EvidenceIncident('missing');
    }
    if (legacyPraise(row.data)) throw new ReviewProblem(409);
    if (row.data.ticket?.status === 'open') await this.store.verify(path, row, this.keys);
  }
  async review(body: unknown, actor: string): Promise<ReviewChatFeedbackResponseContent> {
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      Object.keys(body).some(
        (key) => !['cursor', 'resolve', 'reason', 'resume', 'focus', 'expectation'].includes(key),
      )
    )
      throw new ReviewProblem(400);
    if ('resume' in body || 'focus' in body || 'expectation' in body) {
      const { resume, focus, expectation } = body as {
        resume?: unknown;
        focus?: unknown;
        expectation?: unknown;
      };
      if (
        Object.keys(body).length !== 3 ||
        !actor ||
        typeof focus !== 'string' ||
        typeof expectation !== 'string' ||
        ![
          'reproduction',
          'infrastructure',
          'validation',
          'routing',
          'state',
          'matching',
          'concurrency',
        ].includes(focus) ||
        !policy.checks.includes(expectation)
      )
        throw new ReviewProblem(400);
      const { path, etag } = this.decode('resolve', resume);
      const row = await this.store.read(path);
      await this.guard(path, row);
      const ticket = row?.data.ticket;
      if (
        !row ||
        row.etag !== etag ||
        !ticket ||
        ticket.status !== 'open' ||
        row.data.closure ||
        row.data.evidence?.fault ||
        row.data.guidance ||
        row.data.pending
      )
        throw new ReviewProblem(409);
      const j = investigation(ticket);
      if (!j?.canResume || !ticket.engineering.caseKey) throw new ReviewProblem(409);
      const guidance = {
        id: randomUUID(),
        actor: stableReference(actor),
        caseKey: ticket.engineering.caseKey,
        cycle: j.cycle,
        focus,
        expectation,
      };
      const queued = {
        ...ticket,
        review: 'Developer guidance queued',
        engineering: {
          ...ticket.engineering,
          status: 'queued',
          investigation: { ...j, phase: 'queued', canResume: false },
        },
      };
      if (!(await this.store.write(path, { ...row.data, ticket: queued, guidance }, etag)))
        throw new ReviewProblem(409);
      try {
        await this.queue?.send(eventFor(path, guidance.id), Date.now());
      } catch {
        /* the recovery timer redelivers the durable command */
      }
      return { tickets: [] };
    }
    const { cursor, resolve, reason } = body as { cursor?: unknown; resolve?: unknown; reason?: unknown };
    if (resolve !== undefined || reason !== undefined) {
      if (
        !actor ||
        Object.keys(body).length !== 2 ||
        typeof reason !== 'string' ||
        !['verified_manually', 'duplicate', 'expected_behavior', 'withdrawn', 'acknowledged'].includes(reason)
      )
        throw new ReviewProblem(400);
      const { path, etag } = this.decode('resolve', resolve);
      const row = await this.store.read(path);
      await this.guard(path, row);
      const request = stableReference(JSON.stringify([path, etag, actor, reason]));
      if (row?.data.closure?.request === request) return { tickets: [] };
      if (
        !row?.data.ticket ||
        row.etag !== etag ||
        row.data.ticket.status !== 'open' ||
        row.data.closure ||
        row.data.pending ||
        row.data.evidence?.fault
      )
        throw new ReviewProblem(409);
      const closure = {
        id: randomUUID(),
        reason,
        request,
        actor: stableReference(actor),
        at: new Date().toISOString(),
      };
      const t = row.data.ticket;
      // Only praise is guaranteed never to have an in-flight engineering job.
      const local = t.finding === 'useful' && t.engineering.action === 'praise' && !t.engineering.caseKey;
      if (reason === 'acknowledged' && !local) throw new ReviewProblem(400);
      const ticket = {
        ...t,
        status: local ? 'resolved' : 'open',
        review: local ? 'Acknowledged' : 'Closing · synchronizing linked work',
        engineering: { ...t.engineering, status: local ? 'administratively closed' : 'closing' },
      };
      const { guidance: _cancelled, ...rest } = row.data;
      if (
        !(await this.store.write(
          path,
          { ...rest, ticket, closure, ...(local && { cleanupReady: true }) },
          etag,
        ))
      ) {
        if ((await this.store.read(path))?.data.closure?.request !== request) throw new ReviewProblem(409);
      } else if (!local) {
        try {
          await this.queue?.send(eventFor(path, closure.id), Date.now());
        } catch {
          /* A durable intent is redelivered by the recovery timer. */
        }
      }
      return { tickets: [] };
    }
    const continuationToken = cursor === undefined ? undefined : this.decode('cursor', cursor).value;
    const pages = this.container
      .listBlobsFlat({ prefix: 'feedback/', includeMetadata: true })
      .byPage({ maxPageSize: 50, ...(continuationToken && { continuationToken }) });
    const tickets: FeedbackTicket[] = [];
    const { value } = await pages.next();
    if (!value) return { tickets };
    const open = value.segment.blobItems.filter(
      (entry: { metadata?: { status?: string } }) => entry.metadata?.status === 'open',
    );
    for (let i = 0; i < open.length; i += 6) {
      const batch = await Promise.all(
        open.slice(i, i + 6).map(async ({ name }: { name: string }) => {
          const record = await this.store.read(name);
          const ticket = record?.data.ticket;
          if (ticket?.status !== 'open' || !record || legacyPraise(record.data)) return;
          const {
            id,
            at,
            scenario,
            scope,
            finding,
            review,
            priority,
            reproduce,
            prompt,
            helpful,
            hasDetail,
          } = ticket;
          let blocked = false;
          try {
            await this.guard(name, record);
          } catch (error) {
            if (!(error instanceof EvidenceIncident)) throw error;
            blocked = true;
          }
          const closing = !blocked && !!record.data.closure;
          const progress = closing || blocked ? undefined : investigation(ticket);
          const e = ticket.engineering;
          const evidenceState = blocked ? 'blocked' : 'retained';
          return {
            closing,
            evidenceState,
            ...(e?.board && { board: e.board }),
            ...(e?.pr && { pullRequest: e.pr }),
            ...((e?.replayBuild || e?.baselineBuild) && { build: e.replayBuild || e.baselineBuild! }),
            ...(e?.monitoringUntil && { monitoringUntil: e.monitoringUntil }),
            ...(progress && { investigation: progress }),
            id,
            at,
            scenario,
            scope,
            finding,
            review: blocked ? 'Closure blocked · evidence integrity incident' : review,
            priority,
            reproduce,
            prompt,
            helpful,
            hasDetail,
            handle: this.keys.seal('admin:resolve', { path: name, etag: record.etag }),
          };
        }),
      );
      for (const item of batch) if (item) tickets.push(item);
    }
    console.info('Admin reviewed feedback', { count: tickets.length });
    return {
      tickets,
      ...(value.continuationToken && {
        cursor: this.keys.seal('admin:cursor', { value: value.continuationToken }),
      }),
    };
  }
}
