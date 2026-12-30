import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BlobServiceClient } from '@azure/storage-blob';
import { QueueServiceClient } from '@azure/storage-queue';
import { mediaKey, MediaPublisher, receiveMedia } from '../../attachments/mediaQueue';
import { FeedbackInbox, BlobInbox } from '../../feedback/inbox';
import { receiptKey } from '../../feedback/receipt';
import { FeedbackWorker } from '../../feedback/worker';
import type { ReviewEvent } from '../../feedback/queue';

const connection = process.env.AZURITE_CONNECTION_STRING!;
test('Azurite: separate publisher and consumer processes share encrypted queue work and delete exactly one message', async () => {
  const queue = QueueServiceClient.fromConnectionString(connection).getQueueClient('media-' + randomUUID());
  const container = BlobServiceClient.fromConnectionString(connection).getContainerClient('keys' + Date.now());
  await Promise.all([queue.create(), container.create()]);
  try {
    const subject = randomUUID(), id = randomUUID();
    const publish = new MediaPublisher(() => mediaKey(container, true), async (body, delay) => {
      assert.ok(!body.includes(id) && !body.includes(subject));
      await queue.sendMessage(body, {visibilityTimeout:delay});
    });
    await publish.enqueue(subject, id);
    let calls = 0;
    const consume = () => receiveMedia(queue,{sendMessage:async()=>assert.fail()},async text => {
      calls++;
      const fields = (await mediaKey(container,false)).open('mr-media-gamma/v1', text);
      assert.equal(fields.subject,subject);
      assert.equal(fields.attachmentId,id);
      const unrelated = await receiptKey(container);
      assert.throws(()=>unrelated.open('mr-media-gamma/v1', text));
    });
    await Promise.all([consume(),consume(),consume()]);
    assert.equal(calls,1);
    assert.equal((await queue.getProperties()).approximateMessagesCount,0);
  } finally { await Promise.all([queue.delete(), container.delete()]); }
});

test('Azurite: extension survives restarts, old delivery cannot claim it and concurrent explanations choose one winner',async()=>{
  const container = BlobServiceClient.fromConnectionString(connection).getContainerClient('extended'+Date.now());
  await container.create();
  try {
    let now = Date.now();
    const events:ReviewEvent[] = [];
    const queue = {send:async(job:ReviewEvent)=>{events.push(job);}};
    const create = async()=>new FeedbackInbox(new BlobInbox(container),await receiptKey(container),queue,()=>now);
    const user = randomUUID(), requestId=randomUUID();
    const first = await create();
    const vote={helpful:false,feedbackToken:first.issue(user,{requestId,question:'example',reply:'answer',connected:false,privateContext:false})};
    await first.record(user,vote);
    now+=295000;
    const replicas=await Promise.all([create(),create(),create()]);
    const extensions=await Promise.allSettled(replicas.map(r=>r.record(user,{...vote,extend:true})));
    assert.equal(extensions.filter(r=>r.status==='fulfilled').length,1);
    for(const result of extensions) if(result.status==='rejected') assert.equal(result.reason.code,'FEEDBACK_EXTENSION_USED');
    assert.equal(events.length,2);
    let count=0;
    const worker=new FeedbackWorker(new BlobInbox(container), await receiptKey(container,false),
      {review:async input=>{assert.ok(input.detail);count++;return 'other';}},queue,()=>now);
    now+=6000;
    await worker.deliver(events[0]);
    assert.equal(count,0);
    const saved=(await (await create()).ratings(user,[requestId])).get(requestId)!;
    assert.equal(saved.extensionUsed,true);
    assert.equal(Date.parse(saved.explainUntil!)-now,119000);
    const notes=await Promise.allSettled(replicas.map((r,i)=>r.record(user,{...vote,detail:'note '+i})));
    assert.equal(notes.filter(n=>n.status==='fulfilled').length,1);
    await Promise.all(events.map(e=>worker.deliver(e)));
    assert.equal(count,1);
  } finally {await container.delete();}
});
