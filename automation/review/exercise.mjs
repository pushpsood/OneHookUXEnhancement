// Gamma-only disaster/recovery drill. The driver has no credentials, network
// methods or real case state. All writes terminate in this per-scenario log.
import { submitFeedbackMerge } from './feedback-merge.mjs';
import { candidateParams, runnerFor } from './candidate-proof.mjs';
import { envelope } from './api-replay.mjs';
import { advance } from './engine.mjs';
import { discussion } from './discussion.mjs';
import { cleanup, detectRevert, reviewDue, schedule } from './lifecycle.mjs';
import { boardFields, ticketUpdate } from './cases.mjs';

export async function exercise() {
  const passed = [],
    failed = [];
  const check = (name, ok) => (ok ? passed : failed).push(name);
  const key = '9'.repeat(64),
    head = '1'.repeat(40),
    base = '2'.repeat(40),
    merged = '3'.repeat(40),
    other = '4'.repeat(40);
  const repo = { id: 1 },
    user = { type: 'User', id: 2 },
    bot = { id: 3, type: 'Bot' };
  const now = Date.now(),
    at = (t) => new Date(now + 1000 * t).toISOString();
  function setup() {
    const report = {
      key,
      scenario: 'discover',
      action: 'fix',
      scope: 'Mr. OneHook',
      expected: 'Preserve choice',
      repro: 'Use a synthetic preference',
      finding: 'lost_context',
    };
    const binding = {
      pr: 20,
      repo: repo.id,
      branch: 'codex/mr-feedback-' + key.slice(0, 20),
      bot: bot.id,
      reviewers: [user.id],
      base,
    };
    const s = { report, binding, head, board: 1, last: 'waiting', proof: 1, validationRun: 2 };
    const pr = {
      number: 20,
      state: 'open',
      user: bot,
      base: { ref: 'main', repo, sha: base },
      head: { ref: binding.branch, repo, sha: head },
    };
    const approve = (n = 1) => ({ id: n, state: 'APPROVED', commit_id: head, submitted_at: at(n), user });
    const v = { events: [], ref: head, pr, reviews: [approve()] };
    const chat = (body, id = 2, author = user) => {
      v.events = discussion(binding, [{ body, id, user: author, created_at: at(id) }], [], []);
    };
    const close = () =>
      Object.assign(pr, {
        state: 'closed',
        merged: true,
        merged_by: { type: 'User', id: 48652538 },
        merged_at: at(20),
        merge_commit_sha: merged,
      });
    const log = [];
    const save = async () => {};
    const io = {
      binding,
      save,
      baseline: async () => true,
      snapshot: async () => structuredClone(v),
      reply: async () => log.push('reply'),
      changePR: async (state) => {
        pr.state = state;
      },
      validated: async () => true,
      revise: async () => {
        log.push('revise');
        return other;
      },
      refresh: async () => other,
      merge: async () => {
        log.push('merge');
        return merged;
      },
      mergedEvidence: async () => true,
      released: async () => 3,
      replay: async () => ({ run: 4 }),
      current: async () => true,
      resolve: async () => log.push('resolve'),
      notify: async () => log.push('email'),
    };
    const step = async () => {
      await advance(s, {
        valid: async () => true,
        save,
        board: async () => {
          s.testBoard = boardFields(report, s)['System.State'];
        },
        reflect: async () => {
          s.testTicket = ticketUpdate({ ticket: {} }, report, s).ticket.engineering.status;
          return true;
        },
        related: async () => undefined,
        adapters: async () => io,
      });
      schedule(s, now);
      return s.last;
    };
    return { s, io, v, pr, approve, chat, close, log, step };
  }
  for (const [name, mutate, status] of [
    ['approval missing', (f) => (f.v.reviews = []), 'waiting'],
    ['approval dismissed', (f) => (f.v.reviews[0].state = 'DISMISSED'), 'waiting'],
    ['old approval', (f) => (f.v.reviews[0].commit_id = other), 'waiting'],
    ['draft', (f) => (f.pr.draft = true), 'draft'],
    ['closed', (f) => (f.pr.state = 'closed'), 'closed unmerged'],
    ['head removed', (f) => (f.v.ref = null), 'branch deleted'],
    ['unknown push', (f) => (f.v.ref = other), 'branch changed'],
    ['conflict', (f) => (f.pr.mergeable = false), 'merge conflict'],
    ['pause', (f) => f.chat('Please do not merge yet'), 'paused by reviewer'],
    ['abandon', (f) => f.chat('/abandon duplicate'), 'abandoned'],
    ['fork', (f) => (f.pr.head.repo = { id: 42 }), 'PR identity changed'],
    [
      'unauthorized merge',
      (f) => {
        f.close();
        f.v.reviews = [];
      },
      'manual merge needs investigation',
    ],
    [
      'late approval',
      (f) => {
        f.close();
        f.v.reviews = [f.approve(21)];
      },
      'manual merge needs investigation',
    ],
    [
      'wrong merge tree',
      (f) => {
        f.close();
        f.io.mergedEvidence = async () => false;
      },
      'merge evidence missing',
    ],
    [
      'deployment missing',
      (f) => {
        f.close();
        f.io.released = async () => false;
      },
      'awaiting gamma verification',
    ],
    [
      'replay pending',
      (f) => {
        f.close();
        f.io.replay = async () => null;
      },
      'awaiting gamma replay',
    ],
    [
      'replay failed',
      (f) => {
        f.close();
        f.io.replay = async () => false;
      },
      'paused',
    ],
    [
      'gamma drift',
      (f) => {
        f.close();
        f.io.current = async () => false;
      },
      'awaiting gamma replay',
    ],
    [
      'ticket replaced',
      (f) => {
        f.close();
        f.io.resolve = async () => false;
      },
      'ticket changed',
    ],
    ['stale main', (f) => (f.pr.base.sha = other), 'revision posted'],
    ['scoped revision', (f) => f.chat('/revise Keep both interests'), 'revision posted'],
    ['change request', (f) => (f.v.reviews[0].state = 'CHANGES_REQUESTED'), 'revision posted'],
    [
      'last second hold',
      (f) =>
        (f.io.validated = async () => {
          f.chat('/pause');
          return true;
        }),
      'paused by reviewer',
    ],
  ]) {
    const f = setup();
    mutate(f);
    check(
      name,
      (await f.step()) === status &&
        f.s.testTicket === status &&
        f.s.testBoard !== 'Done' &&
        !f.log.some((x) => ['merge', 'resolve', 'email'].includes(x)),
    );
  }
  const restored = setup();
  restored.v.ref = other;
  await restored.step();
  restored.v.ref = head;
  await restored.step();
  await restored.step();
  check('restored branch requires another review', !restored.log.includes('merge'));
  const retest = setup();
  retest.s.investigation = { cycle: 1, calls: 0, tokens: 0, runs: 1, history: [] };
  retest.io.validated = async () => {
    retest.chat('/retest', 7);
    return true;
  };
  await retest.step();
  check('late retest', !retest.log.includes('merge') && !retest.s.validationRun);
  const retry = setup();
  retry.v.reviews = [];
  retry.s.investigation = { cycle: 1, calls: 1, tokens: 2, runs: 1, history: [], reason: 'validation' };
  retry.s.paused = true;
  retry.s.finished = true;
  retry.s.last = 'paused';
  retry.chat('/retry');
  await retry.step();
  check(
    'bounded retry',
    !retry.s.paused && retry.s.investigation.cycle === 2 && !retry.log.includes('merge'),
  );
  const stale = setup();
  stale.s.phaseSince = now - 86500000;
  stale.s.phaseHead = head;
  stale.v.reviews = [];
  await stale.step();
  check('review escalation', !!stale.s.reminder?.operation && !stale.log.includes('merge'));
  const writer = setup();
  writer.close();
  writer.pr.merged_by = { type: 'User', id: 7 };
  writer.v.writers = [user.id, 7];
  await writer.step();
  check('writer merge after independent approval', writer.log.join() === 'resolve,email');
  const revoked = setup();
  revoked.close();
  revoked.pr.merged_by = { type: 'User', id: 7 };
  revoked.v.writers = [user.id];
  check('revoked merger', (await revoked.step()) === 'blocked' && !revoked.log.includes('resolve'));
  const noApproval = setup();
  noApproval.close();
  noApproval.v.reviews = [];
  await noApproval.step();
  check('owner override alone cannot resolve a feedback ticket', !noApproval.log.includes('resolve'));
  const q = setup();
  q.v.reviews = [];
  q.chat('/explain');
  await q.step();
  await q.step();
  check('duplicate delivery', q.log.join() === 'reply');
  q.chat('/revise broaden access', 3, { type: 'User', id: 999 });
  await q.step();
  check('untrusted request', q.log.join() === 'reply');
  q.chat('Approved', 4);
  await q.step();
  check('comment cannot approve', !q.log.includes('merge'));
  q.chat('/pause', 5);
  await q.step();
  q.chat('/resume', 6);
  q.v.reviews = [q.approve()];
  await q.step();
  check('resume needs new approval', !q.log.includes('merge'));
  q.v.reviews.push(q.approve(8));
  await q.step();
  check(
    'manual mode still requires human merge with approval',
    q.s.last === 'waiting for human merge' && !q.log.includes('merge'),
  );
  // Exercise the same merge adapter against local in-memory GitHub responses.
  const auto = setup();
  const app = { type: 'Bot', id: 370386274 };
  const target = { id: 1326883329 };
  const state = auto.s;
  const { branch } = state.binding;
  Object.assign(state.binding, { repo: target.id, bot: app.id });
  Object.assign(auto.pr, { user: app, draft: false, merged: false, mergeable: true });
  auto.pr.head.repo = auto.pr.base.repo = target;
  auto.v.writers = [user.id];
  state.plan = {
    turns: [{ message: 'Plan a date', expect: [{ kind: 'datePlan' }, { includes: 'city or town' }] }],
  };
  state.baseline = {
    run: 9,
    ticket: key,
    revision: base,
    digest: envelope(key, base, 'reproduce', state.plan).digest,
  };
  state.proofRun = state.proof;
  state.proving = state.validating = head;
  state.candidateProof = {
    run: state.proof,
    base,
    head,
    digest: candidateParams(state, head).digest,
    runner: runnerFor(state).sha,
  };
  auto.io.mergeFeedback = (view) =>
    submitFeedbackMerge(state, view, {
      save: auto.io.save,
      live: async () => true,
      async gh(path, method, body) {
        if (path === 'git/ref/heads/main')
          return { ref: 'refs/heads/main', object: { type: 'commit', sha: base } };
        if (path === 'git/matching-refs/heads/' + branch)
          return [{ ref: 'refs/heads/' + branch, object: { type: 'commit', sha: head } }];
        if (
          path !== 'pulls/20/merge' ||
          method !== 'PUT' ||
          body.sha !== head ||
          body.merge_method !== 'merge'
        )
          throw Error('Unexpected merge');
        auto.log.push('merge');
        return { merged: true, sha: merged };
      },
    });
  auto.v.reviews = [];
  await auto.step();
  check('agent waits for independent approval', !auto.log.length && state.last === 'waiting');
  auto.v.reviews = [auto.approve()];
  await auto.step();
  await auto.step();
  check('approved feedback merges once and waits for GitHub', auto.log.join() === 'merge' && !state.resolved);
  auto.close();
  auto.pr.merged_by = app;
  await auto.step();
  await auto.step();
  check(
    'agent merge requires release and replay before resolution',
    state.done && state.mergeKind === 'agent' && auto.log.join() === 'merge,resolve,email',
  );
  const a = setup();
  a.chat('/abandon superseded');
  await a.step();
  a.chat('/reopen', 3);
  await a.step();
  check('reopen', a.pr.state === 'open' && !a.log.includes('merge'));
  const m = setup();
  m.close();
  m.io.notify = async () => false;
  await m.step();
  check('lost delivery recovered', !reviewDue(m.s, now) && reviewDue(m.s, now + 360000));
  const liveSnapshot = m.io.snapshot;
  m.io.snapshot = async () => {
    throw Error('GitHub unavailable');
  };
  m.io.notify = async () => m.log.push('email');
  await m.step();
  await m.step();
  check(
    'manual merge and email retry',
    m.log.join() === 'resolve,email' && m.s.testBoard === 'Done' && m.s.mergeKind === 'manual',
  );
  const tidy = {
    snapshot: liveSnapshot,
    verified: async () => true,
    dependents: async () => false,
    branch: async () => other,
    remove: async () => m.log.push('delete'),
  };
  check('branch reuse', (await cleanup(m.s, tidy)) === 'changed' && !m.log.includes('delete'));
  tidy.branch = async () => head;
  m.s.cleanup = await cleanup(m.s, tidy);
  await cleanup(m.s, tidy);
  check('clean once', m.log.join() === 'resolve,email,delete');
  check(
    'source restored',
    await detectRevert(m.s, other, async (revision) => ({
      tree: [
        {
          path: 'backend/src/agent/discover.ts',
          mode: '100644',
          type: 'blob',
          sha: revision === merged ? head : base,
        },
      ],
    })),
  );
  return { passed, failed };
}
