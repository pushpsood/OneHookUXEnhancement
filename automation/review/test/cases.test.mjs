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

test('retry only a confirmed failing base, at most twice, with a new branch and fresh proof', async () => {
  const c = snapshot();
  const binding = { branch: 'codex/mr-feedback-abc', base: 'a'.repeat(40) };
  const head = 'b'.repeat(40);
  const s = { head, binding, proposal: head, proofRun: 7, proving: head };
  let red = false,
    attempts = 0;
  const io = {
    prove: async (sha) => (sha === s.proving ? false : null),
    failedAssertion: async () => red,
    propose: async () => {
      assert.equal(s.proposal, undefined);
      assert.equal(s.original, head);
      assert.equal(s.proofRun, undefined);
      return String(++attempts).repeat(40);
    },
    save: async () => {},
  };
  assert.equal(await prepare(c, s, io), 'unconfirmed');
  red = true;
  for (let i = 1; i <= 2; i++) {
    assert.equal(await prepare(c, s, io), 'reproducing');
    assert.equal(s.binding.branch, 'codex/mr-feedback-abc-retry-' + i);
    assert.equal(s.head, String(i).repeat(40));
    s.proving = s.head;
    s.proofRun = 7 + i;
  }
  assert.equal(await prepare(c, s, io), 'unconfirmed');
  assert.equal(attempts, 2);
  assert.ok(!s.binding.pr);
});

test('a second proposal cannot rewrite a failing regression or move to an untested base', async () => {
  const { repository } = await import('../repository.mjs');
  const c = snapshot({ engineering: { components: ['mr'], action: 'fix', symptom: 'follow_up' } });
  const base = 'a'.repeat(40),
    original = 'b'.repeat(40),
    next = 'd'.repeat(40);
  const state = {
    binding: { base, branch: 'codex/example-retry-1' },
    original,
    failed: { head: original, run: 1 },
  };
  const path = 'backend/src/agent/discover.ts';
  const real = "test('original', () => assert.equal(1,2));";
  const src = 'const result = tooStrict;';
  let current = next,
    saved;
  const gh = async (p, method, body) => {
    if (p === 'commits/main') return { sha: current };
    if (p.startsWith('contents/')) {
      const text = p.includes('__tests__') ? real : p.endsWith(original) ? 'const result = stillWrong;' : src;
      return {
        type: 'file',
        encoding: 'base64',
        size: text.length,
        content: Buffer.from(text).toString('base64'),
      };
    }
    if (p === 'git/commits/' + base) return { tree: { sha: base } };
    if (p === 'git/trees') {
      saved = body.tree;
      return { sha: next };
    }
    if (p === 'git/commits') return { sha: next };
    if (p.startsWith('git/matching-refs')) return [];
    assert.equal(p, 'git/refs');
    assert.equal(body.sha, next);
  };
  const azure = async () => ({
    choices: [
      {
        message: {
          content: JSON.stringify({
            edits: [{ path, before: 'tooStrict', after: 'corrected' }],
            test: "test('weakened',()=>assert.ok(true));",
          }),
        },
      },
    ],
  });
  const repo = repository(
    gh,
    azure,
    state,
    async () => {},
    async () => true,
  );
  assert.equal(await repo.propose(c), undefined);
  current = base;
  assert.equal(await repo.propose(c), next);
  assert.equal(saved.find((x) => x.path.includes('__tests__')).content, real);
});

test('retry supplies the fixed selection test and changed lines without resending large modules', async () => {
  const { repository } = await import('../repository.mjs');
  const c = snapshot();
  const base = 'a'.repeat(40),
    old = 'b'.repeat(40);
  const s = { binding: { base }, original: old, failed: { head: old, run: 1 } };
  const source = 'unchanged\n'.repeat(900);
  const gh = async (p) => {
    if (p === 'commits/main') return { sha: base };
    const content = p.includes('__tests__')
      ? 'immutable test'
      : source + (p.endsWith(old) ? 'incorrect' : 'original');
    return {
      type: 'file',
      encoding: 'base64',
      size: content.length,
      content: Buffer.from(content).toString('base64'),
    };
  };
  let request;
  const azure = async (_url, _scope, _method, body) => {
    request = JSON.parse(body.messages[1].content);
    return { choices: [{ message: { content: '{"edits":[]}' } }] };
  };
  const io = repository(
    gh,
    azure,
    s,
    async () => {},
    async () => true,
  );
  assert.equal(await io.propose(c), undefined);
  assert.deepEqual(Object.keys(request.files), ['backend/src/agent/discover.ts']);
  assert.equal(request.regression, 'immutable test');
  assert.ok(Object.values(request.failedAttempt).every((x) => x === 'incorrect'));
});

test('developer status links to the actual build, separates pending from failed, and preserves privacy', () => {
  const c = snapshot();
  const s = { last: 'validation pending', binding: { pr: 17 }, validationRun: 65, proof: 64 };
  const board = boardFields(c, s);
  assert.match(board['System.Title'], /Validation pending/);
  assert.doesNotMatch(board['System.Title'], /failed/);
  assert.match(board['System.Description'], /OneHookUXEnhancement\/pull\/17/);
  assert.match(board['System.Description'], /buildId=65/);
  assert.match(board['System.Description'], /buildId=64/);
  assert.doesNotMatch(board['System.Description'], /private text|BBBBBBBBB/);
  assert.match(ticketUpdate(row, c, { ...s, last: 'validation failed' }).ticket.review, /Validation failed/);
});

test('client controls need an owner, and each concrete defect has a specific reproduction', () => {
  for (const [symptom, check] of [
    ['control_crash', /crash trace/],
    ['keyboard_overlap', /software keyboard/],
    ['control_clipped', /larger text/],
  ]) {
    const c = snapshot({ engineering: { action: 'fix', components: ['ios'], symptom } });
    assert.equal(c.action, 'handoff');
    assert.match(c.repro, check);
    assert.equal(
      snapshot({ engineering: { action: 'fix', components: ['mr'], symptom } }).action,
      'investigate',
    );
  }
});
