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

test('failed proof distinguishes an invalid reproduction from a broken candidate before escalation', async () => {
  const s = { binding: {}, head: 'b'.repeat(40), proving: 'b'.repeat(40), proofRun: 8 };
  for (const red of [true, false]) {
    const outcome = await prepare(snapshot(), s, {
      prove: async () => false,
      failedAssertion: async () => red,
    });
    assert.equal(outcome, red ? 'candidate failed' : 'regression unproven');
    assert.ok(!s.binding.pr);
  }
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

test('an inconclusive diagnosis can collect synthetic evidence without authority to propose code', async () => {
  const { advance, initial, reopenEvidence } = await import('../engine.mjs');
  const { planFor } = await import('../replay-plan.mjs');
  const req = { components: ['mr'], action: 'investigate', symptom: 'both_please' };
  const c = snapshot({ engineering: req });
  assert.equal(c.action, 'investigate');
  assert.equal(c.replayOnly, true);
  for (const other of [
    { scope: 'connection' },
    { helpful: true },
    { finding: 'unsafe' },
    { finding: 'other' },
    { scenario: 'memory' },
    { engineering: { ...req, components: ['unknown'] } },
    { engineering: { ...req, components: ['mr', 'web'] } },
    { engineering: { ...req, symptom: 'access' } },
    { engineering: { ...req, symptom: 'privacy' } },
  ])
    assert.ok(!snapshot({ engineering: req, ...other })?.replayOnly);
  const original = (await planFor(c)).turns;
  const guided = (await planFor(c, undefined, { cycle: 2, guidance: { focus: 'reproduction' } })).turns;
  assert.equal(original.length, 4);
  assert.notEqual(original[0].message, guided[0].message);
  assert.deepEqual(
    original.map((t) => t.expect),
    guided.map((t) => t.expect),
  );
  assert.deepEqual(original.at(-1), guided.at(-1));
  const s = initial(structuredClone(c), {
    binding: { repo: 1326883329, bot: 370386274, reviewers: ['human'] },
  });
  delete s.report.replayOnly;
  Object.assign(s, { board: 2, finished: true, last: 'investigate' });
  assert.equal(reopenEvidence(s, { ...c, key: 'unrelated' }), false);
  assert.ok(reopenEvidence(s, c));
  let command,
    result = false;
  const api = {
    save: async () => {},
    board: async () => {},
    valid: async () => true,
    reflect: async () => true,
    guidance: async () => command,
    adapters: async () => assert.fail('repository credentials requested'),
    evidence: () => ({ save: async () => {}, baseline: async () => result }),
  };
  await advance(s, api);
  assert.equal(s.last, 'paused');
  const projection = ticketUpdate(row, c, s).ticket;
  assert.ok(projection.engineering.replayOnly && projection.engineering.investigation.canResume);
  command = { caseKey: c.key, cycle: 1, focus: 'state', expectation: 'continue_task' };
  result = true;
  await advance(s, api);
  assert.equal(s.last, 'paused');
  assert.equal(s.investigation.cycle, 2);
  assert.equal(s.investigation.reason, 'confirmed');
  assert.equal(ticketUpdate(row, c, s).ticket.engineering.investigation.canResume, false);
  assert.equal(s.head, undefined);
  assert.equal(s.resolved, undefined);
  assert.equal(reopenEvidence(s, c), false);
});

test('a thumbs-up cannot start a work item even with an unexpected historical classification',()=>{
  assert.equal(readReport(ref,{...row,helpful:true,ticket:{...row.ticket,helpful:true}}),undefined);
});

test('carry six sanitized steps into a bounded replay and refuse longer plans', () => {
  const timeline = Array.from({length: 6}, () => ({intent: 'start', result: 'answered'}));
  const read = () => snapshot({engineering: {...row.ticket.engineering, diagnosis: {
    depth: 'standard', cause: 'prompt', focus: 'discover', module: 'discover', checks: ['grounding'], timeline,
  }}});
  assert.equal(read()?.diagnosis?.timeline.length, 6);
  timeline.push(timeline[0]);
  assert.equal(read()?.diagnosis, undefined);
});
