import test from 'node:test';
import assert from 'node:assert/strict';
import { controls, summary, resume, recover, beginDraft, pause, Budget, note } from '../investigation.mjs';

const make = () => ({
  binding: { branch: 'codex/mr-feedback-' + 'c'.repeat(20) },
  report: {
    key: 'c'.repeat(64),
    action: 'fix',
    scope: 'Mr. OneHook',
    scenario: 'general',
    symptom: 'follow_up',
    finding: 'lost_context',
  },
});
const save = async () => {};
const io = { classify: async () => 'implementation', save };
test('two routine drafts escalate to two deep drafts without replacing a proven test', async () => {
  const s = make();
  for (let i = 1; i <= 4; i++) {
    assert.equal(beginDraft(s), i > 2);
    s.proofRun = i;
    s.head = String(i).repeat(40);
    s.proving = s.head;
    assert.equal(await recover(s, 'candidate', io), i === 4 ? 'paused' : 'retrying');
    assert.equal(s.original, '1'.repeat(40));
  }
  const hold = summary(s);
  assert.equal(hold.canResume, true);
  const command = { cycle: 1, focus: 'concurrency', expectation: 'deduplicate', caseKey: s.report.key };
  assert.equal(resume(s, { ...command, caseKey: 'other' }), false);
  assert.equal(resume(s, { ...command, focus: 'auth' }), false);
  assert.equal(resume(s, command), true);
  assert.equal(resume(s, command), false);
  assert.equal(summary(s).cycle, 2);
  assert.equal(beginDraft(s), true);
  assert.equal(s.original, '1'.repeat(40));
});
test('infrastructure retry budget survives redelivery and does not consume code attempts', async () => {
  const s = make();
  s.head = 'a'.repeat(40);
  for (let i = 0; i < 4; i++)
    assert.equal(await recover(s, 'infrastructure', io), i < 3 ? 'retrying' : 'paused');
  assert.equal(s.head, 'a'.repeat(40));
  assert.equal(s.investigation.sol, 0);
  assert.equal(summary(s).canResume, true);
});
test('reservations precede provider calls, include failed requests and cap all cycles', async () => {
  const s = make();
  const events = [];
  const request = controls(
    s,
    async () => events.push('save'),
    async () => {
      events.push('call');
      throw Error('no response');
    },
  );
  const send = () =>
    request.azure('url', 'scope', 'POST', { model: 'gpt-6-luna', max_completion_tokens: 100, messages: [] });
  await assert.rejects(send(), /no response/);
  assert.deepEqual(events, ['save', 'call']);
  const before = summary(s);
  assert.ok(before.tokens >= 100 && before.calls === 1);
  pause(s, 'candidate');
  assert.ok(resume(s, { cycle: 1, caseKey: s.report.key, focus: 'routing', expectation: 'continue_task' }));
  assert.equal(summary(s).tokens, before.tokens);
  s.investigation.tokens = before.tokenLimit;
  await assert.rejects(send(), Budget);
  assert.equal(events.filter((e) => e === 'call').length, 1);
  pause(s, 'budget');
  assert.equal(summary(s).canResume, false);
});
test('operator guidance cannot unlock blocked ownership, bypass a PR or restart an exhausted case', () => {
  for (const stage of ['handoff', 'investigate', 'fix']) {
    const s = make();
    s.report.action = stage;
    note(s, 'baseline');
    pause(s, 'budget');
    assert.equal(
      resume(s, { cycle: 1, caseKey: s.report.key, focus: 'validation', expectation: 'grounding' }),
      false,
    );
  }
});

test('leased redeliveries pause one case, notify once, resume with help and open a verified PR', async () => {
  const { advance } = await import('../engine.mjs');
  const { sendIntervention } = await import('../services.mjs');
  const { ticketUpdate } = await import('../cases.mjs');
  let s = make();
  Object.assign(s.binding, { id: 'r'.repeat(43), scenario: 'general' });
  s.report.expected = 'Keep the original preference.';
  s.baseline = { run: 2 };
  const key = s.report.key,
    models = [],
    alerts = [];
  let guidance,
    admin,
    passes = false,
    next = 0;
  const api = {
    related: async () => undefined,
    save,
    valid: async () => true,
    board: async () => {
      s.board = 42;
    },
    guidance: async () => guidance,
    reflect: async () => {
      admin = ticketUpdate({ ticket: { engineering: {} } }, s.report, s).ticket;
      return true;
    },
    adapters: async () => ({
      save,
      baseline: async () => true,
      classify: async () => 'implementation',
      propose: async () => {
        models.push(beginDraft(s) ? 'astra' : 'sol');
        return String(++next).repeat(40);
      },
      prove: async (head) => {
        s.proofRun = 10 + next;
        s.proving = head;
        return passes ? s.proofRun : false;
      },
      failedAssertion: async () => true,
      open: async () => 92,
    }),
  };
  for (let i = 0; i < 4; i++) {
    await advance(s, api);
    s = structuredClone(s);
  }
  assert.equal(s.last, 'paused');
  assert.ok(s.finished && !s.resolved && !s.binding.pr);
  assert.deepEqual(models, ['sol', 'sol', 'astra', 'astra']);
  assert.ok(admin.engineering.investigation.canResume);
  const cfg = { endpoint: 'test', recipient: 'synthetic@onehook.club', sender: 'dry-run' };
  const mail = async (url, scope, method, body, headers) => {
    if (method === 'POST') alerts.push({ body, headers });
    return { status: alerts.length && s.alert.tries > 1 ? 'Succeeded' : 'Running' };
  };
  for (let i = 0; i < 3; i++) await sendIntervention(cfg, s, save, mail);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].headers['Operation-Id'], s.alert.operation);
  assert.ok(s.alert.sent);
  await advance(s, api);
  assert.equal(models.length, 4);
  guidance = { caseKey: key, cycle: 1, focus: 'state', expectation: 'isolate_sessions' };
  passes = true;
  await advance(s, api);
  assert.equal(s.binding.pr, 92);
  assert.equal(s.last, 'PR opened');
  assert.equal(s.board, 42);
  assert.equal(s.report.key, key);
  assert.equal(s.original, '1'.repeat(40));
  assert.equal(models.at(-1), 'astra');
  assert.equal(s.investigation.guidance.expectation, 'isolate_sessions');
  assert.equal(s.resolved, undefined);
});

test('a job reservation is charged once even when Azure loses the acknowledgement', async () => {
  const s = make();
  const control = controls(s, save);
  await assert.rejects(
    control.run(async () => {
      throw Error('service unavailable');
    }),
  );
  assert.equal(summary(s).runs, 1);
  s.investigation.runs = 18;
  await assert.rejects(
    control.run(async () => assert.fail()),
    Budget,
  );
});
