// Run against gamma only, with two private synthetic QA fixtures. Never pass
// bearer tokens on the command line or print chat bodies, receipts or notes.
import assert from 'node:assert/strict';
import { stat, readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const origin = 'https://chatbot.gamma.onehook.club';
const chat = '/api/member/product-connection-chat';
const feedback = chat + '/feedback';
const admin = '/api/admin/mr-onehook/feedback';
async function fixture(path) {
  assert.ok(path && ((await stat(path)).mode & 0o077) === 0, 'Private fixture required');
  const { token, feedbackOnly } = JSON.parse(await readFile(path, 'utf8'));
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
  assert.ok(feedbackOnly === true && /^mr-onehook-qa-[a-f0-9]{26}$/.test(claims['cognito:username']) &&
    claims.iss === 'https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_7cHT1Kxr6' && claims.exp > Date.now() / 1000);
  return { token, subject: claims.sub };
}
const first = await fixture(process.env.ONEHOOK_GAMMA_TEST_FILE);
const second = await fixture(process.env.ONEHOOK_GAMMA_OTHER_FILE);
assert.ok(first.subject !== second.subject);
const revision = (await fetch(origin + '/health')).headers.get('x-onehook-revision');
assert.match(revision ?? '', /^[a-f0-9]{40}$/);
if (process.env.EXPECT_REVISION) assert.equal(revision, process.env.EXPECT_REVISION);

async function request(path, expected, body, options = {}) {
  const before = performance.now();
  const res = await fetch(origin + path, {
    method: options.method ?? (body ? 'POST' : 'GET'), redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: {
      Authorization: 'Bearer ' + (options.other ? second : first).token,
      ...(body && { 'Content-Type': 'application/json' }),
      ...(options.stream && { Accept: 'text/event-stream', 'Idempotency-Key': randomUUID() }),
    },
    ...(body && { body: JSON.stringify(body) }),
  });
  assert.equal(res.status, expected, 'Unexpected status on ' + path.split('/sessions/')[0]);
  assert.equal(res.headers.get('x-onehook-revision'), revision, 'Release changed mid-test');
  if (expected !== 200) return;
  if (!options.stream) return res.json();
  const frames = (await res.text()).trim().split('\n\n');
  assert.equal(frames.filter(frame => frame.startsWith('event: result')).length, 1);
  for (const frame of frames.slice(0, -1)) {
    assert.match(frame, /^event: progress\ndata: /);
    const progress = JSON.parse(frame.slice(frame.indexOf('data: ') + 6));
    assert.deepEqual(Object.keys(progress).sort(), ['elapsedMs', 'phase']);
  }
  assert.match(frames.at(-1), /^event: result\ndata: /);
  console.log('SSE final', Math.round(performance.now() - before), 'ms', revision.slice(0, 7));
  return JSON.parse(frames.at(-1).split('\ndata: ')[1]);
}

await request(admin, 403, {});
const response = await request(chat, 200, { message: 'Weekly check-in', sessionOptions: { persist: true } }, { stream: true });
const id = response.session?.sessionId;
assert.match(id ?? '', /^[a-f0-9-]{36}$/i);
const session = chat + '/sessions/' + id;
let vote;
try {
  const saved = await request(session, 200);
  const feedbackToken = saved.session.messages.at(-1)?.feedbackToken;
  assert.ok(feedbackToken && response.feedbackToken);
  vote = { feedbackToken, helpful: false };
  await request(feedback, 400, vote, { other: true });
  await request(feedback, 400, { ...vote, detail: 'x'.repeat(1001) });
  const submitted = await request(feedback, 200, vote);
  assert.equal(submitted.accepted, true);
  assert.equal(submitted.reviewed, false);
  vote = { ...vote, detail: 'Synthetic QA. The follow-up missed the earlier context.' };
  assert.equal((await request(feedback, 200, vote)).accepted, true);
} finally {
  await request(session, 204, undefined, { method: 'DELETE' });
}
await request(session, 404);
for (let attempt = 0; attempt < 15; attempt++) {
  await sleep(attempt < 3 ? 10000 : 25000);
  const receipt = await request(feedback, 200, vote);
  if (receipt.reviewed === true) {
    console.log('Gamma passed owner checks, deletion, background analysis and durable ticket acknowledgement');
    process.exit(0);
  }
}
throw new Error('Review did not reach a durable ticket within the test window');
