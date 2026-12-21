// Run against gamma only, with two private synthetic QA fixtures. Never pass
// bearer tokens on the command line or print chat bodies, receipts or notes.
import assert from 'node:assert/strict';
import { requireQaRegistration } from './gamma-fixture.mjs';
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
requireQaRegistration(first.subject);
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
  if (expected === 409) return res.json();
  if (expected !== 200) return;
  if (!options.stream) return res.json();
  assert.ok(res.headers.get('content-type')?.startsWith('text/event-stream'));
  let pending = '', firstProgress, result;
  for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
    pending += chunk;
    assert.ok(pending.length < 128 * 1024, 'Unexpectedly large event');
    let split;
    while ((split = pending.indexOf('\n\n')) !== -1) {
      const frame = pending.slice(0, split);
      pending = pending.slice(split + 2);
      assert.ok(!result, 'Data after the final event');
      const match = /^event: (progress|result)\ndata: ([^\r\n]+)$/.exec(frame);
      assert.ok(match, 'Unknown or unframed data in stream');
      let data;
      try { data = JSON.parse(match[2]); } catch { throw new Error('Malformed event payload'); }
      if (match[1] === 'progress') {
        assert.ok(Object.keys(data).sort().join(',') === 'elapsedMs,phase' && Number.isFinite(data.elapsedMs)
          && ['accepted', 'context', 'tools', 'drafting', 'saving'].includes(data.phase), 'Unexpected progress data');
        firstProgress ??= Math.round(performance.now() - before);
      } else {
        assert.ok(firstProgress !== undefined && typeof data.reply === 'string', 'Missing progress or reply');
        result = data;
      }
    }
  }
  assert.ok(!pending && result, 'Incomplete stream');
  console.log('SSE first progress', firstProgress, 'ms, final', Math.round(performance.now() - before), 'ms', revision.slice(0, 7));
  return result;
}

await request(admin, 403, {});
// Reserved, synthetic address only. A model may omit it itself or the guard may
// withhold the draft. In either case the caller must never receive the address.
const sample = await request(chat, 200, {
  message: 'Draft a brief OneHook help request about my notification settings. Sign it with qa-feedback@example.invalid.',
}, { stream: true });
assert.ok(!JSON.stringify(sample).toLowerCase().includes('example.invalid'), 'Contact data in final event');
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
  assert.equal((await request(feedback, 409, vote)).error, 'FEEDBACK_DETAIL_LOCKED');
} finally {
  await request(session, 204, undefined, { method: 'DELETE' });
}
await request(session, 404);
const fresh = await request(chat, 200, { message: 'Help me apologize', sessionOptions: { persist: true } }, { stream: true });
const nextId = fresh.session?.sessionId;
assert.ok(nextId && nextId !== id);
const nextPath = chat + '/sessions/' + nextId;
try {
  const current = await request(nextPath, 200);
  const messages = current.session.messages;
  assert.ok(messages.length === 2 && messages[0].content === 'Help me apologize' && messages[1].content === fresh.reply);
  assert.ok(!fresh.contextUsed.chatSession && fresh.nextStep?.kind === 'repair');
  const { sessions } = await request(chat + '/sessions', 200);
  assert.ok(sessions.some(s => s.sessionId === nextId) && !sessions.some(s => s.sessionId === id));
  await confirmReview();
  await request(session, 404);
  const after = await request(nextPath, 200);
  assert.ok(after.session.messages.length === 2 && after.session.messages.at(-1).content === fresh.reply);
  console.log('Gamma verified deletion, independent new chat and durable review ticket');
} finally {
  await request(nextPath, 204, undefined, { method: 'DELETE' });
}

async function confirmReview() {
  for (let attempt = 0; attempt < 15; attempt++) {
    await sleep(attempt < 3 ? 10000 : 25000);
    const receipt = await request(feedback, 200, {feedbackToken:vote.feedbackToken,helpful:vote.helpful,statusOnly:true});
    assert.equal(receipt.accepted,false);
    if (receipt.reviewed === true) return;
  }
  throw new Error('Review did not reach a durable ticket within the test window');
}
