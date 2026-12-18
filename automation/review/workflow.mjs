import { decide, latestReviews } from './policy.mjs';

// The adapters use a blob lease and ETags. Checkpoint effects before the next
// transition. A duplicate or late event re-reads authoritative state.
export async function reconcile(io, state) {
  if (state.done) return 'complete';
  const { pr, reviews } = await io.snapshot();
  // A successful merge can advance main before the pull request read model catches up.
  if (state.merge && pr.state === 'open' && !pr.merged) return 'waiting for merge event';
  const b = { ...io.binding, head: state.head };
  const decision = decide(b, pr, reviews);
  if (
    decision === 'blocked' &&
    !pr.merged &&
    pr.state === 'open' &&
    io.refresh &&
    /^[a-f0-9]{40}$/.test(pr.base?.sha) &&
    pr.base.sha !== b.base &&
    ['approved', 'waiting'].includes(decide({ ...b, base: pr.base.sha }, pr, reviews))
  ) {
    const head = await io.refresh(state.head, pr.base.sha);
    if (!head) return 'manual revision needed';
    io.binding.base = pr.base.sha;
    state.head = head;
    delete state.proof;
    await io.save();
    return 'revision posted';
  }
  if (decision === 'changes' && !pr.merged) {
    const requested = latestReviews(b, reviews).filter(
      (r) => r.state === 'CHANGES_REQUESTED' && r.commit_id === state.head,
    );
    if (!requested.length) {
      await io.validated(state.head);
      return 'waiting for review';
    }
    if (requested.every((r) => state.handled?.includes(r.id))) return 'manual revision needed';
    const next = await io.revise(state.head, requested);
    state.handled = requested.map((r) => r.id);
    if (!next) {
      await io.save();
      return 'manual revision needed';
    }
    state.head = next;
    await io.save();
    return 'revision posted';
  }
  if (decision === 'approved' || decision === 'waiting') {
    const green = await io.validated(state.head);
    if (!green) return state.validationStatus ?? 'validation pending';
    if (decision === 'waiting') return decision;
    if (io.intakeReady && !(await io.intakeReady(b.base))) return 'waiting for feedback intake on main';
    const current = await io.snapshot();
    if (decide(b, current.pr, current.reviews) !== 'approved') return 'review changed';
    // Approval may arrive well before the owner decides to merge. Only observe GitHub.
    return 'waiting for owner merge';
  }
  if (decision !== 'merged') return decision;
  const revision = pr.merge_commit_sha;
  if (!/^[a-f0-9]{40}$/.test(revision) || (state.merge && state.merge !== revision)) return 'merge changed';
  // The permanent GitHub user ID of pushpsood. Never trust a webhook actor, display
  // name, or merge commit author. Preserve previously checkpointed merge evidence.
  if (!state.merge && (pr.merged_by?.type !== 'User' || pr.merged_by.id !== 48652538)) return 'blocked';
  state.merge = revision;
  if (!state.resolved) {
    const release = await io.released(revision);
    if (!release) return 'awaiting gamma verification';
    const replay = await io.replay(revision);
    if (replay === false) return 'gamma replay failed';
    if (!replay || !(await io.current(revision))) return 'awaiting gamma replay';
    if (!(await io.resolve({ revision, release, replay }))) return 'ticket changed';
    Object.assign(state, { resolved: true, release, replay });
    await io.save();
  }
  if (!(await io.notify(state))) return 'email pending';
  state.done = true;
  await io.save();
  return 'complete';
}
