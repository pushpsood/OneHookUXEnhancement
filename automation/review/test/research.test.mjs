import test from 'node:test';
import assert from 'node:assert/strict';
import { advance, links, revisit } from '../engine.mjs';
import { controls, summary } from '../investigation.mjs';
import { researchView } from '../research.mjs';
import { experiments } from '../experiments.mjs';
import { validProof } from '../replay-gate.mjs';
import { ticketUpdate } from '../cases.mjs';

function fixture() {
  const c = {
    key: 'a'.repeat(64),
    ref: 'private',
    action: 'fix',
    scenario: 'checkIn',
    finding: 'confusing',
    symptom: 'follow_up',
    scope: 'Mr. OneHook',
    diagnosis: {
      focus: 'conversation',
      module: 'followUp',
      cause: 'prompt',
      checks: ['clarify'],
      timeline: [{ intent: 'start', result: 'answered' }],
    },
  };
  const row = {
    c,
    data: { ticket: { scope: 'personal', status: 'open', helpful: false, engineering: { caseKey: c.key } } },
  };
  const s = { report: c, last: 'Investigating', board: 1, binding: {} };
  const jobs = [],
    models = [];
  const io = {
    pins: { branch: 'pinned', replay: 'c'.repeat(40) },
    currentRevision: async () => 'a'.repeat(40),
    save: async () => {},
    get: async (id) => jobs[id - 1],
    confirmed: async () => true,
    launch: async (parameters) => {
      const job = {
        id: jobs.length + 1,
        status: 'completed',
        result: 'succeeded',
        definition: { id: 3 },
        repository: { id: 'pushpsood/OneHookUXEnhancement' },
        sourceBranch: 'pinned',
        sourceVersion: 'c'.repeat(40),
        templateParameters: parameters,
      };
      jobs.push(job);
      return job;
    },
  };
  const model = async (_url, _scope, _method, body) => {
    models.push(body.model);
    assert.ok(s.investigation.tokens > 0);
    const query = JSON.parse(body.messages[1].content);
    assert.equal(query.ref, undefined);
    assert.equal(query.key, undefined);
    assert.ok(query.source.conversation);
    return {
      usage: { total_tokens: 400 },
      choices: [
        {
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              ...(query.proof
                ? { module: 'conversation', check: 'clarify' }
                : { experiment: query.choices[0].name }),
              evidence: 'partial',
              cause: 'prompt',
            }),
          },
        },
      ],
    };
  };
  const api = {
    valid: async () => true,
    save: io.save,
    board: async () => {},
    reflect: async () => true,
    adapters: () => assert.fail('GitHub forbidden'),
    research: () => {
      const meter = controls(s, io.save, model);
      return { ...io, azure: meter.azure, launch: (p) => meter.run(() => io.launch(p)) };
    },
  };
  return { row, c, s, api, io, jobs, models };
}
test('legacy recovery is current, one-shot and excludes fixtures, guidance and stale versions', async () => {
  const { s, row, io, api, jobs, models } = fixture();
  Object.assign(s, { finished: true, last: 'needs evidence' });
  for (const x of [
    { ...row, c: { ...row.c, key: 'new' } },
    { ...row, data: { ...row.data, guidance: {} } },
  ])
    assert.equal(await revisit(s, x, io), false);
  assert.equal(await revisit(s, row, { ...io, fixture: 'ci' }), false);
  assert.equal(await revisit(s, row, io), true);
  await advance(s, api);
  assert.deepEqual(models, ['gpt-6.2-sol', 'gpt-6.3-astra']);
  assert.equal(jobs.length, 1);
  assert.deepEqual(links(s), ['run-1']);
  await advance(s, api);
  await advance(s, api);
  await advance(s, api);
  assert.equal(jobs.length, 2);
  assert.equal(s.last, 'paused');
  assert.equal(s.baseline, undefined);
  assert.equal(validProof(s, {}), false);
  assert.equal(researchView(s).outcome, 'reproduced');
  assert.equal(summary(s).canResume, true);
  assert.match(ticketUpdate(row.data, row.c, s).ticket.prompt, /original evidence/i);
  assert.equal(await revisit(s, row, io), false);
  assert.equal(await revisit(s, row, { ...io, currentRevision: async () => 'b'.repeat(40) }), true);
  await advance(s, api);
  await advance(s, api);
  assert.equal(s.research.outcome, 'verified');
  assert.equal(jobs[1].templateParameters.script, jobs[2].templateParameters.script);
  assert.equal(jobs[2].templateParameters.mode, 'verify');
  assert.equal(summary(s).runs, 3);
  assert.equal(summary(s).calls, 4);
  assert.equal(s.last, 'monitoring');
  assert.equal(s.research.assessment.module, 'conversation');
  assert.equal(s.research.assessment.check, 'clarify');
  assert.equal(s.resolved, undefined);
  assert.equal(await revisit(s, row, io), false);
  await advance(s, api);
  assert.equal(s.last, 'monitoring');
  s.monitor.until = Date.now() - 1;
  await advance(s, api);
  assert.equal(s.last, 'paused');
  assert.equal(s.investigation.reason, 'review_due');
  assert.equal(s.resolved, undefined);
});
test('failed control, invalid completion and exhausted budget never spend on a candidate', async () => {
  const { s, api, jobs } = fixture();
  await advance(s, api);
  jobs[0].sourceVersion = 'wrong';
  await advance(s, api);
  assert.equal(s.research.outcome, 'control_failed');
  assert.equal(jobs.length, 1);
  const b = fixture();
  b.api.research = () => ({
    ...b.io,
    azure: async () => ({
      choices: [{ finish_reason: 'stop', message: { content: '{"experiment":"private"}' } }],
    }),
  });
  await advance(b.s, b.api);
  assert.equal(b.s.research.outcome, 'model_unavailable');
  assert.doesNotMatch(JSON.stringify(b.s.research), /private/);
  const d = fixture();
  d.s.evidenceGap = 'expectation';
  controls(d.s, d.io.save, null);
  d.s.investigation.tokens = 240000;
  await advance(d.s, d.api);
  assert.equal(summary(d.s).reason, 'budget');
  assert.equal(d.models.length, 0);
});
test('all catalog probes are valid synthetic conversations, never substituted as proof', () => {
  for (const scenario of [
    'repair',
    'checkIn',
    'datePlan',
    'discover',
    'support',
    'opener',
    'product',
    'general',
  ]) {
    assert.ok(experiments({ scenario }).length);
  }
  for (const scenario of ['memory', 'commonGround', 'files']) assert.deepEqual(experiments({ scenario }), []);
});

import { eligibleRelease } from '../research.mjs';
test('diagnostic verification accepts only a successful Gamma main release', () => {
  const build = {
    id: 33,
    definition: { id: 1 },
    repository: { id: 'pushpsood/OneHookUXEnhancement' },
    sourceBranch: 'refs/heads/main',
    status: 'completed',
    result: 'succeeded',
    sourceVersion: 'a'.repeat(40),
  };
  assert.equal(eligibleRelease(build, 33), true);
  for (const bad of [
    { templateParameters: { release: 'production' } },
    { templateParameters: { release: 'validate' } },
    { reason: 'pullRequest' },
    { deleted: true },
    { id: 31 },
    { repository: {} },
    { status: 'inProgress' },
    { result: 'failed' },
  ])
    assert.equal(eligibleRelease({ ...build, ...bad }, 33), false);
});

test('only an authenticated clean non-reproduction can try a different Sol hypothesis once', async () => {
  const { s, api, jobs, io } = fixture();
  io.satisfied = async () => true;
  await advance(s, api);
  await advance(s, api);
  s.research.sol.experiment = 'one_question';
  jobs[1].result = 'failed';
  await advance(s, api);
  assert.equal(s.research.name, 'one_question');
  assert.equal(s.research.alternative.probe.run, 2);
  await advance(s, api);
  await advance(s, api);
  jobs[3].result = 'failed';
  await advance(s, api);
  assert.equal(s.research.outcome, 'unconfirmed');
  assert.equal(jobs.length, 4);
  assert.equal(s.baseline, undefined);
});

test('Astra can assess a confirmed replay without gaining a write capability', async () => {
  const { s, c, api, models } = fixture();
  c.action = 'investigate';
  c.replayOnly = true;
  c.diagnosis.cause = 'unknown';
  s.plan = { turns: [{ message: 'Weekly check-in', expect: [{ kind: 'checkIn' }] }] };
  s.baseline = { ticket: c.key };
  api.evidence = () => ({ baseline: async () => true });
  await advance(s, api);
  await advance(s, api);
  assert.deepEqual(models, ['gpt-6.3-astra']);
  assert.equal(researchView(s).assessment.check, 'clarify');
  assert.equal(summary(s).reason, 'confirmed');
  assert.equal(s.binding.pr, undefined);
  assert.equal(s.report.action, 'investigate');
  assert.equal(s.resolved, undefined);
});
