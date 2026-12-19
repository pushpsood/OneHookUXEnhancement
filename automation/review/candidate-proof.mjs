import { envelope } from './api-replay.mjs';

export const candidateRunner = {
  branch: 'refs/heads/codex/feedback-conversation-proof',
  sha: 'b251e3f2cdc8bdee71197fdadeb764e1fa1e3425',
};
const followupRunner = { ...candidateRunner, sha: '8db62589caffce65a2db37b76a4a9a9c1d15dc7b' };
export const runnerFor = (s) => (s.priorRelease ? followupRunner : candidateRunner);
export const regressionTask = 'Prove regression before and after the proposed edit';
export const candidateTask = 'Replay ticket conversation against candidate API';

const commit = (value) => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const id = (value) => Number.isSafeInteger(value) && value > 0;
export function candidateParams(s, after, before = s.binding.base) {
  const baseline = s.baseline;
  if (
    !commit(before) ||
    !commit(after) ||
    before === after ||
    !s.plan ||
    !id(baseline?.run) ||
    baseline.ticket !== s.report.key ||
    baseline.digest !== envelope(s.report.key, baseline.revision, 'reproduce', s.plan).digest
  )
    throw Error('Missing original conversation');
  const { ticket, script, digest } = envelope(s.report.key, after, 'verify', s.plan);
  return { before, after, ticket, script, digest };
}

export function proved(s, head, base = s.binding.base) {
  const job = s.candidateProof;
  if (
    !id(job?.run) ||
    job.runner !== runnerFor(s).sha ||
    job.run !== s.proofRun ||
    s.proving !== head ||
    job.head !== head ||
    job.base !== base
  )
    return false;
  return job.digest === candidateParams(s, head, base).digest;
}

export async function checkCandidate(build, run, params, count, read, runner = candidateRunner) {
  const metadata = build?.templateParameters;
  if (
    !id(run) ||
    build?.id !== run ||
    build.deleted ||
    build.reason === 'pullRequest' ||
    build.definition?.id !== 4 ||
    build.repository?.id !== 'pushpsood/OneHookUXEnhancement' ||
    build.sourceBranch !== runner.branch ||
    build.sourceVersion !== runner.sha ||
    !metadata ||
    Object.keys(metadata).length !== Object.keys(params).length ||
    !Object.entries(params).every(([k, v]) => metadata[k] === v)
  )
    return false;
  if (build.status !== 'completed') return null;
  if (build.result !== 'succeeded') return false;
  const path = 'build/builds/' + run;
  const { records } = await read(path + '/timeline');
  let log;
  for (const name of [regressionTask, candidateTask]) {
    const steps = records.filter((r) => r.type === 'Task' && r.name === name);
    if (
      steps.length !== 1 ||
      steps[0].state !== 'completed' ||
      steps[0].result !== 'succeeded' ||
      !id(steps[0].log?.id)
    )
      return false;
    log = steps[0].log.id;
  }
  const lines = (await read(path + '/logs/' + log)).value;
  return (
    lines.filter((row) => row.endsWith('Candidate API verified ' + count + ' turns ' + params.digest))
      .length === 1
  );
}

// Reserve one build per immutable candidate. Neither an earlier successful job
// nor a run found by searching on branch/commit can authorize publication.
export async function proveCandidate(s, head, base, io) {
  base ??= s.binding.base;
  const params = candidateParams(s, head, base);
  const previous = s.candidateJob;
  if (
    s.investigation.retryProof ||
    !previous ||
    previous.base !== base ||
    previous.head !== head ||
    previous.runner !== runnerFor(s).sha ||
    previous.digest !== params.digest
  ) {
    const next = await io.launch(runnerFor(s), params);
    if (!id(next?.id)) throw Error('Missing candidate run');
    delete s.investigation.retryProof;
    delete s.candidateProof;
    s.proving = head;
    s.proofRun = next.id;
    s.candidateJob = { run: next.id, base, head, runner: runnerFor(s).sha, digest: params.digest };
    await io.save();
    return null;
  }
  const run = previous.run;
  if (s.proofRun !== run || s.proving !== head) return false;
  const result = await checkCandidate(
    await io.read('build/builds/' + run),
    run,
    params,
    s.plan.turns.length,
    io.read,
    runnerFor(s),
  );
  if (!result) return result;
  s.candidateProof = { ...previous };
  return run;
}

// A revision is a Git commit without a public branch update until both proofs pass.
// On a duplicate webhook, reuse the commit and the reserved build.
export async function publishRevision(s, base, request, create, io) {
  const from = s.head;
  let staged = s.prepared;
  if (!staged || staged.from !== from || staged.request !== request || staged.base !== base) {
    const to = await create();
    if (!commit(to) || to === from) return null;
    staged = s.prepared = { from, to, base, request };
    await io.save();
  }
  const proof = await io.prove(staged.to, base);
  if (proof === null) return { pending: true };
  if (!proof || proof !== s.proofRun || !proved(s, staged.to, base)) return null;
  staged.proof = proof;
  await io.save();
  if (!(await io.current(from, base))) return null;
  await io.publish(staged.to);
  return staged.to;
}

export function candidateStatus(s) {
  if (!commit(s.head)) return {};
  return {
    apiProof: s.candidateProof?.run,
    staging: s.prepared?.from === s.head ? s.prepared.to : undefined,
  };
}

// Historical audit is read-only and cannot grant permission on an active case.
export function historicalProof(s, enabled) {
  return enabled === false && s.done === true && s.resolved === true && !s.candidateJob && !s.candidateProof;
}

// A failed post-merge suite needs a new branch and fresh approval. The original
// replay, investigation budget and prior release evidence belong to the ticket.
export async function retryRelease(s, permit, io, now = Date.now()) {
  const b = s.binding;
  if (
    permit?.remedy !== 'release_regression' ||
    !id(permit.release) ||
    !Number.isSafeInteger(permit.expires) ||
    permit.expires <= now ||
    permit.expires > now + 3600000 ||
    permit.key !== s.report.key ||
    permit.board !== s.board ||
    permit.pr !== b.pr ||
    permit.merge !== s.merge ||
    permit.digest !== s.baseline?.digest ||
    s.baseline?.ticket !== s.report.key ||
    !commit(permit.head) ||
    s.priorRelease ||
    s.related ||
    s.replayJob ||
    s.done ||
    s.finished ||
    s.resolved ||
    s.paused ||
    s.hold ||
    s.report.scope !== 'Mr. OneHook' ||
    s.report.action !== 'fix' ||
    s.last !== 'gamma deployment failed' ||
    !commit(s.merge) ||
    s.merge === permit.head ||
    !proved(s, s.head) ||
    s.proof !== s.proofRun ||
    !id(s.validationRun) ||
    !id(b.pr) ||
    !s.investigation
  )
    return false;
  const branch = 'codex/mr-feedback-' + s.report.key.slice(0, 20) + '-retry-1';
  if (branch === b.branch || !(await io.check(branch))) return false;
  s.priorRelease = {
    pr: b.pr,
    base: b.base,
    branch: b.branch,
    head: s.head,
    merge: s.merge,
    release: permit.release,
    proof: s.candidateProof,
    validation: s.validationRun,
    mergeKind: s.mergeKind,
    reviewAfter: s.reviewAfter,
  };
  for (const field of [
    'merge',
    'mergeKind',
    'agentMerge',
    'proof',
    'proofRun',
    'proving',
    'validationRun',
    'validating',
    'validationStatus',
    'candidateJob',
    'candidateProof',
    'releaseStatus',
    'release',
    'prepared',
    'pendingComments',
    'discussion',
    'handled',
    'reminder',
    'original',
    'failed',
    'operatorReview',
    'activityFiles',
  ])
    delete s[field];
  b.base = s.priorRelease.merge;
  b.branch = branch;
  delete b.pr;
  s.head = s.proposal = permit.head;
  s.reviewAfter = now;
  s.investigation.sequence = Math.max(1, s.investigation.sequence ?? 0);
  s.last = 'retrying';
  return true;
}
