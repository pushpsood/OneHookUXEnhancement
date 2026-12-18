import test from 'node:test';
import assert from 'node:assert/strict';
import { envelope } from '../api-replay.mjs';
import {
  candidateParams,
  candidateRunner,
  checkCandidate,
  proveCandidate,
  proved,
  publishRevision,
  candidateTask,
  regressionTask,
} from '../candidate-proof.mjs';
import { requestRevision } from '../revision.mjs';
import { prepare } from '../proposal.mjs';
import { repository } from '../repository.mjs';
import { ownerId } from '../policy.mjs';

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
test('only an operator-bound existing owner question can be routed for a revision once', () => {
  const { s } = fixture();
  const token = 'c'.repeat(32);
  s.binding.pr = 13;
  s.board = 17;
  s.discussion = { 'line-18': { by: ownerId, token, kind: 'question' } };
  const permit = {
    key,
    comment: 'line-18',
    token,
    head: old,
    base,
    pr: 13,
    board: 17,
    expires: 99,
    digest: s.baseline.digest,
    remedy: 'review_revision',
  };
  for (const change of [
    { token: key },
    { head },
    { pr: 1 },
    { base: old },
    { board: 18 },
    { digest: 'bad' },
    { expires: 10 },
    { comment: 'line-19' },
  ])
    assert.equal(requestRevision(s, { ...permit, ...change }, 10), false);
  assert.equal(requestRevision({ ...s, hold: true }, permit, 10), false);
  assert.equal(requestRevision(s, permit, 10), true);
  assert.deepEqual(s.pendingComments, [token]);
  delete s.pendingComments;
  assert.equal(requestRevision(s, permit, 10), false);
});
