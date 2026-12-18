import test from 'node:test';
import assert from 'node:assert/strict';
import { before, verify, validProof, linked, replayTask } from '../replay-gate.mjs';
import { planFor } from '../replay-plan.mjs';
import { advance, links } from '../engine.mjs';

const old = 'a'.repeat(40),
  sha = 'b'.repeat(40),
  runner = 'c'.repeat(40);
const pins = { branch: 'refs/heads/codex/mr-feedback-tests', replay: runner };
const report = {
  key: 'a'.repeat(64),
  group: 'f'.repeat(64),
  scenario: 'discover',
  journey: 'both_please',
  symptom: 'both_please',
  finding: 'lost_context',
  action: 'fix',
};
const state = () => ({ report, binding: {}, board: 7 });
const create = () => {
  const runs = [];
  const io = {
    pins,
    save: async () => {},
    currentRevision: async () => old,
    plan: async () => planFor(report),
    launch: async (params) => {
      const id = runs.length + 1;
      runs.push({
        id,
        sourceBranch: pins.branch,
        sourceVersion: runner,
        definition: { id: 3 },
        repository: { id: 'pushpsood/OneHookUXEnhancement' },
        templateParameters: params,
        status: 'inProgress',
        reason: 'manual',
      });
      return { id };
    },
    get: async (id) => runs[id - 1],
    confirmed: async (build, task, digest) =>
      task === replayTask && digest === build.templateParameters.digest,
  };
  return { io, runs, finish: () => Object.assign(runs.at(-1), { status: 'completed', result: 'succeeded' }) };
};
test('reproduce first, freeze the plan, then accept one exact successful run on the merged revision', async () => {
  const { io, runs, finish } = create(),
    s = state();
  assert.equal(await verify(s, sha, io), false);
  assert.equal(await before(s, io), null);
  assert.equal(await before(s, io), null);
  assert.equal(runs.length, 1);
  assert.ok(links(s).includes('run-1'));
  finish();
  assert.equal(await before(s, io), true);
  assert.equal(await verify(s, old, io), false);
  assert.equal(await verify(s, sha, io), null);
  assert.ok(links(s).includes('run-2'));
  assert.equal(await verify(s, sha, io), null);
  assert.equal(runs.length, 2);
  assert.equal(runs[0].templateParameters.script, runs[1].templateParameters.script);
  assert.equal(runs[0].templateParameters.mode, 'reproduce');
  assert.equal(runs[1].templateParameters.mode, 'verify');
  finish();
  const actual = await verify(s, sha, io);
  assert.equal(actual.run, 2);
  const proof = { revision: sha, release: 763, replay: actual };
  assert.ok(validProof(s, proof));
  assert.equal(validProof(s, { ...proof, clients: 2, replay: undefined }), false);
  assert.equal(validProof(s, { ...proof, revision: old }), false);
  assert.equal(validProof({ ...s, report: { ...report, key: 'b'.repeat(64) } }, proof), false);
  s.plan.turns[0].message += ' changed';
  assert.equal(validProof(s, proof), false);
  assert.equal(await verify(s, sha, io), false);
});
test('wrong ticket, script, runner, phase, repo, status and missing replay step all keep tickets open', async () => {
  const { io, runs, finish } = create(),
    s = state();
  await before(s, io);
  finish();
  await before(s, io);
  await verify(s, sha, io);
  finish();
  for (const patch of [
    { id: 1 },
    { sourceVersion: sha },
    { deleted: true },
    { reason: 'pullRequest' },
    { result: 'failed' },
    { result: 'canceled' },
    { sourceBranch: 'refs/heads/main' },
    { definition: { id: 4 } },
    { repository: { id: 'fork' } },
    ...['ticket', 'script', 'mode', 'revision', 'digest'].map((k) => ({
      templateParameters: { ...runs[1].templateParameters, [k]: 'different' },
    })),
  ]) {
    assert.equal(await verify(s, sha, { ...io, get: async () => ({ ...runs[1], ...patch }) }), false);
  }
  assert.equal(await verify(s, sha, { ...io, confirmed: async () => false }), false);
});
test('a duplicate must earn its own gamma replay even when its parent has already passed', async () => {
  const { io, finish, runs } = create(),
    parent = state();
  await before(parent, io);
  finish();
  await before(parent, io);
  await verify(parent, sha, io);
  finish();
  const replay = await verify(parent, sha, io);
  Object.assign(parent, { resolved: true, release: 4, merge: sha, replay, binding: { pr: 17 } });
  const s = { ...state(), report: { ...report, key: 'b'.repeat(64) } };
  const actions = [];
  const api = {
    valid: async () => true,
    board: async () => {},
    reflect: async () => true,
    save: async () => {},
    related: async () => parent,
    replayDuplicate: async (p) => linked(s, p, io),
    resolveDuplicate: async (p) => {
      assert.ok(validProof(s, p));
      actions.push('resolved');
      return true;
    },
  };
  await advance(s, api);
  assert.deepEqual(actions, []);
  assert.equal(runs.length, 3);
  assert.equal(runs[2].templateParameters.ticket, s.report.key);
  finish();
  await advance(s, api);
  assert.deepEqual(actions, ['resolved']);
  assert.equal(s.replay.run, 3);
  assert.deepEqual(links(s), ['run-3'], 'never overwrite the original PR or merge event indexes');
});
test('private, ambiguous, external or ungrounded tickets cannot fall back to a generic conversation', async () => {
  for (const extra of [
    { connected: true },
    { action: 'handoff' },
    { scenario: 'files' },
    { journey: 'discover', symptom: 'lost_choice' },
  ])
    assert.equal(await planFor({ ...report, ...extra }), undefined);
  const s = state();
  const { io, runs } = create();
  assert.equal(await before(s, { ...io, plan: async () => undefined }), false);
  assert.equal(runs.length, 0);
});

test('replay planner sees only approved synthetic constraints and has to check them at the affected turn', async () => {
  const { approvedDiagnosis } = await import('../cases.mjs');
  const plan = {
    depth: 'standard',
    cause: 'routing',
    module: 'dates',
    focus: 'datePlan',
    checks: ['honor_filters'],
    timeline: [
      { intent: 'start', result: 'answered' },
      { intent: 'refine', result: 'lost_context' },
    ],
    slots: [['vegetarian', 'city', 'budget_limit'], ['indoors']],
  };
  const c = {
    ...report,
    scenario: 'datePlan',
    journey: 'datePlan',
    symptom: 'follow_up',
    diagnosis: approvedDiagnosis(plan),
    note: 'private text',
  };
  assert.equal(approvedDiagnosis({ ...plan, slots: [['private text'], []] }), undefined);
  const turns = [
    { message: 'Plan a vegetarian date in Pune under 2000', expect: [{ kind: 'datePlan' }] },
    {
      message: 'Indoors',
      expect: [
        { context: true },
        { includes: 'vegetarian' },
        { includes: 'Pune' },
        { includes: '2000' },
        { includes: 'indoors' },
      ],
    },
  ];
  const planner = (script) => async (_url, _scope, _method, body) => {
    assert.doesNotMatch(JSON.stringify(body), /private text/);
    assert.deepEqual(JSON.parse(body.messages[1].content).syntheticConstraints, [
      ['vegetarian', 'Pune', '2000'],
      ['indoors'],
    ]);
    return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(script) } }] };
  };
  assert.deepEqual(await planFor(c, planner({ turns })), { turns });
  for (const script of [
    { turns: turns.slice(1) },
    { turns: [turns[0], { ...turns[1], expect: [{ kind: 'datePlan' }] }] },
    { turns: [turns[0], { ...turns[1], expect: turns[1].expect.filter((r) => r.includes !== '2000') }] },
  ])
    assert.equal(await planFor(c, planner(script)), undefined);
});
