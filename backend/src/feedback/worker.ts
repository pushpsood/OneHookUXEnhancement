import type { DiagnosisAgent } from './diagnosis';
import { stableReference } from '../plaintextChatSessionStore';
import { recordError, span } from '../telemetry';
import type { InboxStore } from './inbox';
import type { Receipts } from './receipt';
import { eventFor, parseReview, type ReviewQueue } from './queue';
import { report, type Evidence, type Reviewer } from './reviewer';

export class FeedbackWorker {
  constructor(private readonly store: InboxStore, private readonly receipts: Receipts,
    private readonly reviewer: Reviewer, private readonly queue: ReviewQueue,
    private readonly now: () => number = Date.now, private readonly revision = 'local',
    private readonly dispatch?: (ref:string) => Promise<void>,
    private readonly diagnosis?: DiagnosisAgent) {}

  async deliver(raw: unknown, dequeueCount = 1) {
    const job = parseReview(raw);
    const path = job.ref;
    const current = await this.store.read(path);
    const command=current?.data.guidance;
    if(command && current.data.ticket?.status==='open' && current.data.ticket.engineering.status==='queued' &&
       eventFor(path,command.id).rev===job.rev && this.dispatch) {
      await span('feedback.dispatch',()=>this.dispatch!(path));
      return;
    }
    const pending = current?.data.pending;
    const now = this.now();
    if (!current || !pending || eventFor(path, pending.sealed).rev !== job.rev) return;
    if (pending.due > now) {
      // A delayed message can arrive early due to clock skew. Do not
      // accelerate note grace, a live lease or a scheduled model retry.
      if (pending.due - now <= 2000) await this.queue.send(job, pending.due);
      return;
    }
    let event: Evidence;
    try { event = this.receipts.open(path, pending.sealed); }
    catch {
      // Do not turn an encryption/configuration fault into data loss. Keep
      // the evidence for repair and let the host surface the failed delivery.
      throw Error('Feedback evidence unavailable');
    }
    const leased = { ...pending, due: now + (this.diagnosis ? 60000 : 30000), attempts: pending.attempts + 1 };
    if (!await this.store.write(path, { ...current.data, pending: leased }, current.etag)) {
      // Unchanged state after a failed claim means storage is temporarily
      // locked. Let the host retry. A competing claim or deletion is settled.
      if ((await this.store.read(path))?.etag === current.etag) throw Error('Review claim unavailable');
      return;
    }
    const claim = await this.store.read(path);
    if (!claim || claim.data.pending?.sealed !== leased.sealed || claim.data.pending.due !== leased.due) return;

    let finding, assessment, fallback = false;
    try {
      const outcome = await span('feedback.review', async () => {
        const assessment = await this.reviewer.assess?.(event);
        return { assessment, finding: assessment?.finding ?? await this.reviewer.review(event) };
      });
      ({ assessment, finding } = outcome);
    }
    catch (error) {
      recordError(error, undefined, 'degraded');
      if (leased.attempts < 4 && now - leased.at < 3600000) {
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
    const ticket = report(path.split('/').at(-1)!.slice(0, -5), leased.at, event, finding, fallback, assessment);
    // Diagnosis and permission to change a repository are independent decisions.
    if (this.diagnosis && assessment && !event.helpful) {
      const verdict = assessment;
      try {
        const plan = await span('feedback.diagnose', () => this.diagnosis!.inspect(event, verdict, ticket.prompt));
        if (plan) ticket.engineering.diagnosis = plan;
        if (ticket.engineering.action === 'fix' && (!plan || plan.cause === 'unknown')) ticket.engineering.action = 'investigate';
      } catch (error) {
        recordError(error, undefined, 'degraded');
        if (ticket.engineering.action === 'fix') ticket.engineering.action = 'investigate';
      }
      if (ticket.engineering.action === 'investigate') ticket.review = 'needs human review';
    }
    // Exact duplicate evidence shares a private digest. Never deduplicate on a broad topic alone.
    const signature = stableReference(JSON.stringify([event.connected,event.scenario,
      event.prior, event.prompt?.trim().toLowerCase(),event.detail?.trim().toLowerCase(), event.answer?.trim().toLowerCase(),
      !event.detail && !event.prompt ? ticket.id : undefined]));
    const { pending: _discard, ...rest } = claim.data;
    const delivery = { attempts: leased.attempts, dequeueCount, revision: this.revision };
    if (await this.store.write(path, { ...rest, ticket: {...ticket,engineering:{...ticket.engineering,signature}}, delivery }, claim.etag)) {
      if (this.dispatch && ticket.engineering.action !== 'praise') {
        try { await span('feedback.dispatch', () => this.dispatch!(path)); } catch (error) { recordError(error, undefined, 'degraded'); }
      }
      console.info('Feedback ticket published', { ...delivery, delayMs: this.now() - leased.at });
    }
  }

  // A singleton timer repairs missed publishes and expired leases. Never run
  // inference in this sweep. Normal reviews bypass the listing entirely.
  async recover() {
    const cutoff = this.now() - 60000;
    let count = 0, rejected = 0;
    const batch: Promise<void>[] = [];
    for await (const path of this.store.due(cutoff)) {
      batch.push((async () => {
        const current = (await this.store.read(path))?.data;
        const pending = current?.pending;
        if (!pending && current?.ticket?.status === 'open' && this.dispatch &&
            current.ticket.engineering?.action !== 'praise' && current.ticket.finding !== 'useful') {
          await this.dispatch(path);
          return;
        }
        if (!pending || pending.due > cutoff) return;
        await this.queue.send(eventFor(path, pending.sealed), pending.due);
        count++;
      })().catch(error => { recordError(error); rejected++; }));
      if (batch.length >= 8) await Promise.all(batch.splice(0));
    }
    await Promise.all(batch);
    console.info('Review recovery', { count, rejected });
    if (rejected) throw Error('Review reconciliation incomplete');
  }
}
