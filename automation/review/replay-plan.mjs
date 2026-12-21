import { validatePlan } from './api-replay.mjs';

// The planner only sees the typed diagnosis and public synthetic facts. It has
// no access to source, member evidence, note text, a shell or the test login.
const instructions = [
  'Write one minimal synthetic conversation test for the OneHook personal chat JSON API. Return JSON {"turns":[{"message":"synthetic message","expect":[{"kind":"datePlan"},{"includes":"Kyoto"}]}]}.',
  'Use the diagnosed timeline in order, one request per entry. Do not repeat the observed failure as the desired result. Preserve each synthetic constraint, follow-up and boundary. No substitutions for missing history. If the issue cannot be safely tested through this API return {}.',
  'The synthetic account has matching turned off. Never ask to save, edit memory, send, confirm, upload or contact anyone. Avoid personal data, advice about danger, URLs, random invented facts and arbitrary fallback examples.',
  'Each turn must have deterministic, behavior-specific expectations. Use one key per assertion with these options only: kind (the exact nextStep.kind), topics (array of exact lower-case topic names), alternative (same format), includes (a required literal phrase in the reply), excludes (forbidden phrase), context:true (session used), browseOnly:true, noSave:true.',
  'Use the provided syntheticConstraints literals exactly at the specified turns. For lost_context include {context:true} on the final response. For honor_filters also assert every retained constraint on the final response with includes or topics.',
  'The last turn must directly test the defect and all constraints with observable evidence. Include a specific positive response anchor or exact topics. Never test just nonempty text, a generic word, a subjective quality or a paraphrase. For Discover no-save, test noSave and browseOnly. No provider-specific wording or arbitrary generated copy.',
  'An initial interest while matching is disabled returns kind interest and topics. Adding another returns kind refine with alternative. A no-save follow-up keeps the choices, selecting both returns kind interest, topics and browseOnly. A date request lacking location asks for city or town and uses kind datePlan.',
].join(' ');

async function generate(azure, evidence) {
  const response = await azure(
    'https://onehook-openai-svc-f6976.openai.azure.com/openai/v1/chat/completions',
    'https://cognitiveservices.azure.com/.default',
    'POST',
    {
      model: 'gpt-6.2-sol',
      reasoning_effort: 'low',
      max_completion_tokens: 1800,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: instructions },
        { role: 'user', content: JSON.stringify(evidence) },
      ],
    },
  );
  const choice = response?.choices?.[0];
  if (choice?.finish_reason !== 'stop' || choice.message?.refusal) return;
  try {
    return JSON.parse(choice.message.content);
  } catch {
    return;
  }
}

// Separate an absent test oracle from a failed API run. Only the latter
// can improve with a retry. Preserve the reviewed fixed Discover sequence.
export function replayGap(c) {
  if (c.scenario === 'discover' && c.symptom === 'both_please' && c.journey === 'both_please') return;
  const d = c.diagnosis;
  if (!d?.timeline?.length) return 'timeline';
  if (d.constraints?.flat().includes('unsupported')) return 'constraint';
  if (d.timeline.some(t => t.intent === 'other')) return 'intent';
  const last = d.timeline.at(-1).result;
  if (last === 'answered') return 'expectation';
  if (last === 'other') return 'observation';
  if (['timed_out', 'duplicate', 'wrong_order'].includes(last) ||
      d.checks.some(k => ['isolate_sessions', 'deduplicate', 'retry_safe', 'timeout'].includes(k))) return 'harness';
  if (c.finding === 'lost_context' && d.timeline.length < 2) return 'history';
}

export const evidenceHelp = {
  timeline: 'Supply the synthetic steps that lead to the issue.',
  constraint: 'Add a safe synthetic equivalent of the missing constraint to the replay vocabulary.',
  intent: 'Identify the intended task for each synthetic turn and where the topic changed.',
  expectation: 'The reply was classified as answered. Specify what the synthetic response should have said or done differently.',
  observation: 'Specify the observable failure and expected result on the last synthetic turn.',
  harness: 'Use an isolated synthetic test for timing, ordering or session isolation.',
  history: 'Provide the preceding synthetic turn and the fact the follow-up should retain.',
};

export async function planFor(c, azure, investigation) {
  const evidenceOnly = c.action === 'investigate' && c.replayOnly === true;
  if (
    (!evidenceOnly && c.action !== 'fix') ||
    c.connected ||
    ['files', 'commonGround', 'memory'].includes(c.scenario)
  )
    return;
  if (c.scenario === 'discover' && c.symptom === 'both_please' && c.journey === 'both_please') {
    // A developer can vary the synthetic setup, never the assertion or the rated turn.
    const focus = investigation?.guidance?.focus;
    const alternate = ['reproduction', 'routing', 'state', 'matching'].includes(focus);
    return validatePlan({
      turns: [
        {
          message: alternate
            ? investigation.cycle === 3
              ? 'Find someone who enjoys ice cream'
              : 'Find me someone who enjoys ice cream'
            : 'Find someone who likes ice cream',
          expect: [{ topics: ['ice cream'] }, { noSave: true }],
        },
        { message: 'Hiking', expect: [{ kind: 'refine' }, { alternative: ['hiking'] }, { context: true }] },
        { message: "Don't save", expect: [{ kind: 'refine' }, { browseOnly: true }, { noSave: true }] },
        {
          message: 'Both please',
          expect: [
            { kind: 'interest' },
            { topics: ['ice cream', 'hiking'] },
            { browseOnly: true },
            { noSave: true },
            { context: true },
          ],
        },
      ],
    });
  }
  const d = c.diagnosis;
  if (replayGap(c) || (d.cause === 'unknown' && !evidenceOnly)) return;
  const plan = await generate(azure, {
    scenario: c.scenario,
    finding: c.finding,
    symptom: c.symptom,
    cause: d.cause,
    checks: d.checks,
    timeline: d.timeline,
    syntheticConstraints: d.constraints,
    guidance: investigation?.guidance,
    previousUnconfirmedPlan: investigation?.previousPlan,
  });
  try {
    validatePlan(plan);
  } catch {
    return;
  }
  if (plan.turns.length !== d.timeline.length) return;
  if (investigation?.previousPlan) {
    const prior = investigation.previousPlan;
    if (
      prior.turns.length !== plan.turns.length ||
      prior.turns.every((t, i) => t.message === plan.turns[i].message)
    )
      return;
    // Only the synthetic phrasing may change. Retain every original assertion.
    for (const [i, t] of prior.turns.entries()) {
      if (
        t.expect.some((rule) => !plan.turns[i].expect.some((r) => JSON.stringify(r) === JSON.stringify(rule)))
      )
        return;
    }
  }
  const final = plan.turns.at(-1).expect;
  if (!final.some((r) => r.includes || r.topics || r.alternative || (r.kind && c.finding === 'wrong_intent')))
    return;
  if (d.checks.includes('no_write') && !final.some((r) => r.noSave)) return;
  if (c.finding === 'lost_context' && !final.some((r) => r.context)) return;
  if (d.constraints) {
    for (const [i, values] of d.constraints.entries()) {
      for (const fact of values) {
        if (!plan.turns[i].message.toLowerCase().includes(fact.toLowerCase())) return;
        if (
          d.checks.includes('honor_filters') &&
          !final.some(
            (r) =>
              r.includes?.toLowerCase().includes(fact.toLowerCase()) ||
              r.topics?.includes(fact) ||
              r.alternative?.includes(fact),
          )
        )
          return;
      }
    }
  }
  return plan;
}
