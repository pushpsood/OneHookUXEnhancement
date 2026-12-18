import assert from 'node:assert/strict';
import { test } from 'node:test';
import { advance, links } from '../engine.mjs';
import { reviewSnapshot, repository } from '../repository.mjs';
import { before, verify, validProof } from '../replay-gate.mjs';

// The pull resource lags the reference endpoint for the entire review. In one
// case the worker has already validated the new base. In the other, main really
// changed and even the exact same patch requires another human review.
for (const drift of [false, true]) {
  test(
    drift
      ? 'changed main requires reproof and fresh approval before gamma'
      : 'stale pull metadata alone still permits owner merge after approval',
    async () => {
      const key = '1'.repeat(64),
        old = 'a'.repeat(40),
        main = 'b'.repeat(40);
      const original = 'c'.repeat(40),
        next = 'd'.repeat(40),
        merged = 'e'.repeat(40);
      const branch = 'codex/mr-feedback-' + key.slice(0, 20) + '-retry-1';
      const binding = {
        repo: 1,
        bot: 2,
        reviewers: [3],
        pr: 17,
        branch,
        scenario: 'discover',
        base: drift ? old : main,
      };
      const report = { key, action: 'fix', scenario: 'discover' };
      const s = {
        binding,
        report,
        head: original,
        board: 1,
        proof: 4,
        plan: { turns: [{ message: 'Find someone who likes pottery', expect: [{ topics: ['pottery'] }] }] },
      };
      const entry = (path, sha) => ({ path, mode: '100644', type: 'blob', sha });
      const file = 'backend/src/agent/discover.ts';
      const regression = 'backend/src/__tests__/feedback_' + key.slice(0, 20) + '.test.ts';
      const patch = [entry(regression, 'test'), entry(file, 'edit')];
      const pr = {
        number: 17,
        user: { type: 'Bot', id: 2 },
        state: 'open',
        base: { ref: 'main', sha: old, repo: { id: 1 } },
        head: { ref: branch, sha: original, repo: { id: 1 } },
      };
      let approved,
        validated = original,
        released = false,
        live = false;
      const effects = [];
      async function gh(path, method = 'GET', body) {
        if (path === 'collaborators?per_page=100')
          return [{ id: 3, type: 'User', permissions: { push: true } }];
        if (path === 'pulls/17') return structuredClone(pr);
        if (path === 'pulls/17/reviews?per_page=100')
          return approved ? [{ user: { id: 3, type: 'User' }, state: 'APPROVED', commit_id: approved }] : [];
        if (path === 'git/ref/heads/main')
          return { ref: 'refs/heads/main', object: { type: 'commit', sha: s.merge ?? main } };
        if (path === 'contents/backend/src/feedback/functions.ts?ref=' + main)
          return {
            type: 'file',
            encoding: 'base64',
            content: Buffer.from('/review-events').toString('base64'),
          };
        if (path === 'git/trees/' + original + '?recursive=1') return { tree: patch };
        if ([old, main].some((x) => path === 'git/trees/' + x + '?recursive=1'))
          return { tree: [entry(file, 'original')] };
        if (path === 'commits/main') return { sha: main };
        if (path === 'git/commits/' + main) return { tree: { sha: 'base-tree' } };
        if (path === 'git/trees' && method === 'POST') {
          assert.equal(body.base_tree, 'base-tree');
          assert.deepEqual(
            body.tree.sort((a, b) => a.path.localeCompare(b.path)),
            patch,
          );
          return { sha: 'new-tree' };
        }
        if (path === 'git/commits' && method === 'POST') {
          assert.deepEqual(body.parents, [original, main]);
          return { sha: next };
        }
        if (path === 'git/refs/heads/' + branch && method === 'PATCH') {
          assert.deepEqual(body, { sha: next, force: false });
          pr.head.sha = next;
          return;
        }
        assert.fail('Unexpected GitHub operation ' + method + ' ' + path);
      }
      const save = async () => {};
      const builds = [];
      const runner = {
        save,
        pins: { branch: 'refs/heads/codex/mr-feedback-tests', replay: 'f'.repeat(40) },
        currentRevision: async () => main,
        launch: async (templateParameters) => {
          const build = {
            id: builds.length + 1,
            definition: { id: 3 },
            templateParameters,
            repository: { id: 'pushpsood/OneHookUXEnhancement' },
            sourceBranch: runner.pins.branch,
            sourceVersion: runner.pins.replay,
            status: 'inProgress',
          };
          builds.push(build);
          return build;
        },
        get: async (id) => builds[id - 1],
        confirmed: async (run, task, digest) =>
          task === 'Replay ticket conversation against gamma API' && run.templateParameters.digest === digest,
      };
      const finish = (run) => Object.assign(run, { status: 'completed', result: 'succeeded' });
      assert.equal(await before(s, runner), null);
      finish(builds[0]);
      const io = {
        ...repository(gh, null, s, save, async () => true),
        async refresh(head, base) {
          const sha = await repository(gh, null, s, save, async () => true).refresh(head, base);
          assert.equal(sha, next);
          assert.equal(pr.head.sha, original);
          await gh('git/refs/heads/' + branch, 'PATCH', { sha, force: false });
          return sha;
        },
        binding,
        save,
        baseline: () => before(s, runner),
        snapshot: () => reviewSnapshot(gh, binding),
        validated: async (sha) => sha === validated && binding.base === main,
        merge: async () => assert.fail('Worker cannot merge'),
        released: async (sha) => sha === merged && released && 6,
        replay: (sha) => verify(s, sha, runner),
        current: async (sha) => live && sha === merged,
        resolve: async (proof) => {
          assert.ok(validProof(s, proof));
          effects.push('resolve');
          return true;
        },
        notify: async () => {
          effects.push('mail');
          return true;
        },
      };
      const tick = () =>
        advance(s, {
          save,
          valid: async () => true,
          adapters: async () => io,
          related: async () => undefined,
          board: save,
          reflect: async () => true,
        });
      if (drift) {
        approved = original;
        await tick();
        assert.equal(s.last, 'revision posted');
        assert.equal(s.head, next);
        assert.equal(s.proof, undefined);
        await tick();
        assert.equal(s.last, 'validation pending');
        validated = next;
      }
      await tick();
      assert.equal(s.last, 'waiting');
      assert.deepEqual(effects, []);
      approved = s.head;
      await tick();
      assert.equal(s.last, 'waiting for human merge');
      await tick(); // duplicate notification while the approved PR is still open
      assert.equal(s.last, 'waiting for human merge');
      assert.ok(!links(s).includes('sha-' + merged));
      Object.assign(pr, {
        state: 'closed',
        merged: true,
        merge_commit_sha: merged,
        merged_by: { type: 'User', id: 48652538 },
      });
      await tick();
      assert.ok(links(s).includes('sha-' + merged));
      assert.equal(s.last, 'awaiting gamma verification');
      released = true;
      await tick();
      assert.equal(s.last, 'awaiting gamma replay');
      assert.ok(links(s).includes('run-2'));
      finish(builds[1]);
      await tick();
      assert.deepEqual(effects, []);
      live = true;
      await tick();
      await tick();
      assert.ok(s.finished && s.done && s.resolved);
      assert.equal(builds.length, 2);
      assert.deepEqual(effects, ['resolve', 'mail']);
    },
  );
}
