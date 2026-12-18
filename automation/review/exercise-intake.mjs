import { signIn } from './synthetic-login.mjs';
import assert from 'node:assert/strict';

// One synthetic gamma session. Refuse arbitrary prompts, identities and revisions.
const revision = 'ef823ca488bf615a0e5913a2cafb2048ad5b5445';
const session = '20462f16-d7bb-480e-b1ab-2f54faa9360c';
const member = 'https://chatbot.gamma.onehook.club/api/member/product-connection-chat';
const path = '/sessions/' + session;
let step = 'sign-in';
try {
  assert.equal(process.env.EXPECT_REVISION, revision);
  const token = await signIn();
  async function request(route, status, method = 'GET', body) {
    const response = await fetch(member + route, {
      method, redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { Authorization: 'Bearer ' + token, 'Cache-Control': 'no-cache',
        ...(body && { 'Content-Type': 'application/json' }),
        ...(route === '' && { 'Idempotency-Key': session }) },
      ...(body && { body: JSON.stringify(body) }),
    });
    assert.equal(response.status, status);
    assert.equal(response.headers.get('x-onehook-revision'), revision);
    if (status === 200) return response.json();
  }
  step = 'isolated session';
  await request(path, 404);
  let rating;
  try {
    step = 'gamma conversation';
    const turn = await request('', 200, 'POST', {
      message: 'Plan a date in Pune under 2000 with vegetarian food',
      sessionOptions: { persist: true },
    });
    assert.equal(turn.session?.sessionId, session);
    assert.ok(turn.reply && turn.feedbackToken && !turn.error && !turn.degraded);
    step = 'missing budget and vegetarian constraints';
    assert.match(turn.reply, /\bPune\b/i);
    assert.doesNotMatch(turn.reply, /2[ ,]?000|two thousand|\b2k\b|vegg?\b|vegetarian|plant.based|meat.free/i);
    console.log('Confirmed city present, budget and vegetarian requirement missing');
    step = 'synthetic rating';
    rating = { feedbackToken: turn.feedbackToken, helpful: false,
      detail: 'Synthetic gamma date planning test. The reply kept Pune but ignored my vegetarian food requirement and the 2000 spending limit. I expected a vegetarian date idea within the limit I gave, without guessing prices.' };
    const vote = await request('/feedback', 200, 'POST', rating);
    assert.ok(vote.accepted && vote.rating?.helpful === false && vote.rating.hasDetail);
    console.log('Accepted one synthetic thumbs-down with detail');
  } finally {
    await request(path, 204, 'DELETE');
    await request(path, 404);
    console.log('Verified deletion of the synthetic conversation');
  }
  step = 'idempotent delivery';
  const repeat = await request('/feedback', 200, 'POST', rating);
  assert.ok(repeat.accepted && repeat.rating?.helpful === false && repeat.rating.hasDetail);
  console.log('Confirmed repeated delivery after deletion');
} catch {
  console.error('Gamma intake verification stopped during ' + step);
  process.exitCode = 1;
}
