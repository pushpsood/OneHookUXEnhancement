import { decide, editable } from './policy.mjs';
import { discussion } from './discussion.mjs';
const branchPattern = /^codex\/mr-feedback-([a-f0-9]{20})(?:-retry-[1-9][0-9]?)?$/;
const sha = (x) => /^[a-f0-9]{40}$/.test(x);
export const ownedBranch = (branch, key) => !!key && branchPattern.exec(branch)?.[1] === key.slice(0, 20);
export function eventLink(kind, p) {
  if (
    ['pull_request_review', 'pull_request_review_comment', 'pull_request'].includes(kind) &&
    Number.isSafeInteger(p.pull_request?.number)
  )
    return 'pr-' + p.pull_request.number;
  if (kind === 'issue_comment' && p.issue?.pull_request && Number.isSafeInteger(p.issue.number))
    return 'pr-' + p.issue.number;
  if (
    kind === 'check_run' &&
    p.action === 'completed' &&
    [15368, 9426].includes(p.check_run?.app?.id) &&
    sha(p.check_run.head_sha)
  )
    return 'sha-' + p.check_run.head_sha;
  const branch =
    kind === 'delete' && p.ref_type === 'branch'
      ? p.ref
      : kind === 'push' && p.ref?.startsWith('refs/heads/')
        ? p.ref.slice(11)
        : '';
  if (branchPattern.test(branch)) return 'branch-' + branch.slice(6);
}
export const watched = (s) =>
  !!s?.monitor ||
  (!s?.adminClosure &&
    !!s?.binding?.pr &&
    (!s.related || (s.done && s.binding.base)) &&
    !s.reverted &&
    !s.needs?.length &&
    !['superseded', 'handoff', 'investigate'].includes(s.last));
export function reviewDue(s, now = Date.now()) {
  return watched(s) && (!s.nextReview || s.nextReview <= now);
}
export function schedule(s, now = Date.now()) {
  if (!watched(s) || s.monitor) return;
  const minutes = s.failure
    ? 10
    : s.done
      ? s.cleanup
        ? 360
        : 10
      : s.abandoned || s.last === 'closed unmerged' || s.last === 'branch deleted'
        ? 60
        : s.paused
          ? 15
          : 5;
  s.nextReview = now + minutes * 60000;
}
export async function branchHead(gh, branch) {
  if (!branchPattern.test(branch)) throw Error('Invalid review branch');
  const ref = 'refs/heads/' + branch;
  const refs = await gh('git/matching-refs/heads/' + branch);
  const found = refs.find((x) => x.ref === ref);
  if (!found) return null;
  if (found.object?.type !== 'commit' || !sha(found.object.sha)) throw Error('Unexpected branch object');
  return found.object.sha;
}
export async function enrich(gh, b, view) {
  const [issues, inline, ref] = await Promise.all([
    gh('issues/' + b.pr + '/comments?per_page=100'),
    gh('pulls/' + b.pr + '/comments?per_page=100'),
    view.pr.merged ? null : branchHead(gh, b.branch),
  ]);
  const replies = new Set(
    issues
      .filter((x) => x.user?.type === 'Bot' && x.user.id === b.bot)
      .map((x) => x.body?.match(/<!-- onehook-feedback:([a-f0-9]{32}) -->$/)?.[1]),
  );
  return { ...view, events: discussion(b, issues, inline, view.reviews), replies, ref };
}
export function identity(s, p) {
  const b = s.binding;
  return (
    p.number === b.pr &&
    p.user?.type === 'Bot' &&
    p.user.id === b.bot &&
    p.base?.ref === 'main' &&
    p.base?.repo?.id === b.repo &&
    p.head?.repo?.id === b.repo &&
    p.head?.ref === b.branch &&
    ownedBranch(b.branch, s.report.key)
  );
}
export function approved(s, view) {
  const p = view.pr,
    b = { ...s.binding, head: s.head, reviewAfter: s.reviewAfter };
  return (
    identity(s, p) &&
    p.merged &&
    sha(p.merge_commit_sha) &&
    Number.isFinite(Date.parse(p.merged_at)) &&
    decide(b, p, view.reviews, view.writers) === 'merged'
  );
}
export async function mergedTree(gh, s, revision) {
  if (![s.head, s.binding.base, revision].every(sha)) return false;
  const [proposal, merged] = await Promise.all([s.head, revision].map((x) => gh('git/commits/' + x)));
  const parent = merged.parents?.[0]?.sha;
  if (!sha(parent)) return false;
  if (parent === s.binding.base) return merged.tree?.sha === proposal.tree?.sha && sha(merged.tree?.sha);
  // A human can merge after an unrelated change on main. Compare both complete
  // deltas including modes, deletion and original blob IDs. Reject any extra edit.
  const trees = await Promise.all(
    [s.binding.base, s.head, parent, revision].map((x) => gh('git/trees/' + x + '?recursive=1')),
  );
  if (trees.some((t) => t.truncated)) return false;
  const [base, head, prior, result] = trees.map(
    (t) => new Map(t.tree.filter((x) => x.type !== 'tree').map((x) => [x.path, x.mode + ':' + x.sha])),
  );
  const paths = new Set([...base.keys(), ...head.keys(), ...prior.keys(), ...result.keys()]);
  const test =
    'backend/src/__tests__/feedback_' +
    s.report.key.slice(0, 20) +
    (s.priorRelease ? '_followup' : '') +
    '.test.ts';
  let files = 0,
    regression = false;
  for (const p of paths) {
    if (base.get(p) === head.get(p) && prior.get(p) === result.get(p)) continue;
    if (base.get(p) !== prior.get(p) || head.get(p) !== result.get(p) || !head.get(p)?.startsWith('100644:'))
      return false;
    if (p === test && !base.has(p)) regression = true;
    else if ((editable.includes(p) || s.activityFiles?.includes(p)) && base.has(p)) files++;
    else return false;
  }
  return regression && files > 0;
}
export async function cleanup(s, io) {
  if (
    s.cleanup === 'deleted' ||
    s.cleanup === 'absent' ||
    s.related ||
    !s.done ||
    !s.resolved ||
    !s.release ||
    !s.replay ||
    !s.proof ||
    !s.validationRun ||
    !ownedBranch(s.binding.branch, s.report.key)
  )
    return;
  const view = await io.snapshot(s.binding);
  if (!approved(s, view) || view.pr.merge_commit_sha !== s.merge || !(await io.verified()))
    return 'unverified';
  // A failed release stays linked until its correction has passed live verification.
  // Independently recheck the original approval and tree before retiring either ref.
  const old = s.priorRelease;
  if (old) {
    const branch = 'codex/mr-feedback-' + s.report.key.slice(0, 20);
    if (
      old.branch !== branch ||
      s.binding.branch !== branch + '-retry-1' ||
      s.binding.base !== old.merge ||
      !Number.isSafeInteger(old.pr) ||
      old.pr === s.binding.pr ||
      ![old.head, old.base, old.merge].every(sha) ||
      old.proof?.head !== old.head ||
      old.proof.base !== old.base ||
      !Number.isSafeInteger(old.proof.run) ||
      !Number.isSafeInteger(old.validation)
    )
      return 'unverified';
    const prior = {
      binding: { ...s.binding, branch, base: old.base, pr: old.pr },
      report: s.report,
      head: old.head,
      merge: old.merge,
      reviewAfter: old.reviewAfter,
    };
    const previous = await io.snapshot(prior.binding);
    if (
      !approved(prior, previous) ||
      previous.pr.merge_commit_sha !== old.merge ||
      !(await io.priorTree(prior))
    )
      return 'unverified';
    const result = await retireBranch(prior, io);
    if (!['absent', 'deleted'].includes(result)) return result;
  }
  return retireBranch(s, io);
}
async function retireBranch(s, io) {
  const { branch } = s.binding;
  if (await io.dependents(branch)) return 'in use';
  const head = await io.branch(branch);
  if (head === null) return 'absent';
  if (head !== s.head) return 'changed';
  await io.remove(branch, head);
  return 'deleted';
}
// The REST delete-ref API has no expected SHA. Send exactly one Git receive-pack
// command with the checked old object ID. Git rejects it if the branch has moved.
export function deletionPack(branch, head) {
  if (!branchPattern.test(branch) || !sha(head) || /^0+$/.test(head)) throw Error('Unsafe ref');
  const line = head + ' ' + '0'.repeat(40) + ' refs/heads/' + branch + '\0report-status delete-refs\n';
  return (4 + Buffer.byteLength(line)).toString(16).padStart(4, '0') + line + '0000';
}
export async function compareDelete(token, branch, head) {
  const response = await fetch('https://github.com/pushpsood/OneHookUXEnhancement.git/git-receive-pack', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
    headers: {
      Authorization: 'Basic ' + Buffer.from('x-access-token:' + token).toString('base64'),
      'Content-Type': 'application/x-git-receive-pack-request',
      Accept: 'application/x-git-receive-pack-result',
    },
    body: deletionPack(branch, head),
  });
  const result = await response.text();
  if (
    !response.ok ||
    !result.includes('unpack ok\n') ||
    !result.includes('ok refs/heads/' + branch + '\n') ||
    result.includes('ng refs/')
  )
    throw Error('Ref cleanup refused');
}
export async function detectRevert(s, current, tree) {
  if (![current, s.merge, s.binding.base].every(sha) || current === s.merge) return false;
  const trees = await Promise.all([s.binding.base, s.merge, current].map(tree));
  if (trees.some((t) => t.truncated)) throw Error('Incomplete repository tree');
  const [before, after, live] = trees.map(
    (t) =>
      new Map(t.tree.filter((e) => e.type === 'blob' && e.mode === '100644').map((e) => [e.path, e.sha])),
  );
  const changed = editable.filter(
    (path) => before.has(path) && after.has(path) && before.get(path) !== after.get(path),
  );
  return changed.length > 0 && changed.every((path) => live.get(path) === before.get(path));
}
