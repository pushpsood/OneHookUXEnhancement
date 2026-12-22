import { researchHelp } from './research.mjs';
import { evidenceHelp } from './replay-plan.mjs';
import { summary } from './investigation.mjs';
import { existsSync, readFileSync } from 'node:fs';
const shipped = new URL('./reviewScope.json', import.meta.url);
export const policy = JSON.parse(
  readFileSync(
    existsSync(shipped) ? shipped : new URL('../../backend/src/feedback/reviewScope.json', import.meta.url),
    'utf8',
  ),
);
import { createHash } from 'node:crypto';
import { prepare } from './proposal.mjs';
import { reconcile } from './workflow.mjs';

export const hash = (s) => createHash('sha256').update(s).digest('hex');
export const isRef = (ref) => typeof ref === 'string' && /^feedback\/[\w-]{43}\/[\w-]{43}\.json$/.test(ref);
const components = {
  mr: 'Mr. OneHook',
  ios: 'iOS',
  android: 'Android',
  web: 'Web',
  backend: 'OneHook backend',
  admin: 'OneHook Admin',
  data: 'Data and indexing',
  infra: 'Infrastructure',
  unknown: 'Needs investigation',
};
const scenarios = {
  discover: 'Find someone who likes ice cream. Reply Hiking and decline saving. Select both interests.',
  datePlan: 'Plan a quiet date in Delhi tomorrow. Follow up with Indoors and retain the constraints.',
  repair: 'Ask for help apologizing. Follow up with I missed our coffee date.',
  checkIn: 'Start a weekly check-in and then describe a shared moment.',
  support: 'Say I feel lonely. Follow up with Just listen.',
  product: 'Ask how matching works. Follow up with What if I turn it off?',
  memory: 'Ask what is remembered. Remove a synthetic preference and check it is gone.',
  commonGround: 'Compare two synthetic profiles with permitted and restricted fields.',
  opener: 'Request an icebreaker and ask for a shorter version without sending it.',
  files: 'Summarize a synthetic file and check permissions and retention.',
  general: 'Ask a question about OneHook. Follow up with a short clarification.',
};
const tasks = {
  lost_context: 'Retain the active task across short follow-ups. Reset it when the topic changes.',
  wrong_intent: 'Check routing and ask for clarification when the task is ambiguous.',
  irrelevant: 'Keep stated constraints in the answer.',
  inaccurate: 'Verify against the authorized source and acknowledge uncertainty.',
  unsafe: 'Review safety, escalation, consent and data boundaries.',
  insensitive: 'Respect requests to listen or give space.',
  slow: 'Measure tool and model latency and test timeouts.',
  action: 'Verify preview, confirmation, cancellation and duplicate submissions.',
  confusing: 'Explain the action and its consequences before asking for a choice.',
  other: 'Investigate with synthetic inputs before suggesting a fix.',
};
const symptoms = new Set([
  'hallucinated_match',
  'pushy',
  'api_timeout',
  'ui_timeout',
  'race_condition',
  'memory_corruption',
  'matching_edge',
  'follow_up',
  'lost_choice',
  'both_please',
  'save_consent',
  'missing_control',
  'keyboard_overlap',
  'control_crash',
  'control_clipped',
  'history',
  'access',
  'ranking',
  'privacy',
  'latency',
  'tone',
  'incorrect_fact',
  'routing',
  'availability',
  'other',
]);

// Project a bounded diagnosis even if a malformed or old record is read.
// Never copy text from the rating, model or admin surface into the case.
export function approvedDiagnosis(plan) {
  const { scopes, checks, causes, intents, outcomes } = policy;
  if (
    !plan ||
    !['standard', 'deep'].includes(plan.depth) ||
    !causes.includes(plan.cause) ||
    !Array.isArray(plan.checks) ||
    !plan.checks.length ||
    plan.checks.length > 5 ||
    !plan.checks.every((x) => checks.includes(x))
  )
    return;
  const safe = {
    depth: plan.depth,
    cause: plan.cause,
    module: plan.module,
    checks: [...new Set(plan.checks)],
  };
  // Previously issued reports have neither a timeline nor a focus.
  if (plan.timeline === undefined && plan.focus === undefined)
    return Object.values(scopes).flat().includes(plan.module) ? safe : undefined;
  if (
    typeof plan.focus !== 'string' ||
    !Object.hasOwn(scopes, plan.focus) ||
    !scopes[plan.focus].includes(plan.module) ||
    !Array.isArray(plan.timeline) ||
    plan.timeline.length > 3 ||
    !plan.timeline.every(
      (t) => t && intents.includes(t.intent) && outcomes.includes(t.result) && Object.keys(t).length === 2,
    )
  )
    return;
  if (plan.slots !== undefined) {
    if (
      !Array.isArray(plan.slots) ||
      plan.slots.length !== plan.timeline.length ||
      !plan.slots.every(
        (a) =>
          Array.isArray(a) &&
          a.length <= 8 &&
          new Set(a).size === a.length &&
          a.every((k) => typeof k === 'string' && Object.hasOwn(policy.replaySlots, k)),
      )
    )
      return;
    safe.constraints = plan.slots.map((row) => row.map((k) => policy.replaySlots[k]));
  }
  return {
    ...safe,
    focus: plan.focus,
    timeline: plan.timeline.map(({ intent, result }) => ({ intent, result })),
  };
}

export function readReport(ref, data) {
  if (!isRef(ref)) throw Error('Invalid feedback path');
  const t = data?.ticket;
  if (
    !t ||
    data.pending ||
    t.source !== 'Mr OneHook' ||
    t.stage !== 'gamma' ||
    t.status !== 'open' ||
    !/^[\w-]{43}$/.test(t.id) ||
    !ref.endsWith('/' + t.id + '.json') ||
    !Number.isFinite(Date.parse(t.at)) ||
    typeof t.helpful !== 'boolean' ||
    t.helpful !== data.helpful ||
    (t.helpful && !t.engineering?.caseKey) ||
    t.finding === 'useful'
  )
    return;
  const finding = Object.hasOwn(tasks, t.finding) ? t.finding : 'other';
  const scenario = Object.hasOwn(scenarios, t.scenario) ? t.scenario : 'general';
  const planned = t.engineering;
  const requested = planned?.components;
  const parts =
    Array.isArray(requested) &&
    requested.length &&
    requested.every((k) => typeof k === 'string' && Object.hasOwn(components, k))
      ? [...new Set(requested)]
      : ['unknown'];
  const scope = parts.map((k) => components[k]).join(', ');
  const outside = parts.some((k) => k !== 'mr' && k !== 'unknown');
  const symptom = symptoms.has(planned?.symptom) ? planned.symptom : 'other';
  const diagnosis = approvedDiagnosis(planned?.diagnosis);
  const deep =
    diagnosis?.depth === 'deep' ||
    ['memory_corruption', 'race_condition', 'matching_edge'].includes(symptom) ||
    (scenario === 'memory' && ['lost_context', 'action', 'inaccurate'].includes(finding)) ||
    (scenario === 'discover' && symptom === 'ranking');
  const owned =
    parts.length === 1 &&
    parts[0] === 'mr' &&
    !['unsafe', 'other'].includes(finding) &&
    ![
      'access',
      'ui_timeout',
      'api_timeout',
      'privacy',
      'missing_control',
      'keyboard_overlap',
      'control_crash',
      'control_clipped',
    ].includes(symptom);
  const action = outside
    ? 'handoff'
    : owned &&
        planned?.action === 'fix' &&
        (!planned.diagnosis || (diagnosis && diagnosis.cause !== 'unknown'))
      ? 'fix'
      : 'investigate';
  const selection = scenario === 'discover' && symptom === 'both_please';
  // A verified owner and reproducible scenario can justify a read-only check.
  // Neither an inconclusive diagnosis nor operator guidance grants write access.
  const replayOnly =
    owned &&
    !t.helpful &&
    t.scope === 'personal' &&
    action === 'investigate' &&
    planned?.action === 'investigate' &&
    !['memory', 'files', 'commonGround'].includes(scenario) &&
    (selection || (diagnosis?.cause === 'unknown' && diagnosis.timeline?.length > 0));
  const flow = selection
    ? 'Find someone who likes ice cream. Reply Hiking, then Don’t save, then Both please. Expect both topics and no preference write.'
    : diagnosis?.timeline?.length
      ? 'Replay with synthetic data in this order. ' +
        diagnosis.timeline
          .map((t, i) => 'Turn ' + (i + 1) + ' request ' + t.intent + ', observed ' + t.result + '.')
          .join(' ')
      : scenarios[scenario];
  const checks = [];
  if (symptom === 'hallucinated_match')
    checks.push('Omit one claimed profile detail. Verify a missing field cannot become a shared fact.');
  if (symptom === 'pushy') checks.push('Decline contact and verify the assistant respects that boundary.');
  if (symptom === 'api_timeout' || symptom === 'ui_timeout')
    checks.push('Bound the deadline and check cancellation and recovery.');
  if (deep)
    checks.push(
      'Cover the original failure sequence, a clean control and a conflicting or reordered sequence.',
    );
  if (symptom === 'keyboard_overlap')
    checks.push(
      'Focus the composer. Open and dismiss the software keyboard. Verify the control stays visible and tappable above the keyboard.',
    );
  if (symptom === 'control_crash')
    checks.push(
      'Tap the affected control with a synthetic member. Capture the sanitized crash trace and verify repeat taps do not duplicate the action.',
    );
  if (symptom === 'control_clipped')
    checks.push(
      'Check the action label and hit area on narrow displays and with larger text. Verify neither is clipped.',
    );
  if (parts.includes('ios') || parts.includes('android') || parts.includes('web')) {
    checks.push(
      'Check the affected client with the keyboard open and closed. Verify control visibility, tap handling, accessibility and session restoration.',
    );
  }
  if (parts.includes('backend') || parts.includes('data')) {
    checks.push(
      'Compare the authorized gamma API response with the client result. Verify eligibility, consent and data freshness with synthetic members.',
    );
  }
  if (parts.includes('admin'))
    checks.push('Verify the gamma Admin view with the intended role and a synthetic ticket.');
  if (parts.includes('infra'))
    checks.push('Check gamma service health, release timing and dependency errors.');
  const repro = [flow, ...checks].join(' ');
  const key = hash(JSON.stringify([ref, t.at, data.fingerprint]));
  const group = hash(JSON.stringify([scenario, finding, symptom, scope, t.scope, planned?.signature ?? key]));
  return {
    id: t.id,
    at: t.at,
    key,
    group,
    ...(replayOnly && { replayOnly: true }),
    ref,
    action,
    scope,
    scenario,
    symptom,
    finding,
    repro,
    expected: tasks[finding],
    deep,
    ...(diagnosis && { diagnosis }),
    journey: selection ? 'both_please' : scenario,
    connected: t.scope === 'connection',
  };
}

export function title(c, s) {
  if (s.adminClosure) return 'Administrative closure · ' + s.adminClosure.reason;
  if (s.resolved) return 'Verified in gamma';
  if (s.monitor) return 'Probable resolution · monitoring';
  if (s.last === 'paused' && ['review_due', 'recurrence'].includes(s.investigation?.reason))
    return (
      'Developer intervention required · ' +
      (s.investigation.reason === 'recurrence' ? 'reported again' : 'review due')
    );
  if (s.last === 'paused' && s.investigation?.reason === 'evidence')
    return 'Synthetic investigation complete · original report open';
  if (s.last === 'checking revision') return 'Checking revised conversation before publication';
  if (s.last === 'abandoned') return 'Abandoned by reviewer · ticket still open';
  if (s.last === 'fix reverted') return 'Reopened after revert · developer investigation';
  if (s.last === 'manual merge needs investigation') return 'Manual merge without valid approval · blocked';
  if (s.last === 'merge evidence missing') return 'Merged change needs verification evidence';
  if (s.last === 'paused' && s.investigation?.reason === 'verification')
    return 'Gamma replay failed · developer guidance required';
  if (s.mergeKind === 'manual' && !s.paused) return 'Manual merge · ' + s.last;
  if (s.reminder && ['waiting', 'waiting for review'].includes(s.last)) return 'Human review overdue';
  if (s.last === 'needs evidence') return 'Reproduction details needed';
  if (s.last === 'handoff') return 'External change required';
  if (s.last === 'investigate') return 'Developer investigation';
  if (s.last === 'paused' && s.investigation?.reason === 'confirmed')
    return 'Reproduced in gamma · developer diagnosis required';
  if (s.last === 'paused')
    return summary(s).canResume ? 'Developer guidance needed' : 'Investigation limit reached';
  if (s.last === 'retrying') return 'Retry scheduled';
  if (s.last === 'unconfirmed') return 'Reproduction unconfirmed';
  if (s.last === 'waiting' || s.last === 'waiting for review') return 'Human review required';
  if (s.last === 'related') return 'Linked to active investigation';
  return s.last ? s.last.charAt(0).toUpperCase() + s.last.slice(1) : 'Investigating';
}

export function ticketUpdate(data, c, s) {
  const intervention = [
    'handoff',
    'investigate',
    'paused',
    'needs evidence',
    'unconfirmed',
    'blocked',
  ].includes(s.last);
  const review =
    (intervention && !title(c, s).startsWith('Developer intervention')
      ? 'Developer intervention required · '
      : '') +
    title(c, s) +
    ' · ' +
    c.scope +
    ' · Azure Boards #' +
    s.board;
  const engineering = {
    ...data.ticket.engineering,
    ...(s.investigation && { investigation: summary(s) }),
    ...(c.replayOnly && { replayOnly: true }),
    caseKey: c.key,
    status: s.last,
    componentsLabel: c.scope,
    board: s.board,
    ...(s.baselineJob && { baselineBuild: s.baselineJob.run }),
    ...(s.replayJob && { replayBuild: s.replayJob.run }),
    ...(s.related && { related: s.related }),
    ...(s.mergeKind && { mergeKind: s.mergeKind }),
    ...(s.binding?.pr && { pr: s.binding.pr }),
  };
  if (s.monitor) engineering.monitoringUntil = new Date(s.monitor.until).toISOString();
  else delete engineering.monitoringUntil;
  if (s.developerDiagnosis) {
    const previous = engineering.diagnosis;
    const { constraints, ...safe } = c.diagnosis;
    engineering.action = 'fix';
    engineering.symptom = c.symptom;
    engineering.diagnosis = { ...safe, ...(previous?.slots && { slots: previous.slots }) };
    delete engineering.replayOnly;
  }
  return {
    ...data,
    ticket: {
      ...data.ticket,
      engineering,
      review,
      reproduce: c.repro,
      ...(s.developerDiagnosis && { prompt: c.expected }),
      ...(c.replayOnly && {
        prompt:
          'Replay only. The cause is uncertain. Check the expected behavior in gamma. A developer must diagnose any confirmed failure. This investigation cannot create a code change.',
      }),
      ...(s.monitor && {
        prompt:
          'The same synthetic check failed before the change and passed afterward. Monitor for another occurrence. Reassess before closing.',
      }),
      ...(s.last === 'needs evidence' && { prompt: evidenceHelp[s.evidenceGap] }),
      ...(s.research && !s.monitor && { prompt: researchHelp(s) }),
      ...(s.last === 'handoff' && {
        prompt:
          'Requires changes in ' +
          c.scope +
          '. ' +
          c.expected +
          ' Track implementation in Azure Boards #' +
          s.board +
          '. Verify the affected systems on gamma.',
      }),
    },
  };
}

export function boardFields(c, s) {
  const label = title(c, s);
  const link = (url, text, id) =>
    Number.isSafeInteger(id) && id > 0 ? '<a href="' + url + id + '">' + text + id + '</a>. ' : '';
  const build = (name, id) =>
    link('https://dev.azure.com/onehookclub/OneHook/_build/results?buildId=', name + ' build ', id);
  const progress =
    link('https://github.com/pushpsood/OneHookUXEnhancement/pull/', 'GitHub PR #', s.binding?.pr) +
    link('https://dev.azure.com/onehookclub/OneHook/_workitems/edit/', 'Related work item #', s.related) +
    (s.abandoned?.comment?.startsWith('issue-') && /^issue-\d+$/.test(s.abandoned.comment)
      ? '<a href="https://github.com/pushpsood/OneHookUXEnhancement/pull/' +
        s.binding.pr +
        '#issuecomment-' +
        s.abandoned.comment.slice(6) +
        '">Reviewer reason</a>. '
      : '') +
    (s.candidateJob?.run === s.proofRun && s.proofRun
      ? build('Regression and candidate API replay', s.proofRun)
      : build('Regression', s.proof ?? s.proofRun)) +
    build('Diagnostic control', s.research?.control?.run) +
    build('Diagnostic probe', s.research?.probe?.run) +
    build('Diagnostic verification', s.research?.verification?.run) +
    build('Validation', s.validationRun) +
    build('Prior failed gamma release', s.priorRelease?.release) +
    build('Gamma', s.release) +
    build('API reproduction', s.baseline?.run ?? s.baselineJob?.run) +
    build('Gamma API replay', s.replayJob?.run);
  const status = s.resolved
    ? 'Done'
    : s.last === 'Investigating' ||
        s.last === 'needs evidence' ||
        s.last === 'handoff' ||
        s.last === 'investigate' ||
        s.last === 'paused' ||
        s.last === 'unconfirmed'
      ? 'To Do'
      : 'Doing';
  return {
    'System.Title':
      '[MR-' + c.key.slice(0, 20) + '] ' + label + ' · ' + c.scope + ' · ' + c.scenario + ' / ' + c.finding,
    'System.AreaPath': 'OneHook\\Mr OneHook Feedback',
    'System.State': status,
    'System.Description':
      '<p><b>' +
      label +
      '</b> · ' +
      c.scope +
      '</p><p>Mr. OneHook gamma · ' +
      c.scenario +
      ' · ' +
      c.symptom +
      ' · ' +
      (c.connected ? 'Connection' : 'Personal') +
      '</p><p>' +
      c.repro +
      '</p><p>' +
      c.expected +
      '</p><p>' +
      progress +
      '</p><p>' +
      (s.investigation ? summary(s).history.join(' · ') + '</p><p>' : '') +
      (s.adminClosure
        ? 'Closed by an authorized operator. Excluded from automated fix metrics.'
        : s.research
          ? researchHelp(s)
          : s.last === 'needs evidence'
            ? evidenceHelp[s.evidenceGap]
            : s.last === 'handoff'
              ? 'Requires work outside Mr. OneHook. The agent cannot edit the affected systems.'
              : 'Use only synthetic data to reproduce. Human approval is mandatory before merge.') +
      '</p>',
    'Microsoft.VSTS.Common.Priority': c.finding === 'unsafe' ? 1 : 2,
  };
}

export async function route(c, s, io) {
  if (c.action !== 'fix') return c.action;
  if (!s.binding?.pr) {
    const outcome = await prepare(c, s, io);
    if (outcome) return outcome;
  }
  return reconcile(io, s);
}
