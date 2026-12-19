import { expectedAgentMerge } from './feedback-merge.mjs';
import { authorizedMerger, decide, latestReviews } from './policy.mjs';
import { approved, identity } from './lifecycle.mjs';
import { conversations } from './discussion.mjs';
import { note, summary } from './investigation.mjs';

const statusFor = (state, view) => {
  const { pr, ref } = view;
  if (pr.merged) return;
  if (ref === null) return 'branch deleted';
  if (ref !== state.head || pr.head.sha !== state.head) return 'branch changed';
  if (pr.state === 'closed') return 'closed unmerged';
  if (pr.draft) return 'draft';
  if (pr.mergeable === false || pr.mergeable_state === 'dirty') return 'merge conflict';
};

function retry(s, merged) {
  if (!s.retryRequested) return;
  delete s.retryRequested;
  if (s.resolved || !s.investigation || s.abandoned) return;
  const j = s.investigation;
  if (s.paused) {
    if (
      !summary(s).canResume ||
      !['verification', 'validation', 'infrastructure', 'revision'].includes(j.reason)
    )
      return;
    j.cycle++;
    s.paused = false;
    s.finished = false;
  }
  if (merged) {
    if (s.replayJob && !s.replay) delete s.replayJob;
  } else {
    delete s.validating;
    delete s.validationRun;
    j.revalidate = true;
    if (!s.proof || j.reason === 'validation') {
      delete s.proving;
      delete s.proofRun;
      delete s.proof;
      j.retryProof = true;
    }
  }
  note(s, 'retry', { code: 'reviewer' });
}

export async function screen(io, s, v, final = false) {
  if (!v.events) return;
  const { pr } = v;
  if (!identity(s, pr)) return 'PR identity changed';
  const requireReview = () => {
    s.needsReview = true;
    s.reviewAfter = Math.max(
      s.reviewAfter ?? 0,
      Date.now(),
      ...v.reviews
        .filter((r) => r.state === 'APPROVED' && (v.writers ?? s.binding.reviewers).includes(r.user?.id))
        .map((r) => Date.parse(r.submitted_at) || 0),
    );
  };
  if (pr.head.sha !== s.head || (!pr.merged && v.ref && v.ref !== s.head)) {
    requireReview();
    return 'branch changed';
  }
  const requests = await conversations(io, s, v);
  const retest = s.retryRequested;
  retry(s, pr.merged);
  if (final && retest && !s.paused) return 'review changed';
  if (s.abandoned) return 'abandoned';
  if (s.reopening) {
    delete s.reopening;
    return 'reopened';
  }
  const status = statusFor(s, v);
  if (status) {
    if (s.last !== status) requireReview();
    return status;
  }
  if (s.needsReview && !pr.merged) {
    delete s.needsReview;
    s.reviewAfter = Math.max(s.reviewAfter ?? 0, Date.now());
    return 'reopened';
  }
  if (s.paused) return 'paused';
  if (s.hold && !pr.merged) return 'paused by reviewer';
  if (pr.merged) {
    if (!approved(s, v) || s.hold || s.pendingComments) return 'manual merge needs investigation';
    if (!s.mergeKind)
      s.mergeKind = pr.merged_by?.type === 'Bot' && pr.merged_by.id === s.binding.bot ? 'agent' : 'manual';
    return;
  }
  if (requests?.length && pr.base.sha === s.binding.base) {
    if (final) return 'review changed';
    const head = await io.revise(s.head, requests);
    if (head?.pending) return 'checking revision';
    delete s.pendingComments;
    if (!head) {
      s.hold = true;
      return 'manual revision needed';
    }
    s.head = head;
    delete s.proof;
    delete s.validationRun;
    await io.save();
    return 'revision posted';
  }
}

// The adapters use a blob lease and ETags. Checkpoint effects before the next
// transition. A duplicate or late event re-reads authoritative state.
export async function reconcile(io, state) {
  if (state.done) return 'complete';
  if (state.resolved) return finish(io, state);
  const view = await io.snapshot();
  const { pr, reviews } = view;
  // A successful merge can advance main before the pull request read model catches up.
  if (state.merge && pr.state === 'open' && !pr.merged) return 'waiting for merge event';
  const hold = await screen(io, state, view);
  if (hold) return hold;
  const b = { ...io.binding, head: state.head, reviewAfter: state.reviewAfter };
  const decision = decide(b, pr, reviews, view.writers);
  if (
    decision === 'blocked' &&
    !pr.merged &&
    pr.state === 'open' &&
    io.refresh &&
    /^[a-f0-9]{40}$/.test(pr.base?.sha) &&
    pr.base.sha !== b.base &&
    ['approved', 'waiting'].includes(decide({ ...b, base: pr.base.sha }, pr, reviews, view.writers))
  ) {
    const head = await io.refresh(state.head, pr.base.sha);
    if (head?.pending) return 'checking revision';
    if (!head) return view.events ? 'merge conflict' : 'manual revision needed';
    io.binding.base = pr.base.sha;
    state.head = head;
    delete state.validationRun;
    delete state.proof;
    await io.save();
    return 'revision posted';
  }
  if (decision === 'changes' && !pr.merged) {
    const requested = latestReviews(b, reviews).filter(
      (r) =>
        r.state === 'CHANGES_REQUESTED' &&
        r.commit_id === state.head &&
        (!view.writers || view.writers.includes(r.user.id)),
    );
    if (!requested.length) {
      await io.validated(state.head);
      return 'waiting for review';
    }
    if (requested.every((r) => state.handled?.includes(r.id))) return 'manual revision needed';
    const next = await io.revise(state.head, requested);
    if (next?.pending) return 'checking revision';
    state.handled = requested.map((r) => r.id);
    if (!next) {
      await io.save();
      return 'manual revision needed';
    }
    state.head = next;
    delete state.proof;
    delete state.validationRun;
    await io.save();
    return 'revision posted';
  }
  if (decision === 'approved' || decision === 'waiting') {
    const green = await io.validated(state.head);
    if (!green) return state.validationStatus ?? 'validation pending';
    if (decision === 'waiting') return decision;
    if (io.intakeReady && !(await io.intakeReady(b.base))) return 'waiting for feedback intake on main';
    const current = await io.snapshot();
    const blocked = await screen(io, state, current, true);
    if (blocked) return blocked;
    if (
      decide({ ...b, reviewAfter: state.reviewAfter }, current.pr, current.reviews, current.writers) !==
        'approved' ||
      (state.validating && state.validating !== state.head)
    )
      return 'review changed';
    return io.mergeFeedback ? io.mergeFeedback(current) : 'waiting for human merge';
  }
  if (decision !== 'merged') return decision;
  const revision = pr.merge_commit_sha;
  if (!/^[a-f0-9]{40}$/.test(revision) || (state.merge && state.merge !== revision)) return 'merge changed';
  if (!authorizedMerger(view) && !expectedAgentMerge(state, view)) return 'blocked';
  if (view.events && !state.resolved && !(await io.mergedEvidence(revision))) return 'merge evidence missing';
  state.merge = revision;
  if (!state.resolved) {
    const release = await io.released(revision);
    if (!release) return state.releaseStatus ?? 'awaiting gamma verification';
    const replay = await io.replay(revision);
    if (replay === false) return 'gamma replay failed';
    if (!replay || !(await io.current(revision))) return 'awaiting gamma replay';
    if (view.events) {
      const check = await io.snapshot();
      if (!approved(state, check) || check.pr.merge_commit_sha !== revision) return 'merge changed';
    }
    if (!(await io.resolve({ revision, release, replay }))) return 'ticket changed';
    Object.assign(state, { resolved: true, release, replay });
    await io.save();
  }
  return finish(io, state);
}
async function finish(io, state) {
  if (!(await io.notify(state))) return 'email pending';
  state.done = true;
  await io.save();
  return 'complete';
}
