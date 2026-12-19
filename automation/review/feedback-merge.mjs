// The only automatic merge operation. The caller has re-read the pull request,
// discussion, writer permissions and successful Azure checks under the case lease.
import { proved } from './candidate-proof.mjs';
import { branchHead, identity } from './lifecycle.mjs';
import { decide, latestReviews } from './policy.mjs';
import { mainRevision } from './repository.mjs';

const id = (n) => Number.isSafeInteger(n) && n > 0;
function receipt(s, v) {
  const b = s.binding;
  if (
    !b ||
    b.repo !== 1326883329 ||
    b.bot !== 370386274 ||
    !id(b.pr) ||
    !id(s.board) ||
    s.report?.action !== 'fix' ||
    s.report.scope !== 'Mr. OneHook' ||
    !/^[a-f0-9]{64}$/.test(s.report.key) ||
    !identity(s, v.pr) ||
    !Array.isArray(v.writers) ||
    !id(s.validationRun) ||
    s.validating !== s.head ||
    s.proof !== s.proofRun ||
    !proved(s, s.head)
  )
    return;
  const review = latestReviews({ reviewers: v.writers }, v.reviews).find(
    (r) =>
      r.state === 'APPROVED' &&
      id(r.id) &&
      id(r.user.id) &&
      r.user.id !== b.bot &&
      r.commit_id === s.head &&
      Date.parse(r.submitted_at) > (s.reviewAfter ?? 0) &&
      (!v.pr.merged || Date.parse(r.submitted_at) <= Date.parse(v.pr.merged_at)),
  );
  if (!review) return;
  return {
    ticket: s.report.key,
    pr: b.pr,
    base: b.base,
    head: s.head,
    proof: s.proof,
    validation: s.validationRun,
    review: review.id,
    writer: review.user.id,
  };
}

export function expectedAgentMerge(s, v) {
  if (!s.agentMerge || v.pr.merged_by?.type !== 'Bot' || v.pr.merged_by.id !== s.binding?.bot) return false;
  const expected = receipt(s, v);
  return !!expected && Object.entries(expected).every(([k, value]) => s.agentMerge[k] === value);
}

export async function submitFeedbackMerge(s, v, { gh, live, save }) {
  const { pr } = v;
  const b = s.binding;
  if (
    pr.state !== 'open' ||
    pr.merged ||
    pr.draft !== false ||
    pr.mergeable !== true ||
    !Array.isArray(v.events) ||
    v.ref !== s.head ||
    s.hold ||
    s.pendingComments ||
    s.paused ||
    s.abandoned ||
    s.finished ||
    s.resolved ||
    s.done ||
    s.merge ||
    s.related ||
    s.needs?.length ||
    s.prepared?.from === s.head ||
    !Array.isArray(v.writers) ||
    decide({ ...b, head: s.head, reviewAfter: s.reviewAfter }, pr, v.reviews, v.writers) !== 'approved'
  )
    return 'waiting for human merge';
  const request = receipt(s, v);
  if (!request) return 'waiting for human merge';
  if ((await mainRevision(gh)) !== b.base || (await branchHead(gh, b.branch)) !== s.head)
    return 'review changed';
  if (!(await live())) return 'ticket changed';
  // Persist before the external write. A timeout can be reconciled even when
  // GitHub has already completed the request and the response never arrives.
  s.agentMerge = request;
  await save();
  let result;
  try {
    result = await gh('pulls/' + b.pr + '/merge', 'PUT', { sha: request.head, merge_method: 'merge' });
  } catch (error) {
    if (!/^api\.github\.com status (403|405|409|422)$/.test(error.message)) throw error;
    delete s.agentMerge;
    return 'merge blocked by GitHub';
  }
  if (result?.merged !== true || !/^[a-f0-9]{40}$/.test(result.sha)) return 'merge blocked by GitHub';
  s.merge = result.sha;
  await save();
  return 'waiting for merge event';
}
