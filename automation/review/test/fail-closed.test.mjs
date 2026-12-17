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
