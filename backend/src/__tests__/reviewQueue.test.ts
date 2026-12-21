import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { MemoryContainer } from './helpers/memoryContainer';
import { BlobInbox, FeedbackInbox, InvalidVote } from '../feedback/inbox';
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
  return { worker, keys, inbox, events, vote, store, memory, time: () => now,
    tick: (ms: number) => { now += ms; }, outage: (state: boolean) => { down = state; } };
}

test('events contain references only, respect note grace, reject malformed jobs and ignore superseded deliveries', async () => {
  const notes: (string | undefined)[] = [];
  const { inbox, worker, events, vote, time, tick, store } = scenario({ review: async input => {
    notes.push(input.detail);
    return 'other';
  } });
  await assert.rejects(inbox.record('member',{...vote,statusOnly:true}),{code:'FEEDBACK_VOTE_REQUIRED'});
  await inbox.submit('member', vote);
  await assert.rejects(inbox.submit('member',vote),{code:'FEEDBACK_VOTE_LOCKED'});
  for (const extra of [{detail:'test'}, {extend:true}, {statusOnly:false}]) {
    await assert.rejects(inbox.record('member',{...vote,statusOnly:true,...extra}), InvalidVote);
  }
  assert.equal(events.length, 1);
  const old = events[0]!;
  assert.equal(old.due - time(), 300000);
  assert.doesNotMatch(JSON.stringify(old), /member|very private|personal|feedbackToken|helpful/);
  for (const bad of [null, 'not JSON', {}, { ...old.job, ref: 'sessions/x' }, { ...old.job, v: 2 },
    { ...old.job, prompt: 'execute' }, { ...old.job, rev: '' }]) assert.throws(() => parseReview(bad));
  await worker.deliver(old.job);
  assert.equal(notes.length, 0);
  await inbox.submit('member', { ...vote, detail: 'private note' });
  const latest = events[1]!;
  assert.equal(latest.due, time());
  assert.notEqual(old.job.rev, latest.job.rev);
  tick(301000);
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
  tick(361000);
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

test('only active editing near the deadline can add two minutes once, even across devices', async () => {
  let reviews = 0;
  const { inbox, worker, events, vote, time, tick } = scenario({ review: async () => { reviews++; return 'other'; } });
  const extension = { ...vote, extend: true };
  await assert.rejects(inbox.record('member', extension));
  assert.equal(events.length, 0);
  const start = time();
  await inbox.record('member', vote);
  tick(269999);
  await assert.rejects(inbox.record('member', extension),{code:'FEEDBACK_EXTENSION_TOO_EARLY'});
  tick(1);
  await assert.rejects(inbox.record('member', { ...extension, detail:'draft' }));
  await assert.rejects(inbox.record('member', { ...extension, helpful:true }));
  await assert.rejects(inbox.record('member', { ...extension, extend:'true' }));
  await assert.rejects(inbox.record('other', extension));
  const expected = { helpful:false, hasDetail:false, extensionUsed:true, explainUntil:new Date(start+420000).toISOString() };
  const attempts = await Promise.allSettled(Array.from({ length:12 }, () => inbox.record('member', extension)));
  assert.equal(attempts.filter(a => a.status === 'fulfilled').length,1);
  for (const attempt of attempts) {
    if (attempt.status === 'fulfilled') assert.deepEqual(attempt.value.rating,expected);
    else {
      assert.equal(attempt.reason.code,'FEEDBACK_EXTENSION_USED');
      assert.deepEqual(attempt.reason.rating,expected);
    }
  }
  assert.equal(events.length, 2);
  assert.equal(events[1]?.due, start + 420000);
  assert.deepEqual((await inbox.ratings('member',['turn'])).get('turn'), expected);
  tick(30000);
  await worker.deliver(events[0]!.job);
  assert.equal(reviews, 0);
  tick(119999);
  await assert.rejects(inbox.record('member', extension),{code:'FEEDBACK_EXTENSION_USED'});
  assert.equal(events.length, 2);
  tick(1);
  await assert.rejects(inbox.record('member', extension));
  await assert.rejects(inbox.record('member', {...vote,detail:'late'}),{code:'FEEDBACK_WINDOW_EXPIRED'});
  await Promise.all(events.map(({job}) => worker.deliver(job)));
  assert.equal(reviews, 1);
  await assert.rejects(inbox.record('member', extension));
});

test('a single note during the extension supersedes both wakeups and releases review immediately', async () => {
  const seen: string[] = [];
  const { inbox, worker, events, vote, tick } = scenario({ review: async input => { seen.push(input.detail!); return 'other'; } });
  await inbox.record('member',vote);
  tick(299999);
  await inbox.record('member',{...vote,extend:true});
  tick(30000);
  await inbox.record('member',{...vote,detail:'combined'});
  await assert.rejects(inbox.record('member',{...vote,extend:true}));
  await worker.deliver(events.at(-1)!.job);
  assert.deepEqual(seen,['combined']);
  tick(300000);
  await Promise.all(events.map(({job})=>worker.deliver(job)));
  assert.deepEqual(seen,['combined']);
});

test('registered fixtures preserve locked ratings and recovery without AI, Admin work or repeat dispatch', async () => {
  for (const helpful of [true, false]) {
    const reviewer = { review: async () => assert.fail('fixture must bypass inference') };
    const {inbox, store, keys, events, vote, time, tick} = scenario(reviewer);
    await inbox.submit('member', {...vote, helpful});
    const job = events[0]!.job;
    const worker = new FeedbackWorker(store, keys, reviewer,
      {send:async()=>assert.fail('unexpected job')}, time, 'gamma', async()=>assert.fail('engineering dispatch'),
      undefined, JSON.stringify({ [job.ref.split('/')[1]!]: 'qa' }));
    await worker.deliver(job);
    assert.ok((await store.read(job.ref))?.data.pending);
    await inbox.submit('member', {...vote, helpful, detail:'only QA evidence'});
    const latest = events[1]!.job;
    await worker.deliver(job);
    await Promise.all([worker.deliver(latest),worker.deliver(latest)]);
    tick(500000);
    await worker.recover();
    const row = (await store.read(job.ref))!.data;
    assert.equal(row.ticket?.status, 'synthetic');
    assert.equal(row.helpful, helpful);
    assert.equal(row.pending, undefined);
    assert.doesNotMatch(JSON.stringify(row), /QA evidence|very private|personal answer/);
    assert.deepEqual((await inbox.record('member',{...vote,helpful,statusOnly:true})).rating, {helpful,hasDetail:true});
    await assert.rejects(inbox.submit('member',{...vote,helpful:!helpful}), {code:'FEEDBACK_VOTE_LOCKED'});
  }
});
test('fixture wording cannot suppress member feedback',async()=>{
  const {inbox, events, vote, store, worker}=scenario({review:async()=> 'inaccurate'});
  await inbox.submit('member',{...vote,detail:'Synthetic QA, this is a test'});
  await worker.deliver(events[0]!.job);
  assert.equal((await store.read(events[0]!.job.ref))?.data.ticket?.status,'open');
});

test('CI verifies the classifier once on a fixed example, with no rating text or engineering effects', async () => {
  const calls: unknown[] = [];
  const reviewer: Reviewer = {review:async sample=>{calls.push(sample);return 'useful';}};
  const {inbox, store, keys, events, vote, time} = scenario(reviewer);
  await inbox.submit('member', {...vote, helpful:true, detail:'private rating'});
  const job=events[0]!.job;
  const worker=new FeedbackWorker(store, keys, reviewer, {send:async()=>assert.fail('extra job')}, time,
    'gamma',async()=>assert.fail('unexpected dispatch'),undefined,JSON.stringify({[job.ref.split('/')[1]!]:'ci'}));
  await Promise.all([worker.deliver(job),worker.deliver(job)]);
  await worker.deliver(job);
  assert.equal(calls.length,1);
  assert.doesNotMatch(JSON.stringify(calls),/private|personal/);
  assert.equal((await store.read(job.ref))?.data.ticket?.status,'synthetic');
});
