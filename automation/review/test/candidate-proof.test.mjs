import { historicalProof, candidateStatus } from '../candidate-proof.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { envelope } from '../api-replay.mjs';
import {
  retryRelease,
  runnerFor,
  candidateParams,
  candidateRunner,
  checkCandidate,
  proveCandidate,
  proved,
  publishRevision,
  candidateTask,
  regressionTask,
} from '../candidate-proof.mjs';
import { prepare } from '../proposal.mjs';
import { repository } from '../repository.mjs';

const key = 'f'.repeat(64),
  base = 'a'.repeat(40),
  old = 'b'.repeat(40),
  head = 'c'.repeat(40);
const plan = {
  turns: [
    { message: 'Plan a date', expect: [{ kind: 'datePlan' }, { includes: 'city or town' }] },
    {
      message: 'Make it a cycling date',
      expect: [{ kind: 'datePlan' }, { context: true }, { includes: 'cycling' }],
    },
  ],
};
function fixture() {
  const s = {
    report: { key, scope: 'Mr. OneHook', action: 'fix' },
    binding: { base },
    plan: structuredClone(plan),
    baseline: { ticket: key, revision: base, run: 1, digest: envelope(key, base, 'reproduce', plan).digest },
    head: old,
    investigation: {},
  };
  const params = candidateParams(s, head);
  const build = {
    id: 2,
    sourceBranch: candidateRunner.branch,
    sourceVersion: candidateRunner.sha,
    repository: { id: 'pushpsood/OneHookUXEnhancement' },
    definition: { id: 4 },
    status: 'completed',
    result: 'succeeded',
    templateParameters: params,
  };
  const timeline = {
    records: [regressionTask, candidateTask].map((name, i) => ({
      type: 'Task',
      name,
      state: 'completed',
      result: 'succeeded',
      log: { id: i + 10 },
    })),
  };
  const log = { value: ['2026-01-01 Candidate API verified 2 turns ' + params.digest] };
  const effects = [];
  const io = {
    read: async (p) => {
      if (p === 'build/builds/2') return build;
      if (p === 'build/builds/2/timeline') return timeline;
      assert.equal(p, 'build/builds/2/logs/11');
      return log;
    },
    save: async () => {},
    launch: async (runner, input) => {
      assert.deepEqual(runner, candidateRunner);
      assert.deepEqual(input, params);
      effects.push('run');
      return { id: 2 };
    },
  };
  io.prove = (sha, b) => proveCandidate(s, sha, b, io);
  io.publish = async (sha) => effects.push(sha);
  io.current = async () => true;
  return { s, build, params, timeline, log, effects, io };
}

test('initial PR waits for the bound API result even with green unit tests', async () => {
  const { s, timeline, io, effects } = fixture();
  s.head = head;
  io.open = async () => {
    effects.push('open');
    return 19;
  };
  io.failedAssertion = async () => true;
  assert.equal(await prepare(s.report, s, io), 'reproducing');
  const step = timeline.records.pop();
  assert.equal(await prepare(s.report, s, io), 'candidate failed');
  assert.deepEqual(effects, ['run']);
  timeline.records.push(step);
  assert.equal(await prepare(s.report, s, io), 'PR opened');
  assert.deepEqual(effects, ['run', 'open']);
  assert.ok(proved(s, head));
  assert.ok(!proved(s, old));
});
test('Azure must verify both named tasks once and attest the exact ticket script, turn count and head', async () => {
  const { build, params, io, log, timeline } = fixture();
  const check = (b = build) => checkCandidate(b, 2, params, 2, io.read);
  assert.equal(await check(), true);
  for (const override of [
    { id: 3 },
    { sourceVersion: base },
    { deleted: true },
    { sourceBranch: 'refs/heads/main' },
    { repository: { id: 'fork' } },
    { reason: 'pullRequest' },
    { definition: { id: 3 } },
    { result: 'failed' },
  ])
    assert.equal(await check({ ...build, ...override }), false);
  for (const field of [...Object.keys(params), 'unrelated']) {
    assert.equal(await check({ ...build, templateParameters: { ...params, [field]: 'changed' } }), false);
  }
  assert.equal(await check({ ...build, status: 'inProgress' }), null);
  timeline.records.push(timeline.records[1]);
  assert.equal(await check(), false);
  timeline.records.pop();
  for (const bad of [
    [],
    ['Candidate API verified 1 turns ' + params.digest],
    ['Candidate API verified 2 turns ' + key],
  ]) {
    log.value = bad;
    assert.equal(await check(), false);
  }
});
test('a previous green helper test cannot open a PR or replay different expectations', async () => {
  const { s, io } = fixture();
  const repo = repository(
    async () => assert.fail('unexpected GitHub call'),
    null,
    s,
    io.save,
    async () => true,
  );
  s.proof = s.proofRun = 1;
  await assert.rejects(repo.open(s.report), /Unverified/);
  s.plan.turns[1].expect.pop();
  assert.throws(() => candidateParams(s, head), /original/);
});
test('revisions and base refreshes keep the old PR head until the isolated conversation succeeds', async () => {
  for (const request of ['refresh', 'comment']) {
    const { s, io, build, effects } = fixture();
    const attempt = () =>
      publishRevision(
        s,
        base,
        request,
        async () => {
          effects.push('prepare');
          return head;
        },
        io,
      );
    assert.deepEqual(await attempt(), { pending: true });
    build.status = 'inProgress';
    assert.deepEqual(await attempt(), { pending: true });
    assert.deepEqual(effects, ['prepare', 'run']);
    build.status = 'completed';
    io.current = async () => false;
    assert.equal(await attempt(), null);
    assert.deepEqual(effects, ['prepare', 'run']);
    io.current = async () => true;
    assert.equal(await attempt(), head);
    assert.equal(s.prepared.proof, 2);
    assert.deepEqual(effects, ['prepare', 'run', head]);
  }
});
test('a red candidate never moves a PR branch even with earlier proof', async () => {
  const { s, io, build, effects } = fixture();
  s.proof = 1;
  const attempt = () => publishRevision(s, base, 'comment', async () => head, io);
  await attempt();
  build.result = 'failed';
  assert.equal(await attempt(), null);
  assert.deepEqual(effects, ['run']);
  assert.equal(s.head, old);
});
test('board listing handles unassigned, paused and pre-PR reports', () => {
  assert.deepEqual(candidateStatus({}), {});
  assert.deepEqual(candidateStatus({ last: 'paused', board: 1 }), {});
  assert.equal(candidateStatus({ head: old, prepared: { from: old, to: head } }).staging, head);
  assert.equal(candidateStatus({ head, prepared: { from: old, to: head } }).staging, undefined);
});

test('historical regression proof is read-only and never substitutes for a candidate replay', () => {
  const archived = { done: true, resolved: true };
  assert.equal(historicalProof(archived, false), true);
  for (const enabled of [true, undefined]) assert.equal(historicalProof(archived, enabled), false);
  for (const change of [
    { done: false },
    { resolved: false },
    { candidateJob: { run: 7 } },
    { candidateProof: { run: 8 } },
  ])
    assert.equal(historicalProof({ ...archived, ...change }, false), false);
});

test('a failed live suite needs a distinct correction, original replay, new proof and fresh review', async () => {
  const { s, io } = fixture();
  s.head = head;
  await io.prove(head);
  s.proof = await io.prove(head);
  const merge = 'd'.repeat(40),
    fix = 'e'.repeat(40);
  Object.assign(s, {
    board: 7,
    merge,
    validationRun: 13,
    last: 'gamma deployment failed',
    mergeKind: 'manual',
  });
  Object.assign(s.binding, { pr: 9, branch: 'codex/mr-feedback-' + key.slice(0, 20) });
  const permit = {
    key,
    pr: 9,
    merge,
    head: fix,
    board: 7,
    release: 17,
    expires: 1000,
    digest: s.baseline.digest,
    remedy: 'release_regression',
  };
  const good = { check: async (branch) => branch === s.binding.branch + '-retry-1' };
  for (const patch of [
    { merge: base },
    { pr: 10 },
    { release: 0 },
    { expires: 4 },
    { digest: 'changed' },
    { head: merge },
  ])
    assert.equal(await retryRelease(s, { ...permit, ...patch }, good, 10), false);
  assert.equal(await retryRelease(s, permit, { check: async () => false }, 10), false);
  assert.equal(await retryRelease({ ...s, resolved: true }, permit, good, 10), false);
  assert.equal(await retryRelease(s, permit, good, 10), true);
  assert.equal(s.priorRelease.pr, 9);
  assert.equal(s.priorRelease.proof.run, 2);
  assert.equal(s.priorRelease.release, 17);
  assert.equal(s.head, fix);
  assert.equal(s.binding.base, merge);
  assert.equal(s.binding.pr, undefined);
  assert.equal(s.proofRun, undefined);
  assert.equal(s.validationRun, undefined);
  assert.equal(s.merge, undefined);
  assert.equal(s.reviewAfter, 10);
  assert.equal(s.baseline.digest, permit.digest);
  assert.deepEqual(s.plan, plan);
  assert.notEqual(runnerFor(s).sha, candidateRunner.sha);
  assert.equal(await retryRelease(s, permit, good, 10), false);
});
