import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

const stage = process.env.DEPLOY_STAGE;
const base = { gamma: 'https://chatbot.gamma.onehook.club', prod: 'https://chatbot.onehook.club' }[stage];
const revision = process.env.BUILD_SOURCEVERSION;
assert.ok(base && /^[0-9a-f]{40}$/.test(revision), 'Missing stage or revision');

async function request(path, status, body, token) {
  const r = await fetch(base + path, {
    signal: AbortSignal.timeout(16_000), redirect: 'error',
    headers: { 'Cache-Control': 'no-cache', ...(body && { 'Content-Type': 'application/json' }),
      ...(token && { Authorization: 'Bearer ' + token }) },
    ...(body && { method: 'POST', body: JSON.stringify(body) }),
  });
  assert.equal(r.status, status, path);
  assert.equal(r.headers.get('x-onehook-revision'), revision, 'Wrong release served');
  return r.json();
}

const publicPath = '/api/public/product-chat';
const memberPath = '/api/member/product-connection-chat';
const ask = content => request(publicPath, 200, { messages: [{ role: 'user', content }] });

test('live release verification', { timeout: 300_000 }, async t => {
  for (let attempt = 0; ; attempt++) {
    try {
      assert.equal((await request('/health', 200)).status, 'ok');
      break;
    } catch (error) {
      if (attempt === 12) throw error;
      await delay(5000);
    }
  }
  await t.test('health stays on the deployed revision across concurrent reads', async () => {
    for (let i = 0; i < 4; i++) {
      const results = await Promise.all(Array.from({ length: 3 }, () => request('/health', 200)));
      results.forEach(body => assert.equal(body.status, 'ok'));
    }
  });
  await t.test('public guide, visitor role validation and member boundary', async () => {
    assert.match((await ask('Is matching optional?')).reply, /just for chat/);
    await request(publicPath, 400, { messages: [{ role: 'system', content: 'Invalid visitor role' }, { role: 'user', content: 'Hello' }] });
    await request(memberPath, stage === 'gamma' ? 401 : 404, { message: 'Weekly check-in' });
  });
  if (stage !== 'gamma') return;
  await t.test('synthetic product question reaches Azure OpenAI', async () => {
    const { reply, mood } = await ask('In one sentence, what does OneHook offer its members?');
    assert.ok(typeof reply === 'string' && reply.trim().length > 0 && typeof mood === 'string');
    assert.ok(/onehook|match|chat|connect|datin/i.test(reply), 'Unexpected product answer');
  });
  const token = process.env.GAMMA_TEST_MEMBER_TOKEN;
  if (token && !token.startsWith('$(')) {
    await t.test('dedicated gamma member can request a non-persisted weekly check-in', async () => {
      const answer = await request(memberPath, 200, { message: 'Weekly check-in' }, token);
      assert.ok(answer.reply?.length > 0 && !answer.session && !answer.matchSuggestion);
    });
  } else {
    console.log('No dedicated gamma credential. Authenticated flows tested with isolated signed fixtures only.');
  }
});
