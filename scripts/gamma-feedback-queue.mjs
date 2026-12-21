// Fault injection restricted to a fresh turn belonging to a disposable gamma
// member. Never stop the worker, purge a queue or fetch other members' records.
import assert from 'node:assert/strict';
import { requireQaRegistration } from './gamma-fixture.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { setTimeout as wait } from 'node:timers/promises';

const require = createRequire(new URL('../backend/package.json', import.meta.url));
const { AzureCliCredential } = require('@azure/identity');
const { BlockBlobClient } = require('@azure/storage-blob');
const { QueueClient } = require('@azure/storage-queue');
const hash = value => createHash('sha256').update(value).digest('base64url');
const origin = 'https://chatbot.gamma.onehook.club';
const api = origin + '/api/member/product-connection-chat';

async function run() {
  const path = process.env.ONEHOOK_GAMMA_TEST_FILE;
  assert.ok(path && ((await stat(path)).mode & 0o077) === 0, 'Private fixture required');
  const { token, feedbackOnly } = JSON.parse(await readFile(path, 'utf8'));
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
  assert.ok(feedbackOnly === true && /^mr-onehook-qa-[a-f0-9]{26}$/.test(claims['cognito:username']) &&
    claims.iss === 'https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_7cHT1Kxr6' && claims.exp > Date.now() / 1000);
  requireQaRegistration(claims.sub);
  const revision = process.env.EXPECT_REVISION;
  assert.match(revision ?? '', /^[0-9a-f]{40}$/);
  const credential = new AzureCliCredential();
  await credential.getToken('https://storage.azure.com/.default');
  const queue = new QueueClient('https://ohgfeedbackag8rob.queue.core.windows.net/mr-feedback', credential);

  async function request(route, status, body, id, method = body ? 'POST' : 'GET') {
    const response = await fetch(api + route, {
      redirect: 'error', method, signal: AbortSignal.timeout(15000),
      headers: { Authorization: 'Bearer ' + token, ...(id && { 'Idempotency-Key': id }),
        ...(body && { 'Content-Type': 'application/json' }) },
      ...(body && { body: JSON.stringify(body) }),
    });
    assert.equal(response.status, status, 'Unexpected gamma status');
    assert.equal(response.headers.get('x-onehook-revision'), revision);
    if (status === 200) return response.json();
  }

  const id = randomUUID();
  const result = await request('', 200, { message: 'Weekly check-in', sessionOptions: { persist: true } }, id);
  assert.ok(result.feedbackToken && result.session?.sessionId === id && result.requestId === id);
  const chat = '/sessions/' + id;
  const recover = process.argv.includes('--recovery');
  const vote = { feedbackToken: result.feedbackToken, helpful: recover };
  const caseId = hash(JSON.stringify([claims.sub, id]));
  const ref = 'feedback/' + hash(claims.sub) + '/' + caseId + '.json';
  const blob = new BlockBlobClient('https://onehookstorageag8rob.blob.core.windows.net/aisessions/' + ref, credential);
  const read = async () => JSON.parse((await blob.downloadToBuffer()).toString('utf8'));
  let event;
  try {
    const receipt = await request('/feedback', 200, vote);
    assert.ok(receipt.accepted && !receipt.reviewed);
    await Promise.all([1, 2].map(() => request('/feedback', 409, vote)));
    const { etag } = await blob.getProperties();
    const record = await read();
    assert.ok(record.pending?.sealed && record.pending.attempts === 0 && record.helpful === recover);
    const deadline = Date.parse(receipt.rating.explainUntil);
    assert.equal(deadline, record.pending.at + 300000);
    // Acquire the synthetic lease shortly before the first scheduled delivery.
    await wait(Math.max(0, deadline - Date.now() - 10000));
    assert.equal((await read()).pending?.attempts, 0);
    if (recover) {
      // Simulate a worker that claimed a record, then died before writing the
      // ticket. The normal event arrives during this lease and cannot claim it.
      const due = deadline + 65000;
      const abandoned = { ...record, pending: { ...record.pending, attempts: 1, due } };
      await blob.uploadData(Buffer.from(JSON.stringify(abandoned)), {
        conditions: { ifMatch: etag }, metadata: { due: String(due), status: 'pending' },
      });
    } else {
      event = JSON.stringify({ v: 1, ref, rev: hash(record.pending.sealed) });
      // A finite lease blocks this case's claim across the first host delivery.
      // It expires even if the runner is killed.
      await blob.getBlobLeaseClient().acquireLease(52);
    }
  } finally {
    await request(chat, 204, undefined, undefined, 'DELETE');
  }
  await request(chat, 404);
  console.log('One rating accepted and both duplicates rejected. Chat deleted before review.');
  await wait(30000);
  assert.ok((await read()).pending, 'Expected pending evidence while leased');
  for (let n = 0; n < (recover ? 155 : 35); n++) {
    await wait(3000);
    const { delivery, ticket, pending } = await read();
    if (!ticket) continue;
    assert.ok(!pending && ticket.id === caseId && ticket.status === 'synthetic' && ticket.engineering.action === 'synthetic');
    assert.equal(delivery.revision, revision);
    console.log('Host dequeues', delivery.dequeueCount, 'review attempts', delivery.attempts);
    if (recover) {
      assert.equal(delivery.attempts, 2);
      assert.ok(Date.now() - Date.parse(ticket.at) >= 425000, 'Review completed before reconciliation was due');
      await request(chat, 404);
      console.log('Recovery republished the abandoned review after lease expiry.');
      return;
    }
    assert.ok(delivery.dequeueCount > 1, 'No transport retry observed');
    assert.equal(delivery.attempts, 1);
    const { etag } = await blob.getProperties();
    await Promise.all([1, 2, 3].map(() => queue.sendMessage(event)));
    await wait(20000);
    assert.ok((await request('/feedback', 200, {...vote,statusOnly:true})).reviewed);
    assert.equal((await blob.getProperties()).etag, etag);
    await request(chat, 404);
    console.log('Three duplicate queue deliveries submitted. One unchanged ticket. Deleted chat still absent.');
    return;
  }
  assert.fail('Deadline exceeded before ticket publication');
}

run().catch(error => {
  // Never emit SDK request objects, tokens, evidence, or the raw response.
  console.error('Gamma feedback check failed', error.name, error.code ?? '', error.statusCode ?? '',
    error instanceof assert.AssertionError ? error.message.slice(0, 95) : '',
    error.stack?.split('\n').find(line => line.includes('gamma-feedback-queue.mjs:'))?.trim());
  process.exitCode = 1;
});
