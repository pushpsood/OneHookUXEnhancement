import { legacyPraise } from './integrity.cjs';
import type { DiagnosisAgent } from './diagnosis';
import { stableReference } from '../plaintextChatSessionStore';
import { recordError, span } from '../telemetry';
import { EvidenceIncident, type InboxStore } from './inbox';
import type { Receipts } from './receipt';
import { eventFor, parseReview, type ReviewQueue } from './queue';
import { report, type Evidence, type Reviewer } from './reviewer';

export class FeedbackWorker {
  constructor(
    private readonly store: InboxStore,
    private readonly receipts: Receipts,
    private readonly reviewer: Reviewer,
    private readonly queue: ReviewQueue,
    private readonly now: () => number = Date.now,
    private readonly revision = 'local',
    private readonly dispatch?: (ref: string, kind?: 'intake' | 'evidenceIncident') => Promise<void>,
    private readonly diagnosis?: DiagnosisAgent,
    private readonly fixtures?: string,
  ) {}

  private fixture(path: string) {
    // parseReview validated the path. Only the authenticated partition matters.
    // Neither a caller flag nor a note can opt a member out of review.
    if (!this.fixtures) return;
    try {
      const kind = JSON.parse(this.fixtures)?.[path.split('/')[1]!];
      if (kind === 'ci' || kind === 'qa') return kind;
    } catch {
      console.warn('Invalid feedback fixture registry');
    }
  }

  async deliver(raw: unknown, dequeueCount = 1) {
    const job = parseReview(raw);
    const path = job.ref;
    const current = await this.store.read(path);
    if (current && legacyPraise(current.data)) return;
    if (current?.data.incident) {
      if (!current.data.incident.notified && (current.data.incident.retryAt ?? 0) <= this.now())
        await this.dispatch?.(path, 'evidenceIncident');
      return;
    }
    if (current?.data.ticket?.status === 'open' && (current.data.guidance || current.data.closure))
      await this.store.verify(path, current, this.receipts);
    if (current?.data.closure) {
      if (current.data.ticket?.status === 'open' && eventFor(path, current.data.closure.id).rev === job.rev)
        await this.dispatch?.(path);
      return;
    }
    const command = current?.data.guidance;
    if (
      command &&
      current.data.ticket?.status === 'open' &&
      current.data.ticket.engineering.status === 'queued' &&
      eventFor(path, command.id).rev === job.rev &&
      this.dispatch
    ) {
      await span('feedback.dispatch', () => this.dispatch!(path));
      return;
    }
    const pending = current?.data.pending;
    const now = this.now();
    if (!current || !pending) return;
    if (current.data.evidence?.rev && current.data.evidence.rev !== job.rev) return;
    const sealed = await this.store.verify(path, current, this.receipts);
    if (pending.due > now) {
      // A delayed message can arrive early due to clock skew. Do not
      // accelerate note grace, a live lease or a scheduled model retry.
      if (pending.due - now <= 2000) await this.queue.send(job, pending.due);
      return;
    }
    const event: Evidence = this.receipts.open(path, sealed);
    // A pre-upgrade thumbs-up may still be in the queue. Authenticate it
    // before releasing the exchange. Keep its original note and locked vote.
    if (event.helpful) {
      const saved = await this.store.write(
        path,
        {
          version: 1,
          helpful: true,
          positive: {
            at: pending.at,
            ...(event.detail && { note: this.receipts.seal('positive:' + path, { detail: event.detail }) }),
          },
          evidence: current.data.evidence!,
          cleanupReady: true,
        },
        current.etag,
      );
      if (!saved && (await this.store.read(path))?.etag === current.etag)
        throw Error('Rating commit unavailable');
      return;
    }
    const fixture = this.fixture(path);
    if (fixture) {
      // Keep the immutable rating and restore state. Discard the sealed exchange
      // in the same conditional write, without inference or engineering events.
      const ticket = report(path.split('/').at(-1)!.slice(0, -5), pending.at, event, 'other', false);
      ticket.status = 'synthetic';
      ticket.review = 'Gamma test';
      ticket.engineering.action = 'synthetic';
      ticket.prompt = ticket.reproduce = '';
      const delivery = { attempts: pending.attempts + 1, dequeueCount, revision: this.revision };
      const saved = await this.store.write(
        path,
        {
          version: 1,
          helpful: event.helpful,
          ticket,
          delivery,
          ...(current.data.evidence && { evidence: current.data.evidence, cleanupReady: true }),
        },
        current.etag,
      );
      if (!saved && (await this.store.read(path))?.etag === current.etag)
        throw Error('Fixture commit unavailable');
      if (!saved) return;
      console.info('Gamma test rating isolated', { fixture, revision: this.revision });
      if (fixture === 'ci' && event.detail) {
        // The release gate checks that this Function can actually classify.
        // Only the winning commit runs it. Never send the submitted exchange
        // or use the check's result to change a rating or start an investigation.
        try {
          await span('feedback.ci', async () => {
            // Only the registered release identity can enter this branch.
            // No transcript, counts or member fields are returned or logged.
            if (event.detail === 'Synthetic execution continuity check.' &&
              (event.execution?.version !== 1 || event.execution.revision !== this.revision ||
               event.execution.history.available < 4 || (event.prior?.length ?? 0) < 4 ||
               event.prior?.[0]?.question !== 'Weekly check-in' || event.execution.action !== 'datePlan' ||
               !event.answer?.includes('Pune') || event.execution.restricted))
              throw Error('Release evidence mismatch');
            return this.reviewer.review({
              scenario: 'checkIn',
              connected: false,
              helpful: true,
              prompt: 'Weekly check-in',
              answer: 'What moment together did you appreciate this week?',
              detail: 'The question helped us start a conversation.',
            });
          });
        } catch (error) {
          // The vote is already durable. A failed probe must fail the trace
          // gate without causing retries of the original vote.
          recordError(error);
        }
      }
      return;
    }
    const leased = {
      ...pending,
      due: now + (this.diagnosis ? 60000 : 30000),
      attempts: pending.attempts + 1,
    };
    if (!(await this.store.write(path, { ...current.data, pending: leased }, current.etag))) {
      // Unchanged state after a failed claim means storage is temporarily
      // locked. Let the host retry. A competing claim or deletion is settled.
      if ((await this.store.read(path))?.etag === current.etag) throw Error('Review claim unavailable');
      return;
    }
    const claim = await this.store.read(path);
    if (!claim || claim.data.pending?.sealed !== leased.sealed || claim.data.pending.due !== leased.due)
      return;

    let finding,
      assessment,
      fallback = false;
    try {
      const outcome = await span('feedback.review', async () => {
        const assessment = await this.reviewer.assess?.(event);
        return { assessment, finding: assessment?.finding ?? (await this.reviewer.review(event)) };
      });
      ({ assessment, finding } = outcome);
    } catch (error) {
      recordError(error, undefined, 'degraded');
      if (leased.attempts < 4) {
        const due = now + 15000 * 2 ** leased.attempts;
        if (await this.store.write(path, { ...claim.data, pending: { ...leased, due } }, claim.etag)) {
          await this.queue.send(job, due);
          console.warn('Feedback review deferred', { attempts: leased.attempts });
        }
        return;
      }
      fallback = true;
      finding = 'other' as const;
    }
    const ticket = report(
      path.split('/').at(-1)!.slice(0, -5),
      leased.at,
      event,
      finding,
      fallback,
      assessment,
    );
    // Diagnosis and permission to change a repository are independent decisions.
    if (this.diagnosis && assessment && !event.helpful) {
      const verdict = assessment;
      try {
        const plan = await span('feedback.diagnose', () =>
          this.diagnosis!.inspect(event, verdict, ticket.prompt),
        );
        if (plan) ticket.engineering.diagnosis = plan;
        if (ticket.engineering.action === 'fix' && (!plan || plan.cause === 'unknown'))
          ticket.engineering.action = 'investigate';
      } catch (error) {
        recordError(error, undefined, 'degraded');
        if (ticket.engineering.action === 'fix') ticket.engineering.action = 'investigate';
      }
      if (ticket.engineering.action === 'investigate') ticket.review = 'needs human review';
    }
    // Exact duplicate evidence shares a private digest. Never deduplicate on a broad topic alone.
    const signature = stableReference(
      JSON.stringify([
        event.connected,
        event.scenario,
        event.prior,
        event.execution,
        event.prompt?.trim().toLowerCase(),
        event.detail?.trim().toLowerCase(),
        event.answer?.trim().toLowerCase(),
        !event.detail && !event.prompt ? ticket.id : undefined,
      ]),
    );
    // Move the authenticated envelope from pending to retained with the same
    // ETag as ticket publication. No second write, replica or repair window.
    const { pending: _discard, ...rest } = claim.data;
    if (rest.evidence?.format === 'inline') rest.evidence = { ...rest.evidence, ciphertext: sealed };
    const delivery = { attempts: leased.attempts, dequeueCount, revision: this.revision };
    if (
      await this.store.write(
        path,
        { ...rest, ticket: { ...ticket, engineering: { ...ticket.engineering, signature } }, delivery },
        claim.etag,
      )
    ) {
      if (this.dispatch && ticket.engineering.action !== 'praise') {
        try {
          await span('feedback.dispatch', () => this.dispatch!(path));
        } catch (error) {
          recordError(error, undefined, 'degraded');
        }
      }
      console.info('Feedback ticket published', { ...delivery, delayMs: this.now() - leased.at });
    }
  }

  // A singleton timer repairs missed publishes and expired leases. Never run
  // inference in this sweep. Normal reviews bypass the listing entirely.
  async recover() {
    const cutoff = this.now() - 60000;
    let count = 0,
      rejected = 0;
    const batch: Promise<void>[] = [];
    for await (const { path, auditOnly } of this.store.due(cutoff)) {
      batch.push(
        (async () => {
          const row = await this.store.read(path);
          if (!row) return;
          const current = row.data;
          if (legacyPraise(current)) return;
          if (current.incident) {
            if (!current.incident.notified && (current.incident.retryAt ?? 0) <= this.now())
              await this.dispatch?.(path, 'evidenceIncident');
            return;
          }
          if (current.cleanupReady) {
            await this.store.cleanup(path, row);
            return;
          }
          if (current.pending || current.ticket?.status === 'open')
            await this.store.verify(path, row, this.receipts);
          if (auditOnly) return;
          if (current.closure && current.ticket?.status === 'open') {
            await this.dispatch?.(path);
            return;
          }
          const engineering = current.ticket?.engineering;
          if (
            !current.guidance &&
            (engineering?.pr ||
              [
                'handoff',
                'needs evidence',
                'investigate',
                'unconfirmed',
                'paused',
                'gamma replay failed',
                'closed',
                'blocked',
                'manual revision needed',
                'monitoring',
              ].includes(engineering?.status ?? ''))
          )
            return;
          const pending = current?.pending;
          if (
            !pending &&
            current?.ticket?.status === 'open' &&
            this.dispatch &&
            current.ticket.engineering?.action !== 'praise' &&
            current.ticket.finding !== 'useful'
          ) {
            await this.dispatch(path);
            return;
          }
          if (!pending || pending.due > cutoff) return;
          const job = eventFor(path, pending.sealed);
          await this.queue.send({ ...job, rev: current.evidence?.rev ?? job.rev }, pending.due);
          count++;
        })().catch((error) => {
          if (error instanceof EvidenceIncident) return;
          recordError(error);
          rejected++;
        }),
      );
      if (batch.length >= 8) await Promise.all(batch.splice(0));
    }
    await Promise.all(batch);
    console.info('Review recovery', { count, rejected });
    if (rejected) throw Error('Review reconciliation incomplete');
  }
}
