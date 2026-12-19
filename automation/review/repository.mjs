import { proved } from './candidate-proof.mjs';
import { constraintTest } from './diagnosis.mjs';
import { createHash } from 'node:crypto';
import { beginDraft, note } from './investigation.mjs';
import { buildCandidate, commit, inspectSource, politeTest, sources, suggest } from './proposal.mjs';
import { editable, ownerId } from './policy.mjs';
import { external } from './revision.mjs';

export async function mainRevision(gh) {
  const ref = await gh('git/ref/heads/main');
  if (
    ref?.ref !== 'refs/heads/main' ||
    ref.object?.type !== 'commit' ||
    !/^[a-f0-9]{40}$/.test(ref.object.sha)
  )
    throw Error('Invalid main reference');
  return ref.object.sha;
}

export async function reviewSnapshot(gh, binding) {
  const pull = 'pulls/' + binding.pr;
  const [pr, reviews] = await Promise.all([gh(pull), gh(pull + '/reviews?per_page=100')]);
  // Read permissions from GitHub on each relevant snapshot. Never use a webhook's
  // actor, a login string, or the PR's author_association as evidence of write access.
  const actors = new Set(
    [pr.merged_by, ...reviews.map((r) => r.user)]
      .filter((user) => user?.type === 'User' && Number.isSafeInteger(user.id) && user.id !== ownerId)
      .map((user) => user.id),
  );
  const writers = [ownerId];
  if (actors.size) {
    const collaborators = await gh('collaborators?per_page=100');
    for (const user of collaborators) {
      if (user.type === 'User' && actors.has(user.id) && user.permissions?.push === true)
        writers.push(user.id);
    }
  }
  // GitHub can keep the PR's opening base long after main advances. Compare
  // the live target with the validated base, keeping the reviewed head intact.
  if (pr.state !== 'open' || pr.merged || pr.base?.ref !== 'main' || pr.base.repo?.id !== binding.repo)
    return { pr, reviews, writers };
  const sha = await mainRevision(gh);
  return { pr: { ...pr, base: { ...pr.base, sha } }, reviews, writers };
}

export function repository(gh, azure, s, save, live) {
  const b = s.binding;
  return {
    async intakeReady(base) {
      const file = await gh('contents/backend/src/feedback/functions.ts?ref=' + base);
      return (
        file.type === 'file' &&
        file.encoding === 'base64' &&
        Buffer.from(file.content, 'base64').toString('utf8').includes('/review-events')
      );
    },
    // Reapply only the already-reviewed file delta. Never resolve a conflict or
    // update main here. The resulting branch head requires fresh proof and approval.
    async refresh(head, base) {
      if (!/^codex\/mr-feedback-[a-f0-9]{20}(-retry-[1-9][0-9]?)?$/.test(b.branch)) return;
      const trees = await Promise.all(
        [b.base, head, base].map((sha) => gh('git/trees/' + sha + '?recursive=1')),
      );
      if (trees.some((t) => t.truncated)) return;
      const [old, proposal, current] = trees.map(
        (t) => new Map(t.tree.filter((x) => x.type !== 'tree').map((x) => [x.path, x])),
      );
      const reviewFiles = s.activityFiles ?? [];
      const test =
        'backend/src/__tests__/feedback_' +
        s.report.key.slice(0, 20) +
        (s.priorRelease ? '_followup' : '') +
        '.test.ts';
      if (old.has(test) || current.has(test) || !proposal.has(test)) return;
      const same = (a, b) => a?.mode === b?.mode && a?.sha === b?.sha;
      const tree = [];
      for (const path of new Set([...old.keys(), ...proposal.keys()])) {
        const file = proposal.get(path);
        if (same(file, old.get(path))) continue;
        if (file?.mode !== '100644' || file.type !== 'blob' || !same(old.get(path), current.get(path)))
          return;
        if (
          path !== test &&
          (!old.has(path) ||
            (!reviewFiles.includes(path) &&
              (!sources(b.scenario, s.report.diagnosis?.focus).includes(path) || !editable.includes(path))))
        )
          return;
        tree.push({ path, mode: '100644', type: 'blob', sha: file.sha });
      }
      if (tree.length < 2 || !(await live()) || (await gh('commits/main')).sha !== base) return;
      const parent = await gh('git/commits/' + base);
      const merged = await gh('git/trees', 'POST', { base_tree: parent.tree.sha, tree });
      const next = await gh('git/commits', 'POST', {
        message: 'Revalidate the original feedback change against current main',
        parents: [head, base],
        tree: merged.sha,
      });
      return next.sha;
    },
    async propose(c) {
      if (!s.proposal) {
        const base = await gh('commits/main');
        if (s.original && b.base !== base.sha) return;
        if (s.developerDiagnosis && s.developerDiagnosis.revision !== base.sha) return;
        b.base = base.sha;
        const files = await inspectSource(gh, b.base, c.scenario, c.diagnosis?.focus);
        let regression =
          s.developerDiagnosis?.remedy === 'date_constraints'
            ? constraintTest
            : c.journey === 'both_please'
              ? politeTest
              : undefined;
        if (s.original) {
          const path = 'backend/src/__tests__/feedback_' + c.key.slice(0, 20) + '.test.ts';
          const file = await gh('contents/' + path + '?ref=' + s.original);
          if (file.type !== 'file' || file.encoding !== 'base64' || file.size > 15000) return;
          regression = Buffer.from(file.content, 'base64').toString('utf8');
        }
        const failed = s.failed && (await inspectSource(gh, s.failed.head, c.scenario, c.diagnosis?.focus));
        // The full original source is already present. Only send changed lines from a failed
        // attempt so a second copy of a large module can't exhaust the deployment's quota.
        const changes = {};
        for (const [path, text] of Object.entries(failed ?? {})) {
          if (text === files[path]) continue;
          const original = new Set(files[path].split('\n'));
          changes[path] = text
            .split('\n')
            .filter((line) => !original.has(line))
            .join('\n')
            .slice(0, 800);
        }
        const deep = beginDraft(s);
        const j = s.investigation;
        await save();
        // Only this explicit projection is visible to the code model.
        const evidence = {
          scenario: c.scenario,
          guidance: j.guidance,
          failureHistory: j.history
            .filter((h) => h.event === 'failure')
            .slice(-6)
            .map(({ outcome, code }) => ({ outcome, code })),
          finding: c.finding,
          symptom: c.symptom,
          reproduce: c.repro,
          expected: c.expected,
          ...(c.diagnosis && { diagnosisPlan: c.diagnosis }),
          ...(s.plan && { syntheticReplay: s.plan }),
          regression,
          verification:
            'The original ticket conversation is replayed through the real HTTP member route, session history, tools and final response. Satisfy every turn, not just routing or prompt text. Never hardcode a replay. External service calls are unavailable in candidate validation.',
          ...(s.failed && {
            failedAttempt: changes,
            diagnosis: !s.original
              ? 'The regression failed to demonstrate the defect. Rebuild the assertion using the same verified synthetic replay. Never change its expected behavior.'
              : 'The original fails the immutable regression. The last candidate failed verification. Trace the failing input through each conditional in the ORIGINAL files. Replace the actual failing logic in those files. Do not repeat the failed edit.',
          }),
          ...(s.developerDiagnosis?.remedy === 'date_constraints' && {
            constraint: [
              'The date header misses dietary adjectives. The outing generator reduces explicit budgets to a flag and ignores diet. Correct both causes in dateIntent and outings only.',
              'Support general requests including vegetarian and vegan, before date or in details. Keep the city. Offer a concrete diet-compatible activity, not just a label. A real price or menu is unknown, so plan around the stated cap and advise verifying the total. No invented currency. Preserve existing plans when no constraint is given.',
              'Recognize ordinary explicit amounts e.g. under 2000, under ₹1,500, total budget of 2000, and follow-up changes. Never treat unrelated numbers or times as money. Respect negation, avoid stale or conflicting constraints. Do not echo arbitrary text. Do not hardcode examples.',
              'Use at most 5 edits each with 8 to 2000 characters of unique literal before and at most 2400 characters after. Do not include import, export, function, require or process in any replacement. Use local const arrow helpers. The regression is already provided and frozen. Return test as an empty string and spend your effort on edits only. Trace each regression case before submitting. Keep edits tight and use exact unique small literals with correctly escaped regex backslashes. The reference app uses planningRequest(message, []) then outing(city, details, {question:message, shared:undefined}, false, false) with resolved City and puts the city in a separate header. The offline city database is available. Test the exact synthetic replay plus the trailing form and at least one unrelated control. Assert concrete behavior, use one test() and at least three assert calls. Use existing imports only in app code and single-line test imports.',
            ].join(' '),
          }),
          ...(c.journey === 'both_please' && {
            constraint:
              'Trace the selection matcher for a pending refinement. Allow a trailing polite qualifier with optional comma for that choice only. Keep the match anchored. Preserve the existing no-save handling and cancellation.',
          }),
          files:
            s.developerDiagnosis?.remedy === 'date_constraints'
              ? Object.fromEntries(
                  Object.entries(files).filter(([path]) => /\/(dateIntent|outings)\.ts$/.test(path)),
                )
              : c.journey === 'both_please'
                ? Object.fromEntries(Object.entries(files).filter(([path]) => path.endsWith('/discover.ts')))
                : files,
        };
        const answer = await suggest(azure, evidence, false, deep);
        if (Array.isArray(answer?.needs) && answer.needs.length) {
          s.needs = external(answer.needs);
          return;
        }
        let patch;
        try {
          // A confirmed assertion is immutable even when Sol escalates to Astra.
          patch = buildCandidate({ ...c, deep: deep && !regression }, evidence.files, {
            ...answer,
            test: regression ?? answer.test,
          });
        } catch {
          note(s, 'rejected', { code: 'invalid_patch' });
          return;
        }
        const edits = Object.keys(patch)
          .sort()
          .filter((p) => !p.includes('/__tests__/'))
          .map((p) => [p, patch[p]]);
        const signature = createHash('sha256').update(JSON.stringify(edits)).digest('hex');
        if (
          j.patches.includes(signature) ||
          (failed && Object.keys(files).every((p) => (patch[p] ?? files[p]) === failed[p]))
        ) {
          note(s, 'rejected', { code: 'duplicate_patch' });
          return;
        }
        if (!(await live())) return;
        s.proposal = await commit(
          gh,
          b.base,
          patch,
          'Address Mr OneHook ' + c.scenario + ' regression with synthetic coverage',
        );
        j.patches.push(signature);
        note(s, 'proposed', { head: s.proposal, model: deep ? 'astra' : 'sol' });
        await save();
      }
      const refs = await gh('git/matching-refs/heads/' + b.branch);
      const ref = 'refs/heads/' + b.branch;
      const existing = refs.find((r) => r.ref === ref);
      if (!existing) await gh('git/refs', 'POST', { ref, sha: s.proposal });
      else if (existing.object.sha !== s.proposal) throw Error('Branch conflict');
      return s.proposal;
    },
    async open(c) {
      if (
        !proved(s, s.head) ||
        s.candidateProof.run !== s.proof ||
        (await mainRevision(gh)) !== b.base ||
        (await gh('git/ref/heads/' + b.branch)).object?.sha !== s.head
      )
        throw Error('Unverified candidate');
      const prior = await gh('pulls?state=all&head=pushpsood:' + b.branch + '&base=main&per_page=100');
      if (prior.length > 1 || !(await live())) throw Error('Case changed');
      const pr =
        prior[0] ??
        (await gh('pulls', 'POST', {
          base: 'main',
          head: b.branch,
          title: s.priorRelease
            ? 'Correct a gamma release regression after #' +
              s.priorRelease.pr +
              ' · ' +
              c.finding.replaceAll('_', ' ')
            : 'Correct Mr OneHook ' + c.scenario + ' behavior · ' + c.finding.replaceAll('_', ' '),
          body: [
            ...(s.priorRelease
              ? [
                  'The previous approved change failed a live gamma release check. The original regression stays in place. This revision adds a separate regression and must pass fresh human review and live verification.',
                ]
              : []),
            c.repro,
            c.expected,
            'The regression failed on the base and passed on this change. The ticket conversation also passed against the isolated candidate API in [Azure run #' +
              s.proof +
              '](https://dev.azure.com/onehookclub/OneHook/_build/results?buildId=' +
              s.proof +
              ').',
            'Please review the implementation and test. A fresh human approval and successful Azure validation are required before merge.',
          ].join('\n\n'),
        }));
      if (
        pr.user?.id !== b.bot ||
        pr.head?.sha !== s.head ||
        pr.base?.repo?.id !== b.repo ||
        pr.head?.repo?.id !== b.repo ||
        pr.head.ref !== b.branch ||
        pr.base.ref !== 'main'
      )
        throw Error('PR conflict');
      return pr.number;
    },
  };
}
