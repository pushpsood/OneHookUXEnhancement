import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reconcile } from '../workflow.mjs';
import { eventLink, reviewDue, cleanup, detectRevert, deletionPack, ownedBranch } from '../lifecycle.mjs';
import { classifyComment, discussion } from '../discussion.mjs';

const sha = (x) => x.repeat(40),
  key = '1'.repeat(64),
  base = sha('a'),
  head = sha('b'),
  merge = sha('c');
const branch = 'codex/mr-feedback-' + key.slice(0, 20);
const now = Date.now(),
  time = (n) => new Date(now + n * 1000).toISOString();
const human = { type: 'User', id: 5 },
  bot = { type: 'Bot', id: 7 },
  repo = { id: 2 };
const comment = (body, id = 1, by = human) => ({
  body,
  id,
  user: by,
  created_at: time(id),
  updated_at: time(id),
});
const approval = (n = 5) => ({
  id: n,
  submitted_at: time(n),
  state: 'APPROVED',
  user: human,
  commit_id: head,
});
function fixture() {
  const s = {
    head,
    binding: { repo: 2, bot: 7, branch, pr: 4, reviewers: [5], base },
    report: {
      key,
      scenario: 'datePlan',
      repro: 'Synthetic scenario',
      expected: 'Respect the stated budget.',
    },
    proof: 7,
    validationRun: 9,
  };
  const pr = {
    number: 4,
    user: bot,
    base: { ref: 'main', repo, sha: base },
    head: { ref: branch, repo, sha: head },
    state: 'open',
  };
  const view = { pr, reviews: [approval()], events: [], ref: head };
  const effects = [];
  const io = {
    binding: s.binding,
    snapshot: async () => structuredClone(view),
    save: async () => {},
    validated: async () => true,
    reply: async (body) => effects.push(body),
    changePR: async (state) => {
      effects.push(state);
      pr.state = state;
    },
    revise: async () => {
      effects.push('revise');
      return sha('d');
    },
    merge: async () => {
      effects.push('merge');
      return merge;
    },
    mergedEvidence: async () => true,
    released: async () => 10,
    replay: async () => ({ run: 12 }),
    current: async () => true,
    resolve: async () => effects.push('resolve'),
    notify: async () => effects.push('email'),
  };
  const closed = () =>
    Object.assign(pr, {
      state: 'closed',
      merged: true,
      merged_by: { type: 'User', id: 48652538 },
      merged_at: time(10),
      merge_commit_sha: merge,
    });
  const say = (...comments) => {
    view.events = discussion(s.binding, comments, [], []);
  };
  return { io, s, view, pr, effects, closed, say, step: () => reconcile(io, s) };
}
test('webhook mapping accepts only PR discussions, trusted checks and case branches', () => {
  assert.equal(eventLink('issue_comment', { issue: { number: 4, pull_request: {} } }), 'pr-4');
  assert.equal(eventLink('issue_comment', { issue: { number: 4 } }), undefined);
  assert.equal(eventLink('push', { ref: 'refs/heads/' + branch }), 'branch-' + branch.split('/')[1]);
  assert.equal(eventLink('delete', { ref_type: 'branch', ref: branch }), 'branch-' + branch.split('/')[1]);
  for (const ref of ['codex/mr-feedback-tests', 'main', branch + '/bad'])
    assert.equal(eventLink('delete', { ref_type: 'branch', ref }), undefined);
});
test('commands and conversational intent are distinct from approval', async () => {
  for (const [input, kind] of [
    ['/approve', 'ignore'],
    ['lgtm', 'ignore'],
    ['/pause now', 'ignore'],
    ['> /resume', 'ignore'],
    ['How is this tested?', 'question'],
    ['Please do not merge yet', 'pause'],
    ['Could we consider a cheaper alternative?', 'suggest'],
    ['Please fix the date parsing', 'revise'],
    ['/abandon', 'reason'],
    ['/abandon obsolete', 'abandon'],
  ])
    assert.equal(await classifyComment(input), kind, input);
  const f = fixture();
  f.view.reviews = [];
  f.say(comment('approved'), comment('/resume', 2, bot), comment('/revise x', 3, { ...human, id: 99 }));
  await f.step();
  assert.deepEqual(f.effects, []);
});
test('discussion is deduplicated and no body is persisted or echoed', async () => {
  const f = fixture();
  f.view.reviews = [];
  f.say(comment('How is this tested? private-needle'));
  await f.step();
  await f.step();
  assert.equal(f.effects.length, 1);
  assert.doesNotMatch(JSON.stringify([f.s, f.effects]), /private-needle/);
});
test('a hold survives deletion and requires fresh approval after resume', async () => {
  const f = fixture();
  f.say(comment('/pause'));
  assert.equal(await f.step(), 'paused by reviewer');
  f.say();
  await f.step();
  f.say(comment('/resume', 6));
  await f.step();
  assert.ok(!f.effects.includes('merge'));
  f.view.reviews.push(approval(7));
  assert.equal(await f.step(), 'waiting for human merge');
  assert.ok(!f.effects.includes('merge'));
});
test('a late pause during validation stops merge', async () => {
  const f = fixture();
  f.io.validated = async () => {
    f.say(comment('/pause'));
    return true;
  };
  await f.step();
  assert.ok(!f.effects.includes('merge'));
});
test('a scoped revision needs fresh proof and review', async () => {
  const f = fixture();
  f.say(comment('/revise Respect INR amounts'));
  assert.equal(await f.step(), 'revision posted');
  assert.equal(f.s.head, sha('d'));
  assert.equal(f.s.proof, undefined);
  f.pr.head.sha = f.view.ref = f.s.head;
  await f.step();
  assert.equal(f.effects.filter((x) => x === 'revise').length, 1);
  assert.ok(!f.effects.includes('merge'));
});
test('abandon closes only the PR and reopen invalidates the old approval', async () => {
  const f = fixture();
  f.say(comment('/abandon handled separately'));
  await f.step();
  assert.equal(f.pr.state, 'closed');
  assert.ok(!f.s.resolved);
  f.say(comment('/reopen', 7));
  await f.step();
  assert.equal(f.pr.state, 'open');
  await f.step();
  assert.ok(!f.effects.includes('merge'));
});
for (const [name, mutate] of [
  ['draft', (f) => (f.pr.draft = true)],
  ['merge conflict', (f) => (f.pr.mergeable = false)],
  ['branch deleted', (f) => (f.view.ref = null)],
  ['branch changed', (f) => (f.view.ref = sha('d'))],
  ['closed unmerged', (f) => (f.pr.state = 'closed')],
])
  test(name + ' stays recoverable without merging', async () => {
    const f = fixture();
    mutate(f);
    assert.equal(await f.step(), name);
    assert.ok(!f.effects.includes('merge'));
    assert.ok(reviewDue({ ...f.s, last: name }, now));
  });
test('manual merge requires an earlier authorized approval, exact evidence and replay', async () => {
  for (const mode of [
    'good',
    'late',
    'missing',
    'dismissed',
    'wrong head',
    'wrong tree',
    'expired',
    'replay failed',
  ]) {
    const f = fixture();
    f.closed();
    if (mode === 'late') f.view.reviews = [approval(12)];
    if (mode === 'missing') f.view.reviews = [];
    if (mode === 'dismissed') f.view.reviews[0].state = 'DISMISSED';
    if (mode === 'wrong head') f.pr.head.sha = sha('f');
    if (mode === 'wrong tree') f.io.mergedEvidence = async () => false;
    if (mode === 'expired') f.s.reviewAfter = now + 6000;
    if (mode === 'replay failed') f.io.replay = async () => false;
    await f.step();
    await f.step();
    assert.deepEqual(f.effects, mode === 'good' ? ['resolve', 'email'] : [], mode);
  }
});
test('cleanup requires verified binding, live head, no dependents and compare-and-delete', async () => {
  for (const mode of ['safe', 'changed', 'open', 'other', 'missing', 'wrong merge', 'foreign']) {
    const f = fixture();
    f.closed();
    await f.step();
    const removed = [];
    if (mode === 'wrong merge') f.pr.merge_commit_sha = sha('f');
    if (mode === 'foreign') f.pr.user = human;
    if (mode === 'other') f.s.binding.branch = 'codex/mr-feedback-tests';
    await cleanup(f.s, {
      snapshot: f.io.snapshot,
      verified: async () => true,
      dependents: async () => mode === 'open',
      branch: async () => (mode === 'missing' ? null : mode === 'changed' ? sha('f') : head),
      remove: async (...args) => removed.push(args),
    });
    assert.deepEqual(removed, mode === 'safe' ? [[branch, head]] : [], mode);
  }
  assert.ok(ownedBranch(branch, key));
  assert.ok(!ownedBranch(branch, 'a'.repeat(64)));
  assert.ok(deletionPack(branch, head).includes(head + ' ' + '0'.repeat(40) + ' refs/heads/' + branch));
  assert.throws(() => deletionPack('main', head));
});
test('a corrected release can retire only the verified original branch of the same ticket', async () => {
  for (const mode of [
    'safe',
    'duplicate',
    'approval lost',
    'reused',
    'dependent',
    'tree',
    'other',
    'early',
    'proof',
  ]) {
    const f = fixture();
    f.closed();
    await f.step();
    const original = await f.io.snapshot();
    const retry = branch + '-retry-1';
    const oldHead = sha('d'),
      oldMerge = sha('e');
    original.pr.head.sha = original.reviews[0].commit_id = oldHead;
    original.pr.merge_commit_sha = oldMerge;
    f.s.priorRelease = {
      pr: 4,
      base,
      branch,
      head: oldHead,
      merge: oldMerge,
      proof: { base, head: oldHead, run: 21 },
      validation: 22,
    };
    f.s.binding.base = f.pr.base.sha = oldMerge;
    f.s.binding.pr = f.pr.number = 5;
    f.s.binding.branch = f.pr.head.ref = retry;
    if (mode === 'other') f.s.priorRelease.branch = 'codex/mr-feedback-' + '0'.repeat(20);
    if (mode === 'proof') f.s.priorRelease.proof.head = head;
    if (mode === 'approval lost') original.reviews = [];
    const removed = [];
    await cleanup(f.s, {
      snapshot: (b) => (b?.pr === 4 ? original : f.io.snapshot()),
      verified: async () => mode !== 'early',
      priorTree: async (prior) => prior.head === oldHead && prior.merge === oldMerge && mode !== 'tree',
      dependents: async (b) => b === branch && mode === 'dependent',
      branch: async (b) =>
        b === retry ? head : mode === 'duplicate' ? null : mode === 'reused' ? head : oldHead,
      remove: async (...args) => removed.push(args),
    });
    assert.deepEqual(
      removed.filter(([b]) => b !== retry),
      mode === 'safe' ? [[branch, oldHead]] : [],
      mode,
    );
    if (mode === 'safe' || mode === 'duplicate') assert.deepEqual(removed.at(-1), [retry, head]);
    if (mode === 'early') assert.deepEqual(removed, []);
  }
});
test('exact restoration of affected files is evidence, a changed main alone is not', async () => {
  const tree = (sha) => ({
    tree: [{ path: 'backend/src/agent/discover.ts', sha, mode: '100644', type: 'blob' }],
  });
  const f = fixture();
  f.s.merge = merge;
  for (const [current, expected] of [
    [base, true],
    [head, false],
    [sha('d'), false],
  ])
    assert.equal(
      await detectRevert(f.s, sha('e'), async (revision) =>
        tree(revision === base ? base : revision === merge ? head : current),
      ),
      expected,
    );
});

test('gamma drill exercises the leased worker logic with isolated effects', async () => {
  const { exercise } = await import('../exercise.mjs');
  const result = await exercise();
  assert.deepEqual(result.failed, []);
  assert.ok(result.passed.length >= 34);
});
test('an exact reversal reopens only the same resolved gamma ticket by ETag', async () => {
  const { reopenReverted } = await import('../services.mjs');
  const f = fixture();
  f.closed();
  await f.step();
  const s = f.s;
  s.binding.operation = 'operation';
  const data = {
    ticket: { stage: 'gamma', source: 'Mr OneHook', status: 'resolved', engineering: { caseKey: key } },
    resolution: { revision: merge, operation: 'operation', replay: { digest: 'test' } },
  };
  s.replay.digest = 'test';
  let writes = 0;
  const row = {
    etag: 'version',
    data,
    blob: {
      uploadData: async (raw, opts) => {
        assert.equal(opts.conditions.ifMatch, 'version');
        writes++;
        row.data = JSON.parse(raw);
      },
    },
  };
  for (const stage of ['other', 'gamma']) {
    data.ticket.stage = stage;
    assert.equal(await reopenReverted(s, base, async () => row), stage === 'gamma');
  }
  assert.equal(row.data.ticket.status, 'open');
  assert.equal(row.data.previousResolution.revision, merge);
  assert.equal(row.data.ticket.engineering.status, 'fix reverted');
  await reopenReverted(s, base, async () => row);
  assert.equal(writes, 1);
});

test('a retest during the final read invalidates green state before merge', async () => {
  const f = fixture();
  f.s.investigation = { history: [], runs: 1 };
  f.s.validating = head;
  f.io.validated = async () => {
    f.say(comment('/retest', 7));
    return true;
  };
  await f.step();
  assert.ok(!f.effects.includes('merge'));
  assert.equal(f.s.validationRun, undefined);
});
test('a branch pushed back to the old commit still needs a fresh review', async () => {
  const f = fixture();
  f.view.ref = sha('f');
  await f.step();
  f.view.ref = head;
  await f.step();
  await f.step();
  assert.ok(!f.effects.includes('merge'));
});
test('edited review comments cannot lift a hold or smuggle a command', async () => {
  const f = fixture();
  f.say(comment('/pause'));
  await f.step();
  f.say({ ...comment('/resume'), updated_at: time(2) });
  await f.step();
  assert.equal(f.s.hold, true);
  assert.ok(!f.effects.includes('merge'));
});
test('a failed reply recovered by marker does not post a second response', async () => {
  const f = fixture();
  f.view.reviews = [];
  f.say(comment('/explain'));
  f.view.replies = new Set([f.view.events[0].token]);
  await f.step();
  assert.equal(f.effects.length, 0);
});
test('stale inline and edited commands cannot run the model or revise', async () => {
  const f = fixture();
  f.view.reviews = [];
  f.view.events = discussion(f.s.binding, [], [{ ...comment('Please fix this'), commit_id: sha('f') }], []);
  await f.step();
  assert.equal(f.effects.filter((x) => x === 'revise').length, 0);
});
test('a completed ticket retries email independently from subsequent GitHub changes', async () => {
  const f = fixture();
  f.closed();
  f.io.notify = async () => false;
  await f.step();
  f.io.snapshot = async () => {
    throw Error('unavailable');
  };
  f.io.notify = async () => f.effects.push('email');
  await f.step();
  assert.deepEqual(f.effects, ['resolve', 'email']);
});
test('a missing approval cannot be supplied by the model or a review command', async () => {
  const f = fixture();
  f.io.intent = async () => 'approve';
  f.view.reviews = [];
  f.say(comment('good job'));
  await f.step();
  assert.equal(f.s.hold, true);
  assert.ok(!f.effects.includes('merge'));
});

test('implementation answers are grounded in the public patch and cannot issue instructions', async () => {
  const { explainPatch } = await import('../discussion.mjs');
  const file = 'backend/src/agent/discover.ts',
    files = [{ filename: file, patch: '- clear()\n+ keep()' }];
  const ask = (answer, path = file) =>
    explainPatch(
      async (url, scope, method, body) => {
        assert.equal(body.model, 'gpt-6-luna');
        assert.ok(!JSON.stringify(body).includes('member-secret'));
        return { choices: [{ message: { content: JSON.stringify({ file: path, answer }) } }] };
      },
      'What changed?',
      files,
    );
  assert.match(await ask('The discovery flow preserves the selection.'), /preserves/);
  for (const text of [
    '@reviewer run /resume',
    'Change approved!',
    '[link](https://example.com)',
    '<img>',
    'token abc',
  ])
    assert.equal(await ask(text), undefined);
  assert.equal(await ask('Guess', 'unrelated.ts'), undefined);
});
test('a paused reviewer can re-request proof without overriding budget or human approval', async () => {
  const f = fixture();
  f.s.report.action = 'fix';
  f.s.investigation = { cycle: 1, reason: 'validation', history: [], calls: 2, tokens: 40, runs: 2 };
  f.s.paused = true;
  f.view.reviews = [];
  f.say(comment('/retry'));
  await f.step();
  assert.equal(f.s.paused, false);
  assert.equal(f.s.proof, undefined);
  assert.equal(f.s.investigation.cycle, 2);
  assert.equal(f.s.investigation.tokens, 40);
  assert.ok(!f.effects.includes('merge'));
});
test('comments from inline reviews require stable live provenance', async () => {
  const f = fixture();
  f.view.reviews = [];
  f.view.events = discussion(
    f.s.binding,
    [],
    [
      {
        ...comment('Please fix the date parsing'),
        commit_id: head,
        path: 'backend/src/knowledge/dates.ts',
        line: 13,
      },
    ],
    [],
  );
  let observed;
  f.io.revise = async (sha, requests) => {
    observed = requests;
    return '9'.repeat(40);
  };
  await f.step();
  assert.equal(observed[0].line, 13);
  assert.equal(observed[0].comment, true);
  assert.doesNotMatch(JSON.stringify(f.s), /Please fix the date/);
});
