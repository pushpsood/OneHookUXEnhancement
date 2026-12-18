import { envelope } from './api-replay.mjs';

export const candidateRunner = {
  branch: 'refs/heads/codex/feedback-conversation-proof',
  sha: 'b251e3f2cdc8bdee71197fdadeb764e1fa1e3425',
};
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
    job.runner !== candidateRunner.sha ||
    job.run !== s.proofRun ||
    s.proving !== head ||
    job.head !== head ||
    job.base !== base
  )
    return false;
  return job.digest === candidateParams(s, head, base).digest;
}

export async function checkCandidate(build, run, params, count, read) {
  const metadata = build?.templateParameters;
  if (
    !id(run) ||
    build?.id !== run ||
    build.deleted ||
    build.reason === 'pullRequest' ||
    build.definition?.id !== 4 ||
    build.repository?.id !== 'pushpsood/OneHookUXEnhancement' ||
    build.sourceBranch !== candidateRunner.branch ||
    build.sourceVersion !== candidateRunner.sha ||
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
    previous.runner !== candidateRunner.sha ||
    previous.digest !== params.digest
  ) {
    const next = await io.launch(candidateRunner, params);
    if (!id(next?.id)) throw Error('Missing candidate run');
    delete s.investigation.retryProof;
    delete s.candidateProof;
    s.proving = head;
    s.proofRun = next.id;
    s.candidateJob = { run: next.id, base, head, runner: candidateRunner.sha, digest: params.digest };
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
