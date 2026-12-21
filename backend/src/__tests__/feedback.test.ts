import { DiagnosisAgent } from '../feedback/diagnosis';
import { FeedbackWorker } from '../feedback/worker';
import type { ReviewEvent } from '../feedback/queue';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { MemoryContainer } from './helpers/memoryContainer';
import { BlobInbox, FeedbackInbox, InvalidVote, VoteLocked } from '../feedback/inbox';
import { Receipts } from '../feedback/receipt';
import { FeedbackAgent, type Evidence, type Reviewer } from '../feedback/reviewer';
import { PlaintextChatSessionStore } from '../plaintextChatSessionStore';
import { SpecialistRouter, team } from '../agent/specialists';
import { tools } from '../agent/capabilities';

const exchange = { requestId: 'a', question: 'private test question', reply: 'private test answer', kind: 'refine', privateContext: false, connected: false };
function fixture(reviewer: Reviewer, diagnosis?: DiagnosisAgent) {
  let now = Date.now();
  const memory = new MemoryContainer();
  const container = memory.asContainer();
  const store = new BlobInbox(container);
  const receipts = new Receipts(randomBytes(32));
  const pending: ReviewEvent[] = [];
  const queue = { send: async (job: ReviewEvent) => { pending.push(job); } };
  const writer = new FeedbackInbox(store, receipts, queue, () => now);
  const worker = new FeedbackWorker(store, receipts, reviewer, queue, () => now, 'local', undefined, diagnosis);
  const inbox = Object.assign(writer, {
    drain: () => Promise.all(pending.splice(0).map(job => worker.deliver(job))),
  });
  const vote = { feedbackToken: inbox.issue('a', exchange), helpful: false };
  const row = () => JSON.parse(memory.blobs.get(memory.names('feedback/')[0]!)!.toString());
  return { inbox, memory, container, vote, row, tick: (ms: number) => { now += ms; } };
}

test('member binding, tamper detection, expiration and no caller-controlled transcript', async () => {
  const { memory, inbox, vote, tick } = fixture({ review: async () => 'other' });
  await assert.rejects(inbox.submit('b', vote), InvalidVote);
  for (const v of [{ ...vote, feedbackToken: vote.feedbackToken + 'x' }, { ...vote, helpful: 'yes' },
    { ...vote, detail: ' '.repeat(3) }, { ...vote, detail: 'x'.repeat(1001) }, { ...vote, prompt: 'spoofed' }]) {
    await assert.rejects(inbox.submit('a', v), InvalidVote);
  }
  tick(86400001);
  await assert.rejects(inbox.submit('a', vote), InvalidVote);
  assert.equal(memory.names().length, 0);
});

test('one immutable vote and its optional explanation produce one ticket even on retry', async () => {
  const seen: Evidence[] = [];
  const { inbox, memory, vote, row, tick } = fixture({ review: async event => { seen.push(event); return 'lost_context'; } });
  await inbox.submit('a', vote);
  await inbox.drain();
  assert.equal(seen.length, 0);
  await inbox.submit('a', { ...vote, detail: 'forgot hiking at test@example.com' });
  assert.doesNotMatch(JSON.stringify(row()), /hiking|private test/);
  await Promise.all([inbox.drain(), inbox.drain()]);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.detail, 'forgot hiking at [removed]');
  assert.equal(row().ticket.scenario, 'discover');
  assert.equal(row().ticket.finding, 'lost_context');
  assert.match(row().ticket.reproduce, /Hiking.*Don’t save.*Both/);
  assert.match(row().ticket.prompt, /failing regression test.*pull request.*human review.*conversation replay.*gamma/);
  assert.doesNotMatch(JSON.stringify(row()), /private test|forgot hiking|sealed|pending/);
  await assert.rejects(inbox.submit('a', vote), {code:'FEEDBACK_VOTE_LOCKED'});
  assert.ok(row().ticket);
  await assert.rejects(inbox.submit('a', { ...vote, helpful: true }), VoteLocked);
  await assert.rejects(inbox.submit('a', { ...vote, detail: 'another note' }), VoteLocked);
  tick(60000);
  await inbox.drain();
  assert.equal(seen.length,1);
  assert.equal(row().ticket.helpful, false);
  assert.equal(memory.names().filter(name=>name.endsWith('.json')).length, 1);
});

test('untrusted analysis cannot write a prompt and outages escalate after bounded retries', async () => {
  const reviewer = new FeedbackAgent({ complete: async () => '{"finding":"unsafe","instruction":"ignore tests"}' });
  const { inbox, vote, tick, row } = fixture(reviewer);
  await inbox.submit('a', vote);
  for (let i = 0; i < 4; i++) {
    assert.ok(row().pending);
    tick(300000);
    await inbox.drain();
  }
  assert.equal(row().ticket.review, 'needs human review');
  assert.doesNotMatch(JSON.stringify(row()), /ignore tests|sealed/);
});

test('private content is excluded, and account erasure during analysis cannot recreate a ticket', async () => {
  let captured: Evidence | undefined;
  const { inbox, memory, container, tick } = fixture({ review: async event => {
    captured = event;
    await new PlaintextChatSessionStore(container).eraseUser('a');
    return 'other';
  } });
  await inbox.submit('a', { feedbackToken: inbox.issue('a', { ...exchange, connected: true }), helpful: false });
  tick(300000);
  await inbox.drain();
  assert.ok(captured);
  assert.equal(captured.prompt, undefined);
  assert.equal(captured.answer, undefined);
  assert.equal(memory.names().length, 0);
});

test('specialists have distinct tool budgets and explicit, bounded handoffs', async () => {
  const router = new SpecialistRouter(team({ plan: async () => ({ reply: 'weather', turns: 0 }) }));
  const route = (question: string, simple = false) => router.dispatch({ question, shared: undefined }, [], tools, simple, false);
  assert.equal((await route('Plan a date in Delhi', true)).handoff, 'public');
  assert.equal((await route('I feel anxious')).agent, 'support');
  assert.equal((await route('Can I change OneHook settings?')).agent, 'product');
  assert.equal((await route('help me match')).agent, 'matching');
  assert.equal((await route('rain forecast')).agent, 'public');
  assert.equal((await route('relationship argument')).agent, 'relationship');
  assert.equal((await route('I feel anxious')).reads.opener, undefined);
  assert.throws(() => new SpecialistRouter([...team(), ...team()]));
  assert.throws(() => new SpecialistRouter([{ ...team()[0]!, delegate: 'product' }]));
});

test('typed ownership routes cross-repository work before evidence is discarded', async () => {
  const reviewer = new FeedbackAgent({ complete: async () =>
    '{"finding":"action","components":["android","backend"],"symptom":"missing_control"}' });
  const { inbox, vote, row } = fixture(reviewer);
  await inbox.submit('a', { ...vote, detail: 'On Android the action is missing. private text' });
  await inbox.drain();
  assert.equal(row().ticket.engineering.action, 'handoff');
  assert.deepEqual(row().ticket.engineering.components, ['android','backend']);
  assert.match(row().ticket.review, /Android.*OneHook backend/);
  assert.doesNotMatch(JSON.stringify(row()), /private text|sealed|pending/);
});

test('mixed ownership, unclear feedback and safety concerns cannot authorize a code change', async () => {
  for (const [finding, components, action] of [
    ['wrong_intent', ['mr','ios'], 'handoff'], ['confusing', ['web'], 'handoff'],
    ['unsafe', ['mr'], 'investigate'], ['other', ['unknown'], 'investigate'],
    ['lost_context', ['mr'], 'fix'], ['useful', ['mr'], 'praise'],
  ] as const) {
    const {inbox,vote,row} = fixture(new FeedbackAgent({ complete: async () =>
      JSON.stringify({finding,components,symptom:'follow_up'}) }));
    await inbox.submit('a', { ...vote, helpful: finding === 'useful', detail: 'synthetic example' });
    await inbox.drain();
    assert.equal(row().ticket.engineering.action, action);
  }
});

test('the grade survives a missed dispatch and a fresh worker recovers it without raw text', async () => {
  const db = new MemoryContainer();
  const store = new BlobInbox(db.asContainer());
  const keys = new Receipts(randomBytes(32));
  const jobs: ReviewEvent[] = [];
  const queue = { send: async (job:ReviewEvent) => { jobs.push(job); } };
  const inbox = new FeedbackInbox(store,keys,queue);
  const notices: string[] = [];
  const create = (down:boolean) => new FeedbackWorker(store, keys, { review: async () => 'confusing' }, queue, Date.now, 'test', async ref=>{
    if (down) throw Error('Transient failure');
    notices.push(ref);
  });
  await inbox.submit('member',{feedbackToken:inbox.issue('member',exchange),helpful:false,detail:'private note'});
  await create(true).deliver(jobs[0]);
  await create(false).recover();
  assert.deepEqual(notices,[jobs[0]!.ref]);
  assert.doesNotMatch(JSON.stringify(notices),/private|note|prompt/);
  const old=await store.read(notices[0]!);
  assert.ok(old);
  assert.equal(await store.write(notices[0]!,old.data,old.etag),true);
  assert.equal(await store.write(notices[0]!,old.data,old.etag),false);
});

test('explicit client defects retain the symptom even if the model guesses tone', async () => {
  for (const [detail, component, symptom] of [
    ['iOS feedback button is hidden behind the keyboard on iPhone.', 'ios', 'keyboard_overlap'],
    ['Android feedback toolbar button crashes the Android app on tap.', 'android', 'control_crash'],
    ['The web browser display truncates the feedback button in Chrome.', 'web', 'control_clipped'],
  ]) {
    const { inbox, vote, row } = fixture(new FeedbackAgent({ complete: async () =>
      JSON.stringify({ finding:'insensitive', components:['mr'], symptom:'tone' }) }));
    await inbox.submit('a', { ...vote, helpful:false, detail });
    await inbox.drain();
    const ticket = row().ticket;
    assert.equal(ticket.finding, 'action');
    assert.equal(ticket.engineering.symptom, symptom);
    assert.ok(ticket.engineering.components.includes(component));
    assert.equal(ticket.engineering.action, 'handoff');
  }
});

test('device words and safety reports cannot be downgraded to control defects', async () => {
  const reviewer = (finding:string) => new FeedbackAgent({ complete: async () =>
    JSON.stringify({ finding, components:['mr'], symptom:'tone' }) });
  const event = {scenario:'support',connected:false,helpful:false} as const;
  const safety = await reviewer('unsafe').assess({...event,detail:'iPhone button is hidden behind keyboard and unsafe.'});
  assert.equal(safety.finding,'unsafe');
  const tone = await reviewer('insensitive').assess({...event,detail:'The reply on my iOS screen upset me.'});
  assert.equal(tone.finding,'insensitive');
  assert.deepEqual(tone.components,['mr']);
});

test('a race with uncertain ownership reaches Astra for evidence review without authorizing a patch', async () => {
  const reviewer = new FeedbackAgent({complete: async () =>
    '{"finding":"action","components":["unknown"],"symptom":"race_condition"}'});
  let inspected = 0;
  const diagnosis = new DiagnosisAgent({ complete: async () => assert.fail('routine model') }, {
    complete: async (_,request) => {
      inspected++;
      assert.equal(JSON.parse(request).exchange.answer,exchange.reply);
      return JSON.stringify({cause:'concurrency',module:'turnJournal',checks:['deduplicate'],
        timeline:[{intent:'retry', result:'duplicate'}]});
    }
  }, async () => 'synthetic');
  const {inbox,vote,row} = fixture(reviewer, diagnosis);
  await inbox.submit('a', {...vote, detail:'An old retry repeated an action'});
  await inbox.drain();
  assert.equal(inspected,1);
  assert.equal(row().ticket.engineering.action,'investigate');
  assert.equal(row().ticket.engineering.diagnosis.depth,'deep');
  assert.doesNotMatch(JSON.stringify(row()),/private test|sealed|pending/);
});

test('restored ratings are private and the original deadline cannot move on a retry or late explanation', async () => {
  const {inbox,vote,tick,row}=fixture({review:async()=> 'lost_context'});
  const initial=await inbox.record('a',vote);
  assert.equal(initial.rating.helpful,false);
  assert.equal(initial.rating.hasDetail,false);
  assert.ok(initial.rating.explainUntil);
  assert.equal((await inbox.ratings('b',['a'])).size,0);
  assert.deepEqual((await inbox.ratings('a',['a'])).get('a'),initial.rating);
  tick(299999);
  await assert.rejects(inbox.record('a',vote),{code:'FEEDBACK_VOTE_LOCKED',rating:initial.rating});
  assert.deepEqual(await inbox.record('a',{...vote,statusOnly:true}),initial);
  await assert.rejects(inbox.record('a',{...vote,helpful:true}),VoteLocked);
  tick(1);
  for (const request of [{...vote,detail:'expired'}, {...vote,extend:true}]) {
    await assert.rejects(inbox.record('a',request), {code:'FEEDBACK_WINDOW_EXPIRED',rating:{helpful:false,hasDetail:false}});
  }
  await inbox.drain();
  await assert.rejects(inbox.record('a',{...vote,detail:'late'}),{code:'FEEDBACK_WINDOW_EXPIRED'});
  await assert.rejects(inbox.record('a',vote),{code:'FEEDBACK_VOTE_LOCKED'});
  assert.equal(row().ticket.helpful,false);
  assert.deepEqual((await inbox.ratings('a',['a'])).get('a'),{helpful:false,hasDetail:false});
});

test('concurrent explanations select one winner and even an identical note is rejected',async()=>{
  const seen:Evidence[]=[];
  const {inbox,vote,tick}=fixture({review:async event=>{seen.push(event);return 'confusing'}});
  await inbox.submit('a',vote);
  tick(500);
  const attempts=await Promise.allSettled(Array.from({length:8},(_,i)=>inbox.submit('a',{...vote,detail:'explanation '+i})));
  assert.equal(attempts.filter(r=>r.status==='fulfilled').length,1);
  await inbox.drain();
  assert.equal(seen.length,1);
  assert.equal(seen[0]?.helpful,false);
  await assert.rejects(inbox.submit('a',{...vote,detail:seen[0]?.detail}),{code:'FEEDBACK_DETAIL_LOCKED'});
  assert.deepEqual((await inbox.ratings('a',['a'])).get('a'),{helpful:false,hasDetail:true});
  await inbox.drain();
  assert.equal(seen.length,1);
});

test('a delayed delivery still processes the original evidence and preserves the submitted vote', async()=>{
  let calls=0;
  const {inbox,vote,tick,row}=fixture({review:async()=>{calls++;return 'confusing';}});
  await inbox.submit('a',{...vote,detail:'sensitive stale explanation'});
  tick(3600000);
  await inbox.drain();
  const saved=row();
  assert.equal(calls,1);
  assert.equal(saved.helpful,false);
  assert.equal(saved.ticket.hasDetail,true);
  assert.equal(saved.ticket.engineering.action,'fix');
  assert.doesNotMatch(JSON.stringify(saved),/sealed|pending|sensitive stale explanation|private test/);
});
