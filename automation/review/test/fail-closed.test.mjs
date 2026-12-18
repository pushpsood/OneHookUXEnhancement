import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reconcile } from '../workflow.mjs';
import { revise } from '../revision.mjs';

const head = 'a'.repeat(40);
const next = 'b'.repeat(40);
const binding = { pr: 1, repo: 1, bot: 21, branch: 'codex/feedback', reviewers: [2], base: 'c'.repeat(40) };
const pr = {
  number: 1,
  head: { sha: head, ref: binding.branch, repo: { id: 1 } },
  base: { sha: binding.base, ref: 'main', repo: { id: 1 } },
  user: { type: 'Bot', id: 21 },
  state: 'open',
};
const correction = { id: 3, state: 'CHANGES_REQUESTED', commit_id: head, user: { type: 'User', id: 2 } };

test('a rejected or unrelated review cannot make a model produce a write', async () => {
  const requests = [];
  const gh = async (path, method = 'GET') => {
    requests.push(method);
    if (path.startsWith('pulls')) return [];
    return { type: 'file', encoding: 'base64', content: 'YWJj', size: 3 };
  };
  for (const suggestion of [
    'oops',
    '{"edits":[]}',
    '{"edits":[{"path":"azure-pipelines.yml","before":"example","after":"replace"}]}',
  ]) {
    const result = await revise({
      gh,
      binding,
      sha: head,
      reviews: [correction],
      azure: async () => ({ choices: [{ message: { content: suggestion } }] }),
    });
    assert.equal(result, null);
  }
  assert.ok(requests.length > 0 && requests.every((x) => x === 'GET'));
});

test('a change request on an earlier version starts validation but cannot approve its replacement', async () => {
  const validated = [];
  const io = {
    binding,
    snapshot: async () => ({ pr: { ...pr, head: { ...pr.head, sha: next } }, reviews: [correction] }),
    validated: async (sha) => validated.push(sha),
  };
  assert.equal(await reconcile(io, { head: next }), 'waiting for review');
  assert.deepEqual(validated, [next]);
});

test('declined model edit is handled once and fails closed on redelivery', async () => {
  let calls = 0;
  const io = {
    binding,
    snapshot: async () => ({ pr, reviews: [correction] }),
    revise: async () => {
      calls++;
      return null;
    },
    save: async () => {},
  };
  const state = { head };
  for (let i = 0; i < 3; i++) assert.equal(await reconcile(io, state), 'manual revision needed');
  assert.equal(calls, 1);
  assert.equal(state.head, head);
});

test('no resolution after a different merge, closure without merge, or unapproved external merge', async () => {
  const closed = { ...pr, state: 'closed', merged: true, merge_commit_sha: next };
  for (const [candidate, reviews] of [
    [closed, []],
    [{ ...closed, merged: false }, []],
    [closed, [{ ...correction, state: 'APPROVED' }]],
  ]) {
    const io = { binding, snapshot: async () => ({ pr: candidate, reviews }) };
    assert.ok(
      ['closed', 'waiting', 'merge changed'].includes(
        await reconcile({ ...io, validated: async () => true }, { head, merge: 'd'.repeat(40) }),
      ),
    );
  }
});

test('a new main requires independent proof and fresh review before it can ship', async () => {
  const base = 'd'.repeat(40);
  const state = { head, proof: 11 };
  const b = { ...binding };
  let approved = head,
    intake = false;
  const io = {
    binding: b,
    snapshot: async () => ({
      pr: { ...pr, head: { ...pr.head, sha: state.head }, base: { ...pr.base, sha: base } },
      reviews: [{ ...correction, state: 'APPROVED', commit_id: approved }],
    }),
    validated: async () => true,
    refresh: async (sha, target) => {
      assert.equal(sha, head);
      assert.equal(target, base);
      return next;
    },
    intakeReady: async () => intake,
    merge: async () => 'e'.repeat(40),
    save: async () => {},
  };
  assert.equal(await reconcile(io, state), 'revision posted');
  assert.equal(state.head, next);
  assert.equal(b.base, base);
  assert.equal(state.proof, undefined);
  assert.equal(await reconcile(io, state), 'waiting');
  approved = next;
  assert.equal(await reconcile(io, state), 'waiting for feedback intake on main');
  assert.ok(!state.merge);
  intake = true;
  assert.equal(await reconcile(io, state), 'waiting for human merge');
  assert.ok(!state.merge);
});

test('refresh reuses identical file blobs only and refuses any overlap or branch widening', async () => {
  const { repository } = await import('../repository.mjs');
  const key = '4'.repeat(64);
  const branch = 'codex/mr-feedback-' + key.slice(0, 20);
  const base = 'd'.repeat(40);
  const s = { binding: { ...binding, branch, scenario: 'discover' }, report: { key } };
  const filename = 'backend/src/agent/discover.ts';
  const regression = 'backend/src/__tests__/feedback_' + key.slice(0, 20) + '.test.ts';
  const file = (path, sha) => ({ path, sha, type: 'blob', mode: '100644' });
  const old = file(filename, 'old');
  const changes = [file(filename, 'change'), file(regression, 'test')];
  const trees = { [head]: changes, [binding.base]: [old], [base]: [file(filename, 'conflict')] };
  let writes = 0;
  const gh = async (path, method, body) => {
    if (path.startsWith('git/trees/')) return { tree: trees[path.split('/')[2].split('?')[0]] };
    if (path === 'commits/main') return { sha: base };
    if (path === 'git/commits/' + base) return { tree: { sha: 'current-tree' } };
    writes++;
    if (path === 'git/trees') {
      assert.deepEqual(body, { base_tree: 'current-tree', tree: changes });
      return { sha: 'tree' };
    }
    if (path === 'git/commits') {
      assert.deepEqual(body.parents, [head, base]);
      return { sha: next };
    }
    assert.equal(path, 'git/refs/heads/' + branch);
    assert.deepEqual(body, { sha: next, force: false });
  };
  const io = repository(
    gh,
    null,
    s,
    async () => {},
    async () => true,
  );
  assert.equal(await io.refresh(head, base), undefined);
  trees[base] = [old, file('README.md', 'updated')];
  trees[head] = [...changes, file('pipelines/test.sh', 'tampered')];
  assert.equal(await io.refresh(head, base), undefined);
  assert.equal(writes, 0);
  trees[head] = changes;
  assert.equal(await io.refresh(head, base), next);
  assert.equal(writes, 2); // Only prepare a tree and commit. Publication requires a separate replay.
  assert.equal(s.prepared, undefined);
});

test('stale PR base metadata cannot send an approved head to the wrong intake revision', async () => {
  const { reviewSnapshot } = await import('../repository.mjs');
  const latest = 'd'.repeat(40);
  const reviews = [{ ...correction, state: 'APPROVED' }];
  const gh = async (path) => {
    if (path === 'pulls/1') return pr;
    if (path === 'pulls/1/reviews?per_page=100') return reviews;
    if (path === 'collaborators?per_page=100') return [{id: 2, type: 'User', permissions: {push:true}}];
    assert.equal(path, 'git/ref/heads/main');
    return { ref: 'refs/heads/main', object: { type: 'commit', sha: latest } };
  };
  const io = {
    binding: { ...binding }, snapshot: () => reviewSnapshot(gh, binding),
    refresh: async (approvedHead, target) => {
      assert.equal(approvedHead, head);
      assert.equal(target, latest);
      return next;
    },
    validated: () => assert.fail('the old validation must not authorize a stale merge'),
    save: async () => {},
  };
  const state = { head, proof: 64 };
  assert.equal(await reconcile(io, state), 'revision posted');
  assert.equal(state.head, next);
  assert.equal(state.proof, undefined);
  assert.equal(io.binding.base, latest);
  assert.equal(pr.base.sha, binding.base);
  assert.equal(await reconcile(io, { head, merge: latest }), 'waiting for merge event');
});

test('live base verification fails closed on an invalid ref and preserves historical merge evidence', async () => {
  const { reviewSnapshot } = await import('../repository.mjs');
  const lookup = (pull, ref) => async path => {
    if (path === 'pulls/1') return pull;
    if (path.startsWith('pulls/1/reviews')) return [];
    if (!ref) assert.fail('unexpected branch lookup');
    return ref;
  };
  for (const ref of [
    { ref: 'refs/heads/other', object: { type: 'commit', sha: next } },
    { ref: 'refs/heads/main', object: { type: 'blob', sha: next } },
    { ref: 'refs/heads/main', object: { type: 'commit', sha: 'short' } },
  ]) await assert.rejects(reviewSnapshot(lookup(pr, ref), binding), /Invalid main reference/);
  const merged = { ...pr, state: 'closed', merged: true, merge_commit_sha: next };
  assert.deepEqual((await reviewSnapshot(lookup(merged), binding)).pr, merged);
});
