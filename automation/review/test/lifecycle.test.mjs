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
      merged_by: human,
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
  await f.step();
  assert.ok(f.effects.includes('merge'));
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
