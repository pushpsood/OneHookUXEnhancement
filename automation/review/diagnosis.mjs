import { envelope } from './api-replay.mjs';
import { limits, note } from './investigation.mjs';

// A developer can authorize one diagnosed, reproduced defect when deploying
// the gamma worker. No Board field, model output, HTTP body, queue message or
// ordinary guidance can supply this instruction. There is no default permit.
export async function acceptDiagnosis(s, permit, io, now = Date.now()) {
  const c = s.report,
    j = s.investigation,
    b = s.baseline;
  if (
    !permit ||
    permit.remedy !== 'date_constraints' ||
    !Number.isSafeInteger(permit.expires) ||
    permit.expires <= now ||
    permit.expires > now + 3600_000 ||
    !c?.key ||
    permit.key !== c.key ||
    !Number.isSafeInteger(s.board) ||
    permit.board !== s.board ||
    !s.paused ||
    !s.finished ||
    s.last !== 'paused' ||
    j?.reason !== 'confirmed' ||
    permit.cycle !== j.cycle ||
    j.cycle >= limits.cycles ||
    j.calls >= limits.calls ||
    j.tokens >= limits.tokens ||
    j.runs >= limits.runs ||
    s.head ||
    s.proposal ||
    s.binding.pr ||
    s.related ||
    s.merge ||
    s.resolved ||
    s.done ||
    s.needs?.length ||
    s.developerDiagnosis ||
    c.action !== 'investigate' ||
    !c.replayOnly ||
    c.scenario !== 'datePlan' ||
    s.binding.scenario !== 'datePlan' ||
    c.connected ||
    c.scope !== 'Mr. OneHook' ||
    c.diagnosis?.cause !== 'unknown' ||
    !b ||
    !s.plan ||
    b.ticket !== c.key ||
    b.run !== permit.baseline ||
    b.run !== s.baselineJob?.run ||
    b.digest !== permit.digest ||
    b.digest !== s.baselineJob.digest ||
    b.digest !== envelope(c.key, b.revision, 'reproduce', s.plan).digest ||
    !Number.isSafeInteger(permit.repeat) ||
    permit.repeat <= b.run ||
    !/^[a-f0-9]{40}$/.test(permit.revision)
  )
    return false;
  const current = await io.latest(c.ref);
  if (
    !current ||
    current.key !== c.key ||
    current.ref !== c.ref ||
    current.id !== c.id ||
    current.scenario !== c.scenario ||
    current.scope !== c.scope ||
    current.connected ||
    current.action !== 'investigate' ||
    !current.replayOnly ||
    current.diagnosis?.cause !== 'unknown'
  )
    return false;
  // Compare both job envelopes, including the complete unchanged synthetic
  // conversation and all of its assertions, before any GitHub session exists.
  if (
    !(await io.confirm(b.run, b.digest)) ||
    !(await io.confirm(permit.repeat, envelope(c.key, permit.revision, 'reproduce', s.plan).digest)) ||
    !(await io.live(permit.revision))
  )
    return false;

  s.developerDiagnosis = {
    remedy: permit.remedy,
    prior: c.diagnosis,
    revision: permit.revision,
    repeat: permit.repeat,
    baseline: b.run,
    at: now,
  };
  c.diagnosis = {
    ...current.diagnosis,
    focus: 'datePlan',
    module: 'dateIntent',
    cause: 'routing',
    depth: 'deep',
    checks: [...new Set(['honor_filters', ...current.diagnosis.checks])].slice(0, 5),
  };
  c.action = 'fix';
  c.deep = true;
  delete c.replayOnly;
  c.symptom = 'routing';
  c.expected =
    'Retain the city, requested diet and explicit spending limit in a practical date idea. Avoid unverifiable prices or menu claims.';
  c.repro =
    'Plan a date with both a dietary constraint and a numeric budget. Test the diet before the word date and after the city. Also check an ordinary request and a changed constraint.';
  j.cycle++;
  j.reason = 'diagnosed';
  j.guidance = { focus: 'routing', expectation: 'honor_filters' };
  note(s, 'diagnosed', { code: permit.remedy, run: permit.repeat });
  s.last = 'diagnosed';
  s.paused = s.finished = false;
  return true;
}
