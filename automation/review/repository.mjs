import { buildCandidate, commit, inspectSource, suggest } from './proposal.mjs';
import { external } from './revision.mjs';

export function repository(gh, azure, s, save, live) {
  const b = s.binding;
  return {
    async propose(c) {
      if (!s.proposal) {
        const base = await gh('commits/main');
        b.base = base.sha;
        const files = await inspectSource(gh, b.base, c.scenario);
        // Only this explicit projection is visible to the code model.
        const evidence = {
          scenario: c.scenario,
          finding: c.finding,
          symptom: c.symptom,
          reproduce: c.repro,
          expected: c.expected,
          files,
        };
        let patch;
        for (let attempt = 0; attempt < 2 && !patch; attempt++) {
          const answer = await suggest(
            azure,
            attempt === 0
              ? evidence
              : {
                  ...evidence,
                  correction:
                    'The prior patch did not match the source or regression format. Use a minimal unique literal and one independent test. If uncertain, return no edits.',
                },
          );
          if (Array.isArray(answer?.needs) && answer.needs.length) {
            s.needs = external(answer.needs);
            return;
          }
          if (Array.isArray(answer?.edits) && !answer.edits.length) return;
          try {
            patch = buildCandidate(c, files, answer);
          } catch {
            /* Retry malformed output once. No partial patch is published. */
          }
        }
        if (!patch) return;
        if (!(await live())) return;
        s.proposal = await commit(
          gh,
          b.base,
          patch,
          'Address Mr OneHook ' + c.scenario + ' regression with synthetic coverage',
        );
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
      const prior = await gh('pulls?state=all&head=pushpsood:' + b.branch + '&base=main&per_page=100');
      if (prior.length > 1 || !(await live())) throw Error('Case changed');
      const pr =
        prior[0] ??
        (await gh('pulls', 'POST', {
          base: 'main',
          head: b.branch,
          title: 'Correct Mr OneHook ' + c.scenario + ' behavior · ' + c.finding.replaceAll('_', ' '),
          body: [
            c.repro,
            c.expected,
            'The same synthetic regression failed on the original commit and passed on the proposed change.',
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
