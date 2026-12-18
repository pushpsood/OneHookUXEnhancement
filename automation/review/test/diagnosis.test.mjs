import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acceptDiagnosis } from '../diagnosis.mjs';
import { readReport, ticketUpdate } from '../cases.mjs';
import { envelope } from '../api-replay.mjs';
import { pause, resume } from '../investigation.mjs';

function fixture() {
  const id = 'a'.repeat(43);
  const data = {
    version: 1,
    helpful: false,
    ticket: {
      id,
      stage: 'gamma',
      source: 'Mr OneHook',
      scope: 'personal',
      helpful: false,
      status: 'open',
      finding: 'wrong_intent',
      scenario: 'datePlan',
      at: '2026-12-17T00:00:00Z',
      engineering: {
        action: 'investigate',
        symptom: 'matching_edge',
        components: ['mr'],
        diagnosis: {
          cause: 'unknown',
          module: 'discover',
          focus: 'discover',
          depth: 'deep',
          checks: ['honor_filters'],
          slots: [['city', 'vegetarian', 'budget_limit']],
          timeline: [{ intent: 'start', result: 'ignored_boundary' }],
        },
      },
    },
  };
  const report = readReport('feedback/' + 'x'.repeat(43) + '/' + id + '.json', data);
  const { key } = report;
  const plan = {
    turns: [
      {
        message: 'Plan a vegetarian date in Pune under 2000',
        expect: [{ includes: 'Pune' }, { includes: 'vegetarian' }, { includes: '2000' }],
      },
    ],
  };
  const revision = 'c'.repeat(40),
    initial = 'b'.repeat(40);
  const original = envelope(key, initial, 'reproduce', plan);
  const current = envelope(key, revision, 'reproduce', plan);
  const permit = {
    key,
    board: 8,
    cycle: 1,
    remedy: 'date_constraints',
    expires: 1000,
    revision,
    baseline: 7,
    digest: original.digest,
    repeat: 9,
  };
  const baseline = { ticket: key, revision: initial, digest: original.digest, run: 7 };
  const s = {
    report: structuredClone(report),
    binding: { scenario: 'datePlan' },
    board: 8,
    plan,
    baseline,
    baselineJob: { ...baseline },
    finished: true,
    last: 'paused',
  };
  pause(s, 'confirmed');
  const io = {
    latest: async () => report,
    live: async (sha) => sha === revision,
    confirm: async (n, digest) =>
      n === 7 ? original.digest === digest : n === 9 && current.digest === digest,
  };
  return { s, permit, io, data, report };
}

test('only an approved, current developer diagnosis can resume a confirmed personal replay', async () => {
  const { s, permit, io, data, report } = fixture();
  const plan = structuredClone(s.plan),
    baseline = structuredClone(s.baseline);
  s.investigation.tokens = 4000;
  assert.equal(
    resume(s, { cycle: 1, caseKey: report.key, focus: 'routing', expectation: 'honor_filters' }),
    false,
  );
  assert.equal(await acceptDiagnosis(s, permit, io, 10), true);
  assert.equal(await acceptDiagnosis(s, permit, io, 10), false);
  assert.equal(s.investigation.tokens, 4000);
  assert.equal(s.investigation.cycle, 2);
  assert.deepEqual(s.plan, plan);
  assert.deepEqual(s.baseline, baseline);
  assert.equal(s.report.diagnosis.focus, 'datePlan');
  assert.equal(s.report.action, 'fix');
  const update = ticketUpdate(data, s.report, s);
  assert.equal(update.ticket.status, 'open');
  const saved = readReport(report.ref, update);
  assert.equal(saved.key, report.key);
  assert.equal(saved.action, 'fix');
  assert.equal(saved.diagnosis.focus, 'datePlan');
  assert.deepEqual(saved.diagnosis.constraints, report.diagnosis.constraints);
});

test('unauthorized, changed, mixed, stale, exhausted and unproven cases retain evidence-only scope', async () => {
  for (const change of [
    (f) => delete f.permit,
    (f) => (f.permit.expires = 1),
    (f) => f.permit.board++,
    (f) => f.permit.cycle++,
    (f) => (f.permit.key = '0'.repeat(64)),
    (f) => f.permit.baseline++,
    (f) => (f.permit.digest = 'a'.repeat(64)),
    (f) => f.permit.repeat++,
    (f) => (f.permit.remedy = 'other'),
    (f) => f.s.plan.turns[0].expect.pop(),
    (f) => (f.s.binding.pr = 13),
    (f) => (f.s.needs = ['ios']),
    (f) => (f.s.investigation.reason = 'budget'),
    (f) => (f.s.investigation.tokens = 240000),
    (f) => (f.io.latest = async () => undefined),
    (f) => (f.report.key = 'different'),
    (f) => (f.report.connected = true),
    (f) => (f.report.scope = 'Web'),
    (f) => (f.report.action = 'handoff'),
    (f) => (f.io.confirm = async () => false),
    (f) => (f.io.live = async () => false),
  ]) {
    const f = fixture();
    change(f);
    assert.equal(await acceptDiagnosis(f.s, f.permit, f.io, 10), false, change.toString());
    assert.ok(f.s.paused && f.s.report.replayOnly);
    assert.equal(f.s.report.action, 'investigate');
  }
});

test('a fresh deployment permit can resume only two interrupted calls within the original limits', async () => {
  const { resumeInterrupted } = await import('../diagnosis.mjs');
  const { s, permit, io, data, report } = fixture();
  assert.ok(await acceptDiagnosis(s, permit, io, 10));
  const saved = readReport(report.ref, ticketUpdate(data, s.report, s));
  io.latest = async () => saved;
  const j = s.investigation;
  j.infra = j.astra = 2;
  j.tokens = 56000;
  j.calls = 5;
  for (let i = 0; i < 2; i++)
    j.history.push({ event: 'inference', cycle: 2, model: 'astra', outcome: 'reserved' });
  s.last = pause(s, 'budget');
  s.finished = true;
  assert.equal(await resumeInterrupted(s, permit, io, 11), false);
  permit.cycle = 2;
  for (const change of [
    (a) => (a.investigation.tokens = 240000),
    (a) => (a.investigation.calls = 18),
    (a) => (a.investigation.runs = 18),
    (a) => (a.investigation.history.at(-2).outcome = 'measured'),
    (a) => a.investigation.patches.push('already returned'),
    (a) => (a.binding.pr = 17),
  ]) {
    const copy = structuredClone(s);
    change(copy);
    assert.equal(await resumeInterrupted(copy, permit, io, 11), false);
  }
  assert.ok(await resumeInterrupted(s, permit, io, 11));
  assert.deepEqual([j.cycle, j.tokens, j.calls, j.astra], [3, 56000, 5, 0]);
  assert.equal(await resumeInterrupted(s, permit, io, 11), false);
});

test('the frozen date regression passes the same import and source checks as an agent test', async () => {
  const { constraintTest } = await import('../diagnosis.mjs');
  const { buildCandidate } = await import('../proposal.mjs');
  const path = 'backend/src/knowledge/dateIntent.ts';
  const files = { [path]: 'cheap|free|quiet', 'backend/src/knowledge/outings.ts': 'fixture' };
  const patch = buildCandidate({ scenario: 'datePlan', deep: true, key: 'a'.repeat(64) }, files, {
    edits: [{ path, before: files[path], after: 'cheap|free|quiet|vegetarian' }],
    test: constraintTest,
  });
  assert.equal(patch['backend/src/__tests__/feedback_' + 'a'.repeat(20) + '.test.ts'], constraintTest);
});
