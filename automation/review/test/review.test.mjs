import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { decide, checksOK, validSignature, planEdit, deniedOperation } from '../policy.mjs';
import { reconcile } from '../workflow.mjs';
import { reviewSnapshot } from '../repository.mjs';

const sha = 'a'.repeat(40);
const merge = 'b'.repeat(40);
const owner = { id: 4, type: 'User' };
const approve = { id: 33, commit_id: sha, user: owner, state: 'APPROVED' };
const change = { ...approve, state: 'CHANGES_REQUESTED' };
const binding = {
  pr: 10,
  branch: 'codex/test',
  reviewers: [4],
  bot: 15,
  repo: 3,
  head: sha,
  base: 'c'.repeat(40),
};
const pr = {
  number: 10,
  user: { id: 15, type: 'Bot' },
  state: 'open',
  head: { sha, ref: binding.branch, repo: { id: 3 } },
  base: { sha: binding.base, ref: 'main', repo: { id: 3 } },
};
const sdk = { name: 'sdk', app: { id: 15368 }, conclusion: 'failure', status: 'completed', head_sha: sha };
const refused = { message: 'The job was not started because your account is locked due to a billing issue.' };

test('only a signed unmodified body can wake the worker', () => {
  const body = Buffer.from('{"a": 2}');
  const mac = 'sha256=' + createHmac('sha256', 'key').update(body).digest('hex');
  assert.ok(validSignature(body, mac, 'key'));
  for (const sig of [mac + '00', null, '', 'sha1=ab', 'sha256=' + '0'.repeat(64)])
    assert.ok(!validSignature(body, sig, 'key'));
  assert.ok(!validSignature(Buffer.from('{"a":2}'), mac, 'key'));
});

test('only an authorized current human review can approve the paired branch', () => {
  assert.equal(decide(binding, pr, [approve]), 'approved');
  for (const review of [
    [],
    [{ ...approve, commit_id: merge }],
    [{ ...approve, user: { id: 4, type: 'Bot' } }],
    [{ ...approve, user: { id: 999, type: 'User' } }],
    [approve, { ...approve, state: 'DISMISSED', id: 40 }],
  ]) {
    assert.notEqual(decide(binding, pr, review), 'approved');
  }
  for (const unsafe of [
    { ...pr, draft: true },
    { ...pr, base: { ...pr.base, ref: 'other' } },
    { ...pr, head: { ...pr.head, repo: { id: 33 } } },
    { ...pr, user: owner },
    { ...pr, head: { ...pr.head, sha: merge } },
  ])
    assert.equal(decide(binding, unsafe, [approve]), 'blocked');
  assert.equal(decide(binding, pr, [approve, { ...change, id: 41 }]), 'changes');
  assert.equal(
    decide({ ...binding, reviewers: [4, 5] }, pr, [{ ...change, user: { id: 5, type: 'User' } }, approve]),
    'changes',
  );
});
test('only verified GitHub billing refusals are waived after trusted equivalent Azure success', async () => {
  const ok = async () => [refused];
  assert.ok(await checksOK([sdk], sha, true, ok));
  assert.ok(!(await checksOK([sdk], sha, false, ok)));
  for (const record of [
    { ...sdk, name: 'security' },
    { ...sdk, app: { id: 123 } },
    { ...sdk, status: 'in_progress' },
    { ...sdk, head_sha: merge },
  ])
    assert.ok(!(await checksOK([record], sha, true, ok)));
  for (const annotations of [[], [refused, { message: 'failed' }], [{ message: 'billing issue' }]])
    assert.ok(!(await checksOK([sdk], sha, true, async () => annotations)));
});
test('review suggestions can only replace a unique literal in an authorized file', () => {
  const file = 'backend/src/agent/discover.ts';
  const edit = { path: file, before: 'specific target', after: 'specific change' };
  const files = { [file]: 'test specific target.' };
  assert.equal(planEdit(files, [edit])[file], 'test specific change.');
  for (const bad of [
    { ...edit, path: 'azure-pipelines.yml' },
    { ...edit, path: '../secret' },
    { ...edit, before: 'not there' },
    { ...edit, after: 'require("node:child_process")' },
  ])
    assert.throws(() => planEdit(files, [bad]));
  assert.throws(() => planEdit({ [file]: 'specific target specific target' }, [edit]));
});

function fixture(fields = {}) {
  const calls = [];
  const state = { head: sha };
  const io = {
    binding,
    snapshot: async () => ({ pr, reviews: [approve] }),
    validated: async () => true,
    merge: async (s) => {
      calls.push('merge ' + s);
      return merge;
    },
    released: async () => 21,
    replay: async () => ({run:22}),
    current: async () => true,
    resolve: async () => {
      calls.push('resolve');
      return true;
    },
    notify: async () => {
      calls.push('email');
      return true;
    },
    save: async () => {},
    ...fields,
  };
  return { io, state, calls };
}
const closed = async () => ({
  pr: { ...pr, state: 'closed', merged: true, merge_commit_sha: merge, merged_by: { type: 'User', id: 48652538 } },
  reviews: [approve],
});
test('approval is re-read before merge and missing checks block', async () => {
  let n = 0;
  for (const overrides of [
    { validated: async () => false },
    { snapshot: async () => ({ pr, reviews: n++ === 0 ? [approve] : [] }) },
  ]) {
    const { io, state, calls } = fixture(overrides);
    await reconcile(io, state);
    assert.deepEqual(calls, []);
  }
});
test('a merged PR cannot advance on a missing, bot or unverified merger', async () => {
  for (const actor of [undefined, { type: 'Bot', id: 48652538 }, { type: 'User', id: 4, login: 'pushpsood' }]) {
    const snapshot = await closed();
    snapshot.pr.merged_by = actor;
    const { io, state, calls } = fixture({ snapshot: async () => snapshot });
    assert.equal(await reconcile(io, state), 'blocked');
    assert.equal(state.merge, undefined);
    assert.deepEqual(calls, []);
  }
});
const writer = (id) => ({ type: 'User', id, permissions: { push: true } });
const writerSnapshot = (pull, reviews, collaborators) => reviewSnapshot(async path => {
  if (path === 'pulls/10') return pull;
  if (path === 'pulls/10/reviews?per_page=100') return reviews;
  if (path === 'collaborators?per_page=100') return collaborators;
  if (path === 'git/ref/heads/main') return {ref: 'refs/heads/main', object: {type:'commit', sha:binding.base}};
  assert.fail('Unexpected GitHub call: ' + path);
}, binding);

test('a writer can approve a bot PR and merge it or leave it to another writer', async () => {
  for (const merger of [6, 7, 48652538]) {
    const snapshot = await closed();
    snapshot.pr.merged_by = { type: 'User', id: merger };
    const { io, state, calls } = fixture({
      snapshot: () => writerSnapshot(snapshot.pr, [{ ...approve, user: writer(6) }], [writer(6), writer(7)]),
    });
    assert.equal(await reconcile(io, state), 'complete');
    assert.deepEqual(calls, ['resolve', 'email']);
    assert.deepEqual(binding.reviewers, [4], 'PR review must not confer access to worker commands');
  }
});

test('revoked access, author identity, a read-only reviewer and a bot cannot supply approval', async () => {
  for (const user of [owner, { type: 'User', id: binding.bot }, writer(8), {type:'Bot', id:6}]) {
    const { io, state, calls } = fixture({
      snapshot: () => writerSnapshot(pr, [{ ...approve, user }],
        [writer(6), writer(binding.bot), { ...writer(8), permissions: { push: false } }]),
    });
    assert.equal(await reconcile(io, state), 'waiting');
    assert.deepEqual(calls, []);
  }
});

test('a second snapshot must still authorize the approval and a merge needs its own writer', async () => {
  let active = true;
  const { io, state, calls } = fixture({
    snapshot: () => writerSnapshot(pr, [approve], active ? [writer(4)] : []),
    validated: async () => { active = false; return true; },
  });
  assert.equal(await reconcile(io, state), 'review changed');
  const merged = (await closed()).pr;
  merged.merged_by = {type: 'User', id: 7};
  io.snapshot = () => writerSnapshot(merged, [approve], [writer(4)]);
  assert.equal(await reconcile(io, state), 'blocked');
  assert.deepEqual(calls, []);
});

test('merged PR stays open as a ticket until exact release and API replay pass, then resolves once', async () => {
  const { io, state, calls } = fixture();
  assert.equal(await reconcile(io, state), 'waiting for human merge');
  assert.deepEqual(calls, []);
  io.snapshot = closed;
  for (const key of ['released', 'replay', 'current', 'resolve']) {
    const hold = { ...io, [key]: async () => false };
    await reconcile(hold, state);
    assert.deepEqual(calls, []);
  }
  await reconcile(io, state);
  await reconcile(io, state);
  assert.deepEqual(calls, ['resolve', 'email']);
});
test('mail retry cannot resolve twice and a revised head needs fresh approval', async () => {
  const { io, state, calls } = fixture({ snapshot: closed, notify: async () => false });
  await reconcile(io, state);
  assert.deepEqual(calls, ['resolve']);
  await reconcile({ ...io, notify: async () => true }, state);
  assert.deepEqual(calls, ['resolve']);
  const re = fixture({ snapshot: async () => ({ pr, reviews: [change] }), revise: async () => merge });
  await reconcile(re.io, re.state);
  assert.equal(re.state.head, merge);
  await reconcile(re.io, re.state);
  assert.deepEqual(re.calls, []);
});

test('build denial diagnostics exclude project, query, identity, file names and input values', () => {
  const endpoint = 'https://dev.azure.com/org/SecretProject/_apis/pipelines/3/runs?token=sensitive';
  const detail = {
    typeKey: 'AccessDeniedException',
    message: 'Access denied. PrivateAgent needs Use permissions on secure file private.tgz.',
  };
  assert.equal(deniedOperation(endpoint, 'POST', detail), 'POST pipelines/3/runs Access denied Use permissions secure file');
  assert.equal(deniedOperation(endpoint, 'POST', { ...detail, typeKey: 'Unknown' }), undefined);
  assert.equal(deniedOperation('https://example.com/', 'POST', detail), undefined);
});
