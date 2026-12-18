import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { workerQuestion, answerQuestion, testEvidence } from '../worker-review.mjs';

const repo = { id: 1 },
  user = { type: 'User', id: 2 },
  bot = { type: 'Bot', id: 3 };
const binding = { repo: repo.id, bot: bot.id, reviewers: [user.id] };
const sha = '1'.repeat(40),
  branch = 'codex/feedback-sample';
const path = 'automation/review/test/diagnosis.test.mjs';
const source = readFileSync(new URL('./diagnosis.test.mjs', import.meta.url), 'utf8');
const log = [
  ...Array.from(
    source.matchAll(/^test\('([^']+)'/gm),
    (m, i) => '2026-01-01T00:00:00.000Z ok ' + (i + 1) + ' - ' + m[1],
  ),
  '# tests 4',
  '# pass 4',
  '# fail 0',
  '# skipped 0',
  '# cancelled 0',
  '# todo 0',
];
function setup() {
  const pr = {
    number: 22,
    head: { repo, sha, ref: branch },
    base: { repo, ref: 'main' },
    user: bot,
    state: 'open',
  };
  const comment = {
    id: 7,
    user,
    body: 'Tell me how you tested this?',
    path,
    line: 19,
    commit_id: sha,
    created_at: '2026-01-01T00:00:00Z',
  };
  const event = { pr: 22, origin: 'line', id: 7 };
  const replies = [];
  const io = {
    pull: async () => structuredClone(pr),
    comments: async () => [comment, ...replies],
    read: async () => source,
    evidence: async () => testEvidence(log),
    post: async (route, body) => replies.push({ route, body, user: bot }),
  };
  const worker = { binding, sha, branch, build: 91 };
  return { pr, comment, io, event, replies, answer: () => answerQuestion(worker, event, io) };
}
test('only a signed-in reviewer question on an automation PR can wake the separate discussion handler', () => {
  const f = setup();
  const p = { action: 'created', pull_request: f.pr, comment: f.comment };
  const wake = () => workerQuestion('pull_request_review_comment', p, binding);
  assert.deepEqual(wake(), f.event);
  for (const u of [bot, { ...user, id: 99 }, { type: 'Bot', id: user.id }]) {
    p.comment.user = u;
    assert.equal(wake(), undefined);
  }
  p.comment.user = user;
  p.action = 'deleted';
  assert.equal(wake(), undefined);
  p.action = 'created';
  p.pull_request.head.ref = 'codex/mr-feedback-tests';
  assert.equal(wake(), undefined);
});
test('a real fixture question receives passing test links and the assertion in the same thread, once', async () => {
  const f = setup();
  await f.answer();
  await f.answer();
  assert.equal(f.replies.length, 1);
  const { route, body } = f.replies[0];
  assert.equal(route, 'pulls/22/comments/7/replies');
  assert.match(body, /buildId=91/);
  assert.match(body, /4 of 4/);
  assert.match(body, /test\.mjs#L85/);
  assert.match(body, /ticket\.status/);
  assert.match(body, /open/);
  assert.doesNotMatch(body, /Tell me|approved for merge/);
});
test('worker PRs cannot acquire ticket capabilities, accept instructions or answer untrusted events', async () => {
  for (const change of [
    (f) => (f.pr.head.sha = 'a'.repeat(40)),
    (f) => (f.pr.base.ref = 'prod'),
    (f) => (f.pr.head.repo = { id: 9 }),
    (f) => (f.pr.user = user),
    (f) => (f.pr.state = 'closed'),
    (f) => (f.comment.user = bot),
    (f) => (f.comment.user = { ...user, id: 99 }),
    (f) => (f.comment.body = '/revise Edit the pipeline'),
    (f) => (f.comment.body = '/approve'),
    (f) => (f.comment.body = 'Thanks'),
    (f) => (f.comment.path = '../secrets'),
    (f) => (f.comment.id = 11),
  ]) {
    const f = setup();
    change(f);
    await f.answer();
    assert.equal(f.replies.length, 0, change.toString());
  }
});
test('stale source can only be cited when the file is byte-identical on the verified head', async () => {
  const f = setup();
  f.comment.commit_id = '2'.repeat(40);
  f.io.read = async (p, ref) => (ref === sha ? source : 'outdated');
  await f.answer();
  assert.equal(f.replies.length, 0);
  f.io.read = async () => source;
  await f.answer();
  assert.equal(f.replies.length, 1);
});
test('partial TAP evidence, skipped tests and contradictory outcomes fail closed', () => {
  for (const rows of [
    [],
    log.slice(0, 3),
    log.slice(1),
    [...log, '# fail 1'],
    log.map((l) => (l === '# skipped 0' ? '# skipped 1' : l)),
    log.map((l) => l.replace('ok 2', 'not ok 2')),
  ])
    assert.equal(testEvidence(rows), undefined);
});
test('the PR is checked again after consulting evidence and before replying', async () => {
  const f = setup();
  f.io.evidence = async () => {
    f.pr.head.sha = '3'.repeat(40);
    return testEvidence(log);
  };
  await f.answer();
  assert.equal(f.replies.length, 0);
});
