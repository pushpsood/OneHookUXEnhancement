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

// A deployment operator can spend the next cycle on a repaired transport
// when both draft calls were lost. Never replenish a lifetime reservation.
export async function resumeInterrupted(s, permit, io, now = Date.now()) {
  const j = s.investigation;
  const diagnosed = s.developerDiagnosis;
  if (
    !diagnosed ||
    !permit ||
    permit.remedy !== 'date_constraints' ||
    permit.remedy !== diagnosed.remedy ||
    !Number.isSafeInteger(permit.expires) ||
    permit.expires <= now ||
    permit.expires > now + 3600_000 ||
    !s.paused ||
    !s.finished ||
    s.last !== 'paused' ||
    s.report.action !== 'fix' ||
    s.report.replayOnly ||
    s.report.scope !== 'Mr. OneHook' ||
    s.report.connected ||
    s.report.scenario !== 'datePlan' ||
    permit.key !== s.report.key ||
    permit.board !== s.board ||
    permit.cycle !== j?.cycle ||
    j.cycle >= limits.cycles ||
    j.calls >= limits.calls ||
    j.tokens >= limits.tokens ||
    j.runs >= limits.runs ||
    j.reason !== 'budget' ||
    j.astra !== 2 ||
    j.infra !== 2 ||
    j.patches.length ||
    s.head ||
    s.proposal ||
    s.binding.pr ||
    s.merge ||
    s.related ||
    s.resolved ||
    s.done ||
    s.needs?.length ||
    permit.revision !== diagnosed.revision ||
    permit.repeat !== diagnosed.repeat ||
    permit.baseline !== s.baseline?.run ||
    permit.digest !== s.baseline.digest ||
    s.baseline.digest !== envelope(s.report.key, s.baseline.revision, 'reproduce', s.plan).digest
  )
    return false;
  const attempts = j.history.filter(
    (h) => h.cycle === j.cycle && h.event === 'inference' && h.model === 'astra',
  );
  if (attempts.length !== 2 || !attempts.every((a) => a.outcome === 'reserved')) return false;
  const latest = await io.latest(s.report.ref);
  if (
    !latest ||
    latest.key !== s.report.key ||
    latest.action !== 'fix' ||
    latest.connected ||
    latest.scope !== s.report.scope ||
    latest.scenario !== s.report.scenario ||
    latest.diagnosis?.focus !== 'datePlan' ||
    !(await io.confirm(permit.baseline, permit.digest)) ||
    !(await io.confirm(permit.repeat, envelope(permit.key, permit.revision, 'reproduce', s.plan).digest)) ||
    !(await io.live(permit.revision))
  )
    return false;
  j.cycle++;
  j.infra = j.astra = j.sol = j.plans = 0;
  j.reason = 'guided';
  note(s, 'guided', { code: 'infrastructure', outcome: 'honor_filters' });
  s.paused = s.finished = false;
  s.last = 'resuming';
  return true;
}

// Keep both the normalized replay and the originally reported word order
// in an immutable, synthetic test. No member evidence enters the source.
export const constraintTest = String.raw`import test from 'node:test';
import assert from 'node:assert/strict';
import { planningRequest } from '../knowledge/dateIntent';
import { outing } from '../knowledge/outings';

test('date planning keeps dietary and spending constraints when phrasing or the plan changes', () => {
  const original = 'Plan a date in Pune under 2000 with vegetarian food';
  const suggest = (question: string, previous?: string) => {
    const request = planningRequest(question, previous ? [{
      role: 'user', content: previous, createdAt: '2026-01-05T11:00:00Z', exchangeId: 'synthetic',
    }] : []);
    assert.equal(request?.kind, 'date');
    assert.ok(request?.city && 'city' in request.city);
    const city = request.city.city;
    const reply = outing(city, request.details, { question, shared: undefined }, false, false);
    return { city: city.name, reply };
  };
  for (const question of [
    original,
    'Plan a vegetarian date in Pune with a total budget of 2000. Just suggest a plan; keep matching off.',
  ]) {
    const { city, reply } = suggest(question);
    assert.equal(city, 'Pune');
    assert.match(reply, /\bvegetarian\b/i);
    assert.match(reply, /\b2000\b/);
    assert.doesNotMatch(reply, /agree on a spending cap/i);
  }
  const second = suggest('Plan a vegan date in Jaipur under ₹1,500');
  assert.equal(second.city, 'Jaipur');
  assert.match(second.reply, /\bvegan\b/i);
  assert.match(second.reply, /\b1,?500\b/);
  const changed = suggest('Make it vegan and under 850', original);
  assert.equal(changed.city, 'Pune');
  assert.match(changed.reply, /\bvegan\b/i);
  assert.match(changed.reply, /\b850\b/);
  assert.doesNotMatch(changed.reply, /\b(?:vegetarian|2000)\b/i);
  const control = suggest('Plan a quiet date in Pune tomorrow at 6');
  assert.doesNotMatch(control.reply, /vegetarian|vegan|spending cap|budget|₹/i);
});
`;
