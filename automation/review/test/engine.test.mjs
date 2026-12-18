import { test } from 'node:test';
import assert from 'node:assert/strict';
import { advance, initial, links } from '../engine.mjs';
import { boards } from '../board.mjs';
import { readReport } from '../cases.mjs';

const cfg = { binding: { pr: 15, repo: 1326883329, bot: 370386274, reviewers: [6] } };
const report = (char = 'a', components = ['mr']) => {
  const id = char.repeat(43);
  return readReport('feedback/' + 'x'.repeat(43) + '/' + id + '.json', {
    version: 1,
    helpful: false,
    ticket: {
      id,
      source: 'Mr OneHook',
      stage: 'gamma',
      at: '2026-12-18T00:00:00.000Z',
      status: 'open',
      helpful: false,
      scenario: 'discover',
      finding: 'lost_context',
      engineering: { action: 'fix', components, symptom: 'follow_up', signature: 'same' },
    },
  });
};
const sha = 'a'.repeat(40),
  base = 'b'.repeat(40),
  merge = 'c'.repeat(40);

test('two new reports enroll without a PR number and no work can select another project', () => {
  const a = initial(report(), cfg),
    b = initial(report('b'), cfg);
  assert.equal(a.binding.pr, undefined);
  assert.notEqual(a.binding.operation, b.binding.operation);
  assert.notEqual(a.binding.branch, b.binding.branch);
  assert.equal(a.report.group, b.report.group);
  assert.throws(() => initial(report(), { binding: { ...cfg.binding, repo: 5 } }));
  assert.deepEqual(links({ ...a, head: sha, proofRun: 7 }), ['sha-' + sha, 'run-7']);
});

test('external ownership publishes status once with no GitHub token and no code', async () => {
  const s = initial(report('k', ['ios', 'android', 'backend']), cfg);
  const observed = [];
  const api = {
    valid: async () => true,
    save: async () => {},
    board: async () => {
      s.board = 7;
    },
    reflect: async () => {
      observed.push(s.last);
      return true;
    },
  };
  await advance(s, api);
  await advance(s, api);
  assert.deepEqual(observed, ['handoff']);
  assert.ok(s.finished && !s.resolved && !s.head);
  assert.match(s.report.scope, /iOS.*Android.*backend/);
});

test('one chargeable investigation for matching evidence, plus explicit supersession for corrected ratings', async () => {
  const s = initial(report(), cfg);
  const api = {
    valid: async () => true,
    save: async () => {},
    board: async () => {
      s.board = 15;
    },
    reflect: async () => true,
    related: async () => ({ board: 14 }),
  };
  await advance(s, api);
  assert.equal(s.related, 14);
  assert.equal(s.last, 'related');
  assert.ok(!s.resolved);
  await advance(s, { ...api, valid: async () => false });
  assert.equal(s.last, 'superseded');
});

test('event chain from first dispatch through human approval, deployment, verification and one email', async () => {
  const c = report(),
    s = initial(c, cfg),
    b = s.binding;
  let proof = null,
    reviewed = false,
    merged = false,
    deployed = false,
    replayed = false;
  const actions = [];
  const api = {
    save: async () => {},
    board: async () => {
      s.board = 11;
    },
    related: async () => undefined,
    reflect: async () => true,
    valid: async () => true,
    adapters: async () => ({
      binding: b,
      save: async () => {},
      propose: async () => {
        b.base = base;
        actions.push('candidate');
        return sha;
      },
      prove: async () => proof,
      open: async () => {
        actions.push('PR');
        return 27;
      },
      snapshot: async () => ({
        pr: {
          number: 27,
          user: { type: 'Bot', id: b.bot },
          state: merged ? 'closed' : 'open',
          merged,
          merged_by: merged ? { type: 'User', id: 48652538 } : null,
          merge_commit_sha: merge,
          base: { ref: 'main', repo: { id: b.repo }, sha: base },
          head: { ref: b.branch, repo: { id: b.repo }, sha },
        },
        reviews: reviewed
          ? [{ id: 2, user: { type: 'User', id: 6 }, commit_id: sha, state: 'APPROVED' }]
          : [],
      }),
      validated: async () => true,
      merge: async () => assert.fail('Worker cannot merge'),
      released: async () => deployed && 31,
      baseline: async () => true,
      replay: async () => replayed ? {run:32} : null,
      current: async (x) => x === merge,
      resolve: async (p) => {
        assert.deepEqual(p, { revision: merge, release: 31, replay: {run:32} });
        actions.push('resolve');
        return true;
      },
      notify: async () => {
        actions.push('email');
        return true;
      },
    }),
  };
  await advance(s, api);
  await advance(s, api);
  assert.deepEqual(actions, ['candidate']);
  proof = 19;
  await advance(s, api);
  await advance(s, api);
  assert.equal(s.last, 'waiting');
  assert.deepEqual(actions, ['candidate', 'PR']);
  reviewed = true;
  await advance(s, api);
  assert.equal(s.last, 'waiting for human merge');
  merged = true;
  await advance(s, api);
  assert.equal(s.last, 'awaiting gamma verification');
  deployed = true;
  await advance(s, api);
  assert.equal(s.last, 'awaiting gamma replay');
  replayed = true;
  await advance(s, api);
  await advance(s, api);
  assert.deepEqual(actions, ['candidate', 'PR', 'resolve', 'email']);
});

test('replay after a lost Boards reply finds the same private work item', async () => {
  let creates = 0,
    updates = 0;
  const c = report(),
    s = initial(c, cfg);
  const fields = {
    'System.AreaPath': 'OneHook\\Mr OneHook Feedback',
    'System.Title': '[MR-' + c.key.slice(0, 20) + ']',
  };
  const api = boards(async (path, method, body) => {
    if (path === 'wit/wiql') return { workItems: creates ? [{ id: 92 }] : [] };
    if (path === 'wit/workitems/$Issue') {
      assert.equal(body.find((op) => op.path === '/fields/System.State').value, 'To Do');
      creates++;
      throw Error('Connection lost');
    }
    if (!method) return { rev: 1, fields };
    assert.equal(method, 'PATCH');
    assert.equal(body[0].op, 'test');
    updates++;
  });
  await assert.rejects(api(c, s, async () => {}));
  await api(c, s, async () => {});
  await api(c, s, async () => {});
  assert.equal(s.board, 92);
  assert.equal(creates, 1);
  assert.equal(updates, 1);
});
