import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reconcile } from '../workflow.mjs';
import { candidateParams, runnerFor } from '../candidate-proof.mjs';
import { envelope } from '../api-replay.mjs';
import { submitFeedbackMerge } from '../feedback-merge.mjs';

const key = '1'.repeat(64),
  base = 'a'.repeat(40),
  head = 'b'.repeat(40),
  merge = 'c'.repeat(40);
const bot = { id: 370386274, type: 'Bot' },
  repo = { id: 1326883329 },
  branch = 'codex/mr-feedback-' + key.slice(0, 20);
const plan = {
  turns: [{ message: 'Plan a date', expect: [{ kind: 'datePlan' }, { includes: 'city or town' }] }],
};
function fixture() {
  const binding = { pr: 12, repo: repo.id, bot: bot.id, branch, base, reviewers: [5] };
  const s = {
    binding,
    board: 7,
    report: { key, scope: 'Mr. OneHook', action: 'fix' },
    head,
    plan,
    baseline: { ticket: key, run: 1, revision: base, digest: envelope(key, base, 'reproduce', plan).digest },
    proofRun: 2,
    proof: 2,
    proving: head,
    validationRun: 3,
    validating: head,
  };
  s.candidateProof = {
    run: 2,
    runner: runnerFor(s).sha,
    base,
    head,
    digest: candidateParams(s, head).digest,
  };
  const pr = {
    number: 12,
    user: bot,
    base: { ref: 'main', repo, sha: base },
    head: { ref: branch, repo, sha: head },
    draft: false,
    state: 'open',
    mergeable: true,
    merged: false,
  };
  const review = {
    id: 42,
    user: { type: 'User', id: 6 },
    commit_id: head,
    state: 'APPROVED',
    submitted_at: '2026-01-01T00:01:00Z',
  };
  const v = { pr, ref: head, writers: [6], reviews: [review], events: [] };
  const writes = [];
  const deps = {
    live: async () => true,
    save: async () => {
      if (s.agentMerge) deps.saved = structuredClone(s.agentMerge);
    },
    gh: async (path, method, body) => {
      if (path === 'git/ref/heads/main')
        return { ref: 'refs/heads/main', object: { type: 'commit', sha: base } };
      if (path === 'git/matching-refs/heads/' + branch)
        return [{ ref: 'refs/heads/' + branch, object: { type: 'commit', sha: head } }];
      assert.deepEqual([path, method, body], ['pulls/12/merge', 'PUT', { sha: head, merge_method: 'merge' }]);
      assert.equal(deps.saved?.review, 42);
      writes.push(body.sha);
      if (deps.error) throw Error(deps.error);
      return { merged: true, sha: merge };
    },
  };
  const io = {
    binding,
    save: deps.save,
    snapshot: async () => structuredClone(v),
    validated: async () => true,
    mergeFeedback: (current) => submitFeedbackMerge(s, current, deps),
    mergedEvidence: async () => true,
    released: async () => false,
  };
  const close = (actor = bot) =>
    Object.assign(pr, {
      merged_by: actor,
      merged_at: '2026-01-01T00:02:00Z',
      merged: true,
      state: 'closed',
      merge_commit_sha: merge,
    });
  return { s, v, pr, io, review, writes, deps, close, step: () => reconcile(io, s) };
}
test('one writer approval merges just the reviewed ticket head and waits for gamma', async () => {
  const f = fixture();
  assert.equal(await f.step(), 'waiting for merge event');
  assert.equal(f.s.merge, merge);
  assert.equal(await f.step(), 'waiting for merge event');
  f.close();
  assert.equal(await f.step(), 'awaiting gamma verification');
  assert.equal(f.s.mergeKind, 'agent');
  assert.deepEqual(f.writes, [head]);
  assert.ok(!f.s.resolved);
});
test('non-ticket PRs and incomplete or stale evidence cannot trigger a merge', async () => {
  for (const change of [
    (f) => (f.s.report.scope = 'iOS'),
    (f) => (f.s.report.action = 'handoff'),
    (f) => (f.s.related = 44),
    (f) => (f.s.needs = ['backend']),
    (f) => (f.s.binding.branch = f.pr.head.ref = 'codex/feedback-worker'),
    (f) => (f.s.report.key = '2'.repeat(64)),
    (f) => (f.pr.draft = true),
    (f) => (f.pr.user = { ...bot, id: 13 }),
    (f) => (f.v.ref = base),
    (f) => (f.pr.mergeable = null),
    (f) => (f.pr.base.sha = merge),
    (f) => (f.review.state = 'DISMISSED'),
    (f) => (f.review.commit_id = base),
    (f) => (f.review.user = bot),
    (f) => (f.v.writers = []),
    (f) => (f.review.state = 'CHANGES_REQUESTED'),
    (f) => (f.s.reviewAfter = Date.now()),
    (f) => (f.s.paused = true),
    (f) => (f.s.hold = true),
    (f) => (f.s.candidateProof.digest = 'oops'),
    (f) => (f.s.validating = base),
    (f) => (f.s.proof = 9),
    (f) => delete f.s.validationRun,
    (f) => (f.io.validated = async () => false),
    (f) => (f.deps.live = async () => false),
    (f) =>
      (f.io.snapshot = async () => {
        const x = structuredClone(f.v);
        f.review.state = 'DISMISSED';
        return x;
      }),
    (f) => (f.deps.gh = async () => ({ ref: 'refs/heads/main', object: { type: 'commit', sha: merge } })),
  ]) {
    const f = fixture();
    change(f);
    f.io.revise = async () => null;
    await f.step();
    assert.deepEqual(f.writes, [], String(change));
  }
});
test('bot identity alone cannot authorize a merge or resolution', async () => {
  const f = fixture();
  f.close();
  assert.equal(await f.step(), 'blocked');
  for (const change of [
    (f) => f.close({ ...bot, id: 13 }),
    (f) => (f.s.agentMerge.head = base),
    (f) => (f.review.id = 100),
    (f) => (f.s.agentMerge.validation = 99),
  ]) {
    const f = fixture();
    await f.step();
    f.close();
    change(f);
    assert.equal(await f.step(), 'blocked');
  }
});
test('a lost merge response is recovered using the persisted approval without a second write', async () => {
  const f = fixture();
  f.deps.error = 'timeout';
  await assert.rejects(f.step(), /timeout/);
  f.close();
  assert.equal(await f.step(), 'awaiting gamma verification');
  assert.deepEqual(f.writes, [head]);
});
test('GitHub refusals never trigger a fallback merge or ticket closure', async () => {
  for (const code of [403, 405, 409, 422]) {
    const f = fixture();
    f.deps.error = 'api.github.com status ' + code;
    assert.equal(await f.step(), 'merge blocked by GitHub');
    assert.ok(!f.s.merge && !f.s.resolved && !f.s.agentMerge);
    assert.deepEqual(f.writes, [head]);
  }
});
