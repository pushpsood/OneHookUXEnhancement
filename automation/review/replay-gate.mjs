import { envelope } from './api-replay.mjs';

export const replayTask = 'Replay ticket conversation against gamma API';
const id = (n) => Number.isSafeInteger(n) && n > 0;
const repo = 'pushpsood/OneHookUXEnhancement';
const same = (a, b) =>
  a && Object.keys(a).length === Object.keys(b).length && Object.entries(b).every(([k, v]) => a[k] === v);

// The run must be the one requested by this case under its lease. Searching for
// a successful job on the same commit would allow borrowing unrelated evidence.
async function check(s, io, mode, revision, diagnostic = false) {
  const slot = mode === 'reproduce' ? 'baselineJob' : 'replayJob';
  const params = envelope(s.report.key, revision, mode, s.plan);
  if (!s[slot]) {
    const run = await io.launch(params);
    if (!id(run?.id)) throw Error('Missing replay run ID');
    s[slot] = { run: run.id, revision, digest: params.digest };
    await io.save();
    return null;
  }
  const job = s[slot];
  if (!id(job.run) || job.digest !== params.digest || job.revision !== revision) return false;
  const build = await io.get(job.run);
  if (
    !build ||
    build.id !== job.run ||
    build.deleted ||
    build.reason === 'pullRequest' ||
    build.definition?.id !== 3 ||
    build.repository?.id !== repo ||
    build.sourceBranch !== io.pins.branch ||
    build.sourceVersion !== io.pins.replay ||
    !same(build.templateParameters, params)
  )
    return false;
  if (build.status !== 'completed') return null;
  if (
    diagnostic &&
    mode === 'reproduce' &&
    build.result === 'failed' &&
    (await io.satisfied?.(build, replayTask))
  )
    return 'satisfied';
  if (build.result !== 'succeeded' || !(await io.confirmed(build, replayTask, job.digest))) return false;
  return { ...job, runner: io.pins.replay };
}

function bound(s) {
  const b = s.baseline;
  return !!(
    b &&
    id(b.run) &&
    s.plan &&
    b.digest === envelope(b.ticket, b.revision, 'reproduce', s.plan).digest &&
    (s.report.key === b.ticket || (s.related && b.group === s.report.group))
  );
}
export async function before(s, io) {
  if (s.baseline) return bound(s);
  // Never manufacture a failing baseline from the already-merged fix.
  if (s.merge || s.resolved) return false;
  if (!s.plan) {
    s.plan = await io.plan(s.report);
    if (!s.plan) return false;
    await io.save();
  }
  const revision = s.baselineJob?.revision ?? (await io.currentRevision());
  const proof = await check(s, io, 'reproduce', revision);
  if (!proof) return proof;
  s.baseline = { ...proof, ticket: s.report.key, group: s.report.group };
  await io.save();
  return true;
}
export async function verify(s, sha, io) {
  if (!bound(s) || s.baseline.revision === sha || s.baseline.runner !== io.pins.replay) return false;
  return check(s, io, 'verify', sha);
}
export function validProof(s, proof) {
  const r = proof?.replay;
  return Boolean(
    id(proof?.release) &&
    r &&
    id(r.run) &&
    r.run === s.replayJob?.run &&
    bound(s) &&
    r.runner === s.baseline.runner &&
    r.run !== s.baseline.run &&
    r.revision === proof.revision &&
    r.revision !== s.baseline.revision &&
    r.digest === s.replayJob.digest &&
    r.digest === envelope(s.report.key, proof.revision, 'verify', s.plan).digest,
  );
}
export async function linked(s, parent, io) {
  if (
    !parent.resolved ||
    !parent.merge ||
    s.report.group !== parent.report?.group ||
    !validProof(parent, { release: parent.release, revision: parent.merge, replay: parent.replay })
  )
    return false;
  // Exact duplicates share the original pre-fix experiment only. Each rating
  // gets its own post-fix run, index, conditional write and signed-in session.
  s.plan ??= parent.plan;
  s.baseline ??= parent.baseline;
  return verify(s, parent.merge, io);
}

// An experiment has a separate job namespace. It cannot become a baseline,
// satisfy validProof, or be attached to a PR, including on retries.
export async function experimentRun(s, research, key, plan, mode, io) {
  const slot = mode === 'reproduce' ? 'baselineJob' : 'replayJob';
  const probe = { report: s.report, plan, [slot]: research[key] };
  return check(
    probe,
    {
      ...io,
      save: async () => {
        research[key] = probe[slot];
        await io.save();
      },
    },
    mode,
    research.revision,
    true,
  );
}
