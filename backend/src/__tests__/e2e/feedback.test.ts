import { FeedbackWorker } from '../../feedback/worker';
import type { ReviewEvent } from '../../feedback/queue';
import { TicketDesk } from '../../feedback/admin';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BlobServiceClient } from '@azure/storage-blob';
import { BlobInbox, FeedbackInbox } from '../../feedback/inbox';
import { receiptKey } from '../../feedback/receipt';
import { restoredFeedback } from '../../feedback/turn';
import { PlaintextChatSessionStore } from '../../plaintextChatSessionStore';

test('Azurite: a vote survives deletion and a fresh chat, two restarted workers publish one ticket, erasure wins', async () => {
  const container = BlobServiceClient.fromConnectionString(process.env.AZURITE_CONNECTION_STRING!).getContainerClient('review' + Date.now());
  await container.create();
  const sessionStore = new PlaintextChatSessionStore(container);
  const subject = randomUUID(), exchangeId = randomUUID();
  await sessionStore.appendExchange({ subject, exchangeId, userMessage: 'Find me a match', assistantMessage: 'What do you like?',
    assistantMood: 'Neutral', policy: { maxSessions: 1, maxMessages: 10, retentionDays: 1 } });
  const session = await sessionStore.get(subject, exchangeId);
  assert.ok(session);
  let count = 0;
  const jobs: ReviewEvent[] = [];
  const queue = { send: async (job: ReviewEvent) => { jobs.push(job); } };
  const make = async () => new FeedbackWorker(new BlobInbox(container), await receiptKey(container), {
    review: async input => {
      count++;
      assert.equal(input.prompt, 'Find me a match');
      assert.equal(input.detail, 'synthetic review');
      return 'confusing';
    },
  }, queue);
  const inbox = new FeedbackInbox(new BlobInbox(container), await receiptKey(container), queue);
  const token = restoredFeedback(inbox, subject, false, session.messages, 1);
  const vote = { ...token, helpful: false, detail: 'synthetic review' };
  const writes = await Promise.allSettled(Array.from({ length: 12 }, () => inbox.submit(subject, vote)));
  assert.equal(writes.filter(result => result.status === 'fulfilled').length, 1);
  for (const result of writes) if (result.status === 'rejected') assert.equal(result.reason.code,'FEEDBACK_DETAIL_LOCKED');
  await sessionStore.delete(subject, exchangeId);
  assert.ok(!await sessionStore.get(subject, exchangeId));
  // Start another conversation before either worker runs. Never re-submit
  // the original vote until after the ticket has been independently verified.
  const next = randomUUID();
  await sessionStore.appendExchange({ subject, exchangeId: next, userMessage: 'Weekly check-in',
    assistantMessage: 'What was a good moment?', assistantMood: 'Happy',
    policy: { maxSessions: 1, maxMessages: 10, retentionDays: 1 } });
  assert.deepEqual((await sessionStore.list(subject)).map(s => s.sessionId), [next]);
  const fresh = await sessionStore.get(subject, next);
  assert.deepEqual(fresh?.messages.map(m => m.content), ['Weekly check-in', 'What was a good moment?']);
  const replicas = await Promise.all([make(), make()]);
  assert.equal(jobs.length, 1);
  await Promise.all(replicas.map(worker => worker.deliver(jobs[0]!)));
  assert.equal(count, 1);
  const rows = [];
  for await (const blob of container.listBlobsFlat({ prefix: 'feedback/' })) {
    if (!blob.name.endsWith('.json')) continue;
    rows.push((await new BlobInbox(container).read(blob.name))!.data);
  }
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.ticket?.finding, 'confusing');
  assert.ok(!await sessionStore.get(subject, exchangeId));
  assert.deepEqual(await sessionStore.get(subject, next), fresh);
  assert.doesNotMatch(JSON.stringify(rows), /synthetic review|Find me a match|sealed/);
  assert.equal((await inbox.record(subject,{feedbackToken:vote.feedbackToken,helpful:vote.helpful,statusOnly:true})).reviewed, true);
  const desk = new TicketDesk(container, new BlobInbox(container), await receiptKey(container));
  const open = await desk.review({}, 'test-admin');
  assert.equal(open.tickets.length, 1);
  const resolve = open.tickets[0]!.handle;
  assert.doesNotMatch(JSON.stringify(open), /synthetic review|Find me a match|sealed|fingerprint/);
  await assert.rejects(desk.review({ resolve: 'fabricated' }, 'test-admin'));
  await assert.rejects(desk.review({resolve},'test-admin'));
  const command={resolve,reason:'verified_manually'};
  await desk.review(command, 'test-admin');
  await desk.review(command, 'test-admin');
  const waiting=(await desk.review({}, 'test-admin')).tickets[0]!;
  assert.equal(waiting.closing,true);
  assert.equal(waiting.evidenceState,'retained');
  await assert.rejects(desk.review({...command,reason:'duplicate'},'test-admin'));
  await assert.rejects(desk.review({...command,resolve:waiting.handle},'another-admin'));
  await sessionStore.eraseUser(subject);
  for await (const _ of container.listBlobsFlat({ prefix: 'feedback/' })) assert.fail('retained after account erasure');
});

for (const action of ['fix','investigate']) test(`Azurite: only one admin can resume ${action}, recovery preserves the vote and private guidance`, async()=>{
  const container=BlobServiceClient.fromConnectionString(process.env.AZURITE_CONNECTION_STRING!).getContainerClient('resume'+Date.now());
  await container.create();
  try {
    const keys=await receiptKey(container);
    const db=new BlobInbox(container);
    const jobs:ReviewEvent[]=[];
    const queue={send:async(job:ReviewEvent)=>{jobs.push(job);}};
    const writer=new FeedbackInbox(db,keys,queue);
    const feedbackToken=writer.issue('test',{requestId:randomUUID(),question:'Hello',reply:'Hello',connected:false,privateContext:false});
    await writer.submit('test',{feedbackToken,helpful:false,detail:'synthetic review'});
    const dispatch:string[]=[];
    const worker=new FeedbackWorker(db,keys,{review:async()=>'confusing'},queue,Date.now,'fixture',async ref=>{dispatch.push(ref);});
    await worker.deliver(jobs[0]);
    const path=jobs[0]!.ref;
    const row=(await db.read(path))!;
    Object.assign(row.data.ticket!.engineering,{caseKey:'a'.repeat(64),action,replayOnly:action==='investigate',status:'paused',
      investigation:{phase:'paused',reason:'candidate',cycle:1,tokens:300,tokenLimit:240000,calls:2,runs:3,canResume:true,history:['draft sol']}});
    assert.ok(await db.write(path,row.data,row.etag));
    const desk=new TicketDesk(container,db,keys,queue);
    const current=(await desk.review({},'tester')).tickets[0]!;
    assert.equal(current.investigation?.canResume,true);
    await assert.rejects(desk.review({resolve:current.handle},'tester'));
    const command={resume:current.handle,focus:'concurrency',expectation:'deduplicate'};
    await assert.rejects(desk.review({...command,resolve:current.handle},'tester'));
    await assert.rejects(desk.review({...command,focus:'change auth'},'tester'));
    const results=await Promise.allSettled(Array.from({length:8},()=>desk.review(command,'tester')));
    assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
    assert.equal(jobs.length,2);
    assert.equal((await db.read(path))!.data.helpful,row.data.helpful);
    await assert.rejects(desk.review(command,'tester'));
    const status=await desk.review({},'tester');
    assert.equal(status.tickets[0]?.investigation?.canResume,false);
    assert.doesNotMatch(JSON.stringify([jobs,status]),/synthetic review|tester|deduplicate|concurrency/);
    await worker.deliver(jobs[1]);
    await worker.recover();
    assert.deepEqual(dispatch,[path,path,path]);
  } finally {await container.delete();}
});

import { Tracer, type TraceRow } from '../../telemetry';
test('Azurite: a lost exchange blocks Admin and redelivery, raises one private incident and stays blocked if bytes reappear', async () => {
  const container = BlobServiceClient.fromConnectionString(process.env.AZURITE_CONNECTION_STRING!).getContainerClient('incident' + Date.now());
  await container.create();
  try {
    const keys=await receiptKey(container), db=new BlobInbox(container);
    const jobs:ReviewEvent[]=[];
    const queue={send:async(job:ReviewEvent)=>{jobs.push(job);}};
    const inbox=new FeedbackInbox(db,keys,queue);
    const feedbackToken=inbox.issue('member',{requestId:randomUUID(),question:'private question',reply:'private answer',connected:false,privateContext:false});
    await inbox.submit('member',{feedbackToken,helpful:false,detail:'sensitive note'});
    const worker=new FeedbackWorker(db,keys,{review:async()=>'confusing'},queue);
    await worker.deliver(jobs[0]);
    const path=jobs[0]!.ref;
    const desk=new TicketDesk(container,db,keys,queue);
    const handle=(await desk.review({},'tester')).tickets[0]!.handle;
    const row=(await db.read(path))!;
    const original=row.data.evidence!;
    delete row.data.evidence;
    assert.ok(await db.write(path,row.data,row.etag));
    const rows:TraceRow[]=[];
    const tracer=new Tracer('api','a'.repeat(40),r=>rows.push(r));
    const close=()=>tracer.task('feedback.admin',()=>desk.review({resolve:handle,reason:'duplicate'},'tester'));
    await assert.rejects(close(),/FEEDBACK_EVIDENCE_UNAVAILABLE/);
    await assert.rejects(tracer.task('feedback.admin',()=>desk.review({resume:handle,focus:'concurrency',expectation:'deduplicate'},'tester')),/FEEDBACK_EVIDENCE_UNAVAILABLE/);
    await worker.recover();
    const blocked=(await db.read(path))!;
    assert.equal(blocked.data.incident?.code,'missing');
    assert.equal(blocked.data.evidence,undefined);
    assert.equal(blocked.data.closure,undefined);
    assert.equal(blocked.data.ticket?.status,'open');
    assert.equal(jobs.length,1);
    const item=(await desk.review({},'tester')).tickets[0]!;
    assert.equal(item.evidenceState,'blocked');
    assert.equal(item.investigation,undefined);
    assert.ok(await db.write(path,{...blocked.data,evidence:original},blocked.etag));
    await assert.rejects(close(),/FEEDBACK_EVIDENCE_UNAVAILABLE/);
    const events=rows.filter(r=>r.Operation==='feedback.evidence');
    assert.deepEqual(events.map(r=>[r.Outcome,r.Fault]),[['failed','evidence.missing']]);
    assert.doesNotMatch(JSON.stringify(rows),/private question|sensitive note|feedback\//);
  } finally {await container.delete();}
});

test('Azurite: a pre-retention negative ticket without an engineering section is blocked and listed exactly once',async()=>{
  const container=BlobServiceClient.fromConnectionString(process.env.AZURITE_CONNECTION_STRING!).getContainerClient('legacy'+Date.now());
  await container.create();
  try{
    const keys=await receiptKey(container),jobs:ReviewEvent[]=[];
    const queue={send:async(job:ReviewEvent)=>{jobs.push(job);}};
    const db=new BlobInbox(container,queue);
    const path='feedback/'+'a'.repeat(43)+'/'+'b'.repeat(43)+'.json';
    const blob=container.getBlockBlobClient(path);
    const ticket={id:'b'.repeat(43),at:new Date().toISOString(),status:'open',stage:'gamma',
      source:'Mr OneHook',finding:'confusing',helpful:false,scenario:'general',review:'triaged',priority:'low',
      scope:'personal',prompt:'',reproduce:'',hasDetail:false};
    await blob.uploadData(Buffer.from(JSON.stringify({version:1,ticket,helpful:false})),{metadata:{status:'open'}});
    const desk=new TicketDesk(container,db,keys,queue);
    const item=(await desk.review({},'tester')).tickets[0]!;
    assert.equal(item.evidenceState,'blocked');
    assert.equal((await desk.review({},'tester')).tickets[0]?.evidenceState,'blocked');
    assert.equal(jobs.length,1);
    assert.equal((await db.read(path))!.data.incident?.code,'missing');
    await assert.rejects(desk.review({resolve:item.handle,reason:'acknowledged'},'tester'),/FEEDBACK_EVIDENCE_UNAVAILABLE/);
    assert.equal((await db.read(path))!.data.ticket?.status,'open');
  }finally{await container.delete();}
});

test('Azurite: positive ratings survive reload and chat deletion without reaching Admin or review',async()=>{
  const container=BlobServiceClient.fromConnectionString(process.env.AZURITE_CONNECTION_STRING!).getContainerClient('positive'+Date.now());
  await container.create();
  try{
    const keys=await receiptKey(container);
    const queue={send:async()=>assert.fail('unexpected queue delivery')};
    const db=new BlobInbox(container,queue);
    const inbox=new FeedbackInbox(db,keys,queue);
    const sessions=new PlaintextChatSessionStore(container),subject=randomUUID(),exchangeId=randomUUID();
    await sessions.appendExchange({subject,exchangeId,userMessage:'private question',assistantMessage:'private response',assistantMood:'Neutral',policy:{maxSessions:1,maxMessages:10,retentionDays:1}});
    const session=(await sessions.get(subject,exchangeId))!;
    const token=restoredFeedback(inbox,subject,false,session.messages,1);
    const vote={...token,helpful:true,detail:'useful note'};
    await inbox.record(subject,vote);
    await sessions.delete(subject,exchangeId);
    const restored=new FeedbackInbox(db,keys,queue);
    const read=await restored.record(subject,{...token,helpful:true,statusOnly:true});
    assert.deepEqual(read.rating,{helpful:true,hasDetail:true});
    assert.equal(read.reviewed,false);
    await assert.rejects(restored.record(subject,{...token,helpful:false}),{code:'FEEDBACK_VOTE_LOCKED'});
    const worker=new FeedbackWorker(db,keys,{review:async()=>assert.fail('inference')},queue);
    await worker.recover();
    const desk=new TicketDesk(container,db,keys,queue);
    assert.equal((await desk.review({},'tester')).tickets.length,0);
    const rows=[];
    for await(const item of container.listBlobsFlat({prefix:'feedback/',includeMetadata:true})){
      rows.push(item);
      const row=(await db.read(item.name))!;
      assert.equal(item.metadata?.status,'positive');
      assert.equal(item.metadata?.dispatch,'complete');
      assert.equal(row.data.ticket,undefined);
      assert.equal(row.data.pending,undefined);
      assert.equal(row.data.evidence,undefined);
      assert.doesNotMatch(JSON.stringify(row),/useful note|private question|private response/);
    }
    assert.equal(rows.length,1);
  }finally{await container.delete();}
});

test('Azurite: delete on another replica waits for the vote commit, never for review or queue delivery', async () => {
  const c = BlobServiceClient.fromConnectionString(process.env.AZURITE_CONNECTION_STRING!).getContainerClient('race' + Date.now());
  await c.create();
  try {
    const subject = randomUUID(), sessionId = randomUUID();
    const sessions = new PlaintextChatSessionStore(c);
    await sessions.appendExchange({subject, exchangeId: sessionId, userMessage: 'Question', assistantMessage: 'Answer',
      policy: { maxSessions: 1, maxMessages: 50, retentionDays: 1 } });
    const store = new BlobInbox(c), keys = await receiptKey(c);
    const barrier = () => {
      let release!: () => void;
      const waiting = new Promise<void>(resolve => { release = resolve; });
      return { waiting, release };
    };
    const writing = barrier(), commit = barrier(), delivered = barrier(), send = barrier();
    const write = store.write.bind(store);
    store.write = async (...args) => { writing.release(); await commit.waiting; return write(...args); };
    const inbox = new FeedbackInbox(store, keys, { send: async () => { delivered.release(); await send.waiting; } });
    const exchange = {requestId:sessionId, sessionId, question:'Question',reply:'Answer', privateContext:false, connected:false};
    const feedbackToken = inbox.issue(subject,exchange);
    const saved = inbox.record(subject,{feedbackToken,helpful:false});
    await writing.waiting;
    const deletion = new PlaintextChatSessionStore(c).delete(subject,sessionId);
    await new Promise(resolve => setTimeout(resolve, 200));
    const before = await sessions.get(subject,sessionId);
    commit.release();
    await delivered.waiting;
    await deletion;
    send.release();
    await saved;
    assert.ok(before, 'chat removed before durable vote');
    assert.equal(await sessions.get(subject,sessionId),undefined);
    const later = await inbox.record(subject,{feedbackToken,helpful:false,detail:'After deletion'});
    assert.equal(later.rating.hasDetail,true);
    const items = []; for await (const item of c.listBlobsFlat({prefix:'feedback/'})) items.push(item);
    assert.equal(items.length,1);
    const row = (await store.read(items[0]!.name))!;
    const evidence = keys.open(items[0]!.name,await store.verify(items[0]!.name,row,keys));
    assert.equal(evidence.answer,'Answer');
    assert.equal(evidence.detail,'After deletion');
    assert.equal(evidence.sessionId,undefined);
  } finally { await c.delete(); }
});
