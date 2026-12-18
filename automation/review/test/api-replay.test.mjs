import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { validatePlan, runConversation, envelope, decode } from '../api-replay.mjs';

const key = 'a'.repeat(64),
  revision = 'b'.repeat(40);
const plan = {
  turns: [
    { message: 'Plan a quiet date', expect: [{ kind: 'datePlan' }] },
    { message: 'Kyoto, Japan', expect: [{ kind: 'datePlan' }, { includes: 'Kyoto' }] },
  ],
};
function fake(options = {}) {
  let sent = 0,
    deleted = false;
  const calls = [];
  async function http(url, init) {
    assert.equal(init.redirect, 'error');
    assert.equal(new URL(url).origin, 'https://chatbot.gamma.onehook.club');
    const body = init.body && JSON.parse(init.body);
    calls.push({ url, body, init });
    const headers = { 'x-onehook-revision': options.changed && sent === 1 ? 'c'.repeat(40) : revision };
    const reply = (data, status = 200) => Response.json(data, { status, headers });
    if (url.endsWith('/health')) return reply({ status: 'ok' });
    if (init.method === 'DELETE') {
      deleted = true;
      return new Response(null, { status: options.cleanupError ? 500 : 204, headers });
    }
    if (deleted) return reply({}, 404);
    const id = calls.find((c) => c.body).init.headers['Idempotency-Key'];
    if (init.method === 'GET') return reply({ session: { sessionId: id, messageCount: sent * 2 } });
    sent++;
    if (options.busy && sent === 2) return reply({ message: 'sensitive error' }, 429);
    return reply({
      session: { sessionId: options.wrongId ? 'wrong' : id },
      contextUsed: { chatSession: sent > 1 },
      reply: sent === 1 ? 'Which city or town?' : options.lost ? 'Mumbai' : 'Kyoto, Japan',
      nextStep: { kind: options.failedSetup && sent === 1 ? 'product' : 'datePlan' },
    });
  }
  return { calls, http };
}
const replay = (mode, f) => runConversation({ plan, revision, mode, token: 'synthetic' }, f.http);

test('two ordered turns use one fresh session, check content and remove only that session', async () => {
  const f = fake();
  await replay('verify', f);
  const turns = f.calls.filter((c) => c.body);
  assert.equal(turns.length, 2);
  assert.equal(turns[1].body.sessionOptions.sessionId, turns[0].init.headers['Idempotency-Key']);
  assert.notEqual(turns[1].init.headers['Idempotency-Key'], turns[0].init.headers['Idempotency-Key']);
  assert.deepEqual(
    turns.map((c) => c.body.message),
    plan.turns.map((t) => t.message),
  );
  assert.equal(f.calls.filter((c) => c.init.method === 'DELETE').length, 1);
});

test('a known failure is required before fixing, then exactly the same assertion must pass', async () => {
  await replay('reproduce', fake({ lost: true }));
  await assert.rejects(replay('reproduce', fake()), /not reproduced/i);
  await assert.rejects(replay('verify', fake({ lost: true })), /expectation/i);
});
test('an error, bad setup, different revision, failed cleanup or wrong session never proves either phase', async () => {
  for (const mode of ['reproduce', 'verify'])
    for (const k of ['busy', 'failedSetup', 'changed', 'cleanupError', 'wrongId']) {
      const f = fake({ [k]: true, lost: mode === 'reproduce' });
      await assert.rejects(replay(mode, f), (e) => !e.message.includes('sensitive error'));
      assert.equal(f.calls.filter((c) => c.init.method === 'DELETE').length, 1);
    }
});
test('sealed run parameters cannot be exchanged between ticket versions, plans or releases', () => {
  const a = envelope(key, revision, 'verify', plan);
  assert.deepEqual(decode(a), plan);
  for (const patch of [
    { ticket: 'd'.repeat(64) },
    { revision: 'd'.repeat(40) },
    { mode: 'reproduce' },
    { script: a.script + 'a' },
    { mode: 'other' },
  ])
    assert.throws(() => decode({ ...a, ...patch }));
  assert.notEqual(envelope(key, revision, 'verify', { turns: [plan.turns[0]] }).digest, a.digest);
  assert.equal(createHash('sha256').update(JSON.stringify(plan)).digest('hex').length, 64);
});
test('only bounded declarative requests with meaningful positive expectations can run', () => {
  for (const x of [
    null,
    {},
    { turns: [] },
    { turns: Array(12).fill(plan.turns[0]) },
    ...[
      { message: '', expect: [{ kind: 'product' }] },
      { message: 'do it', expect: [] },
      { message: 'Confirm abcdef1234', expect: [{ kind: 'opener' }] },
      { message: 'hello', url: 'https://evil.example', expect: [{ kind: 'opener' }] },
      { message: 'help', expect: [{ includes: '' }] },
      { message: 'help', expect: [{ excludes: 'abc' }] },
      { message: 'help', expect: [{ eval: '1' }] },
      { message: 'help', expect: [{ includes: 'the' }] },
      { message: 'person@example.test', expect: [{ kind: 'repair' }] },
    ].map((t) => ({ turns: [t] })),
  ]) {
    assert.throws(() => validatePlan(x));
  }
});
