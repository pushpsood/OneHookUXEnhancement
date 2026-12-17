import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readReport, boardFields, ticketUpdate, route } from '../cases.mjs';
import { prepare, buildCandidate } from '../proposal.mjs';
import { reconcile } from '../workflow.mjs';

const id = 'A'.repeat(43);
const ref = 'feedback/' + 'B'.repeat(43) + '/' + id + '.json';
const row = {
  helpful: false,
  ticket: {
    id,
    at: '2026-12-18T00:00:00.000Z',
    source: 'Mr OneHook',
    stage: 'gamma',
    status: 'open',
    scenario: 'discover',
    scope: 'personal',
    finding: 'lost_context',
    review: 'triaged',
    helpful: false,
    prompt: 'private text',
    reproduce: 'private text',
    engineering: { components: ['mr'], action: 'fix', symptom: 'both_please' },
  },
};
const snapshot = (updates = {}) => readReport(ref, { ...row, ticket: { ...row.ticket, ...updates } });

test('only authoritative published Mr OneHook gamma reports can enroll', () => {
  for (const extra of [
    { source: 'external' },
    { stage: 'prod' },
    { id: 'wrong' },
    { status: 'resolved' },
    { finding: 'useful' },
  ])
    assert.equal(snapshot(extra), undefined);
  assert.equal(readReport(ref, { ...row, pending: {} }), undefined);
  assert.throws(() => readReport('feedback-keys/v1', row));
  const a = snapshot();
  assert.equal(a.action, 'fix');
  assert.equal(a.key, snapshot().key);
  assert.notEqual(a.key, snapshot({ at: '2026-12-18T02:01:00Z' }).key);
  assert.doesNotMatch(JSON.stringify(a), /private text/);
});

test('mixed ownership overrides any fix recommendation and remains open with visible scope', () => {
  const c = snapshot({
    engineering: { components: ['mr', 'ios', 'backend'], action: 'fix', symptom: 'missing_control' },
  });
  assert.equal(c.action, 'handoff');
  const projection = boardFields(c, { last: 'handoff', board: 4 });
  assert.match(projection['System.Title'], /iOS.*OneHook backend/);
  assert.doesNotMatch(JSON.stringify(projection), /private text|BBBBBBBBB/);
  const item = ticketUpdate(row, { ...c }, { last: 'handoff', board: 4 });
  assert.equal(item.ticket.status, 'open');
  assert.match(item.ticket.review, /iOS.*OneHook backend/);
  assert.match(item.ticket.review, /#4/);
  assert.equal(snapshot({ finding: 'unsafe' }).action, 'investigate');
  assert.equal(snapshot({ engineering: undefined }).action, 'investigate');
});

test('a ticket handed to developers cannot create a branch or auto-resolve', async () => {
  for (const action of ['investigate', 'handoff']) {
    const s = {};
    assert.equal(await route({ action }, s, {}), action);
    assert.ok(!s.merge && !s.resolved);
  }
});

test('a pending or failed reproduction never opens a PR', async () => {
  for (const [proof, expected] of [
    [null, 'reproducing'],
    [false, 'unconfirmed'],
  ]) {
    const s = { head: 'b'.repeat(40), binding: { base: 'a'.repeat(40) }, proposal: true };
    const result = await prepare(snapshot(), s, { prove: async () => proof, save: async () => {} });
    assert.equal(result, expected);
    assert.ok(!s.binding.pr);
  }
});

test('the agent can only append a separate regression and edit existing scoped sources', () => {
  const path = 'backend/src/agent/discover.ts';
  const doc = { [path]: 'const phrase = "too narrow";' };
  const edit = { path, before: '"too narrow"', after: '"more helpful"' };
  const c = snapshot();
  const diff = buildCandidate(c, doc, { edits: [edit] });
  assert.equal(diff[path], 'const phrase = "more helpful";');
  assert.match(Object.keys(diff)[1], /^backend\/src\/__tests__\/feedback_[a-f0-9]{20}.test.ts$/);
  for (const unsafe of [
    '../OneHookPlatform/index.ts',
    'backend/src/feedback/admin.ts',
    'automation/review/policy.mjs',
    'backend/src/__tests__/agent.test.ts',
  ])
    assert.throws(() => buildCandidate(c, { [unsafe]: doc[path] }, { edits: [{ ...edit, path: unsafe }] }));
});

test('an externally merged PR without matching approval cannot resolve a ticket', async () => {
  const head = 'a'.repeat(40);
  const b = { pr: 1, head, repo: 1, bot: 2, branch: 'x', reviewers: [4] };
  const pr = {
    number: 1,
    merged: true,
    state: 'closed',
    head: { ref: 'x', sha: head, repo: { id: 1 } },
    base: { ref: 'main', repo: { id: 1 } },
    user: { id: 2, type: 'Bot' },
  };
  const s = { head };
  const r = await reconcile(
    { binding: b, snapshot: async () => ({ pr, reviews: [] }), validated: async () => true },
    s,
  );
  assert.equal(r, 'waiting');
  assert.ok(!s.resolved);
});
