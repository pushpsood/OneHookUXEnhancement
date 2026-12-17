import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { MemoryContainer } from './helpers/memoryContainer';
import { BlobInbox, FeedbackInbox } from '../feedback/inbox';
import { Receipts } from '../feedback/receipt';
import { FeedbackWorker } from '../feedback/worker';
import { parseReview, type ReviewEvent, type ReviewQueue } from '../feedback/queue';
import type { Reviewer } from '../feedback/reviewer';

function scenario(reviewer: Reviewer) {
  let now = Date.now(), down = false;
  const memory = new MemoryContainer(), keys = new Receipts(randomBytes(32));
  const store = new BlobInbox(memory.asContainer());
  const events: { job: ReviewEvent; due: number }[] = [];
  const queue: ReviewQueue = { async send(job, due) {
    if (down) throw Error('unavailable');
    events.push({ job, due });
  } };
  const inbox = new FeedbackInbox(store, keys, queue, () => now);
  const worker = new FeedbackWorker(store, keys, reviewer, queue, () => now);
  const feedbackToken = inbox.issue('member', { requestId: 'turn', question: 'very private', reply: 'personal',
    connected: false, privateContext: false });
  const vote = { feedbackToken, helpful: false };
  return { worker, inbox, events, vote, store, memory, time: () => now,
    tick: (ms: number) => { now += ms; }, outage: (state: boolean) => { down = state; } };
}

test('events contain references only, respect note grace, reject malformed jobs and ignore superseded deliveries', async () => {
  const notes: (string | undefined)[] = [];
  const { inbox, worker, events, vote, time, tick, store } = scenario({ review: async input => {
    notes.push(input.detail);
    return 'other';
  } });
  await inbox.submit('member', vote);
  await inbox.submit('member', vote);
  assert.equal(events.length, 1);
  const old = events[0]!;
  assert.equal(old.due - time(), 15000);
  assert.doesNotMatch(JSON.stringify(old), /member|very private|personal|feedbackToken|helpful/);
  for (const bad of [null, 'not JSON', {}, { ...old.job, ref: 'sessions/x' }, { ...old.job, v: 2 },
    { ...old.job, prompt: 'execute' }, { ...old.job, rev: '' }]) assert.throws(() => parseReview(bad));
  await worker.deliver(old.job);
  assert.equal(notes.length, 0);
  await inbox.submit('member', { ...vote, detail: 'private note' });
  const latest = events[1]!;
  assert.equal(latest.due, time());
  assert.notEqual(old.job.rev, latest.job.rev);
  tick(16000);
  await worker.deliver(old.job);
  assert.equal(notes.length, 0);
  await Promise.all([worker.deliver(latest.job), worker.deliver(JSON.stringify(latest.job))]);
  await worker.deliver(old.job);
  assert.deepEqual(notes, ['private note']);
  assert.equal((await store.read(old.job.ref))?.data.ticket?.finding, 'other');
});

test('lost publication, a worker crash and a transient inference error recover without losing or duplicating a ticket', async () => {
  let calls = 0;
  const { inbox, worker, events, vote, time, tick, store, outage } = scenario({ review: async () => {
    if (++calls === 1) throw Error('model busy');
    return 'slow';
  } });
  outage(true);
  assert.equal(await inbox.submit('member', vote), false);
  assert.equal(events.length, 0);
  outage(false);
  tick(120000);
  await worker.recover();
  const job = events.shift()!.job;
  const { data, etag } = (await store.read(job.ref))!;
  await store.write(job.ref, { ...data, pending: { ...data.pending!, due: time() + 30000, attempts: 1 } }, etag);
  await worker.deliver(job);
  assert.equal(calls, 0);
  tick(120000);
  await worker.recover();
  await worker.deliver(events.shift()!.job);
  const retry = events.shift()!;
  assert.equal(retry.due - time(), 60000);
  tick(60000);
  await worker.deliver(retry.job, 2);
  await worker.deliver(retry.job, 3);
  assert.equal(calls, 2);
  const result = (await store.read(job.ref))!.data;
  assert.equal(result.ticket?.finding, 'slow');
  assert.equal(result.pending, undefined);
  assert.equal(result.delivery?.dequeueCount, 2);
  await worker.recover();
  assert.equal(events.length, 0);
});
