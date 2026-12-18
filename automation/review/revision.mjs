import { ownerId, planEdit } from './policy.mjs';
import { envelope } from './api-replay.mjs';
import { commit, inspectSource, suggest } from './proposal.mjs';

export async function revise({ gh, azure, binding: b, sha, reviews, s, permit, allowed }) {
  const pr = 'pulls/' + b.pr;
  const feedback = [];
  for (const review of reviews) {
    if (review.comment) {
      feedback.push({ review: review.body.slice(0, 3000), path: review.path, line: review.line });
      continue;
    }
    const inline = await gh(pr + '/reviews/' + review.id + '/comments?per_page=100');
    feedback.push({
      review: review.body?.slice(0, 3000),
      comments: inline
        .filter((x) => x.user?.id === review.user.id)
        .slice(0, 6)
        .map((x) => ({ path: x.path, line: x.line, text: x.body.slice(0, 1000) })),
    });
  }
  const directed =
    s?.operatorReview?.head === sha &&
    reviews.length === 1 &&
    reviews[0].token === s.operatorReview.token &&
    reviews[0].user?.id === ownerId;
  if (
    directed &&
    (!permit ||
      permit.expires <= Date.now() ||
      permit.token !== reviews[0].token ||
      permit.head !== sha ||
      permit.key !== s.report.key ||
      permit.base !== b.base ||
      permit.pr !== b.pr)
  )
    return null;
  const dates =
    directed &&
    s.plan.turns.every((t) => t.expect.some((e) => e.kind === 'datePlan')) &&
    s.plan.turns.at(-1).expect.some((e) => e.context === true) &&
    s.report.finding === 'lost_context';
  const files = await inspectSource(
    gh,
    sha,
    b.scenario ?? 'discover',
    dates ? 'datePlan' : s?.report?.diagnosis?.focus,
  );
  if (dates) {
    if (!(await allowed())) return null;
    const patch = await dateRevision(gh, sha, files, permit);
    if (!patch || !(await allowed())) return null;
    s.activityFiles = Object.keys(patch);
    return commit(gh, sha, patch, 'Preserve explicit date activities through clarification and planning');
  }
  const plan = await suggest(
    azure,
    {
      feedback,
      files,
      guidance: s?.investigation?.guidance,
      syntheticReplay: s?.plan,
      verification:
        'The member route must pass every frozen turn with real context, final reply and no unrequested writes. A change of instructions or routing alone cannot fix a deterministic response.',
    },
    true,
    !!(s?.report?.deep || s?.investigation?.deep),
  );
  if (Array.isArray(plan.needs) && plan.needs.length) {
    s.needs = external(plan.needs);
    return null;
  }
  let patch;
  try {
    patch = planEdit(files, plan.edits);
  } catch {
    return null;
  }
  if (allowed && !(await allowed())) return null;
  const next = await commit(gh, sha, patch, 'Address human review of Mr OneHook feedback');
  const current = await gh(pr);
  if (
    current.head.sha !== sha ||
    current.state !== 'open' ||
    current.merged ||
    current.draft ||
    current.head.ref !== b.branch
  )
    return null;
  return next;
}

export function external(needs) {
  const systems = {
    ios: 'iOS',
    android: 'Android',
    web: 'Web',
    backend: 'OneHook backend',
    admin: 'OneHook Admin',
    data: 'Data and indexing',
    infra: 'Infrastructure',
  };
  return [
    ...new Set(
      needs.filter((x) => typeof x === 'string' && Object.hasOwn(systems, x)).map((x) => systems[x]),
    ),
  ];
}

// Only a short-lived operator instruction may send a previously answered
// question back for revision. No review text is interpreted as permission.
export function requestRevision(s, permit, now = Date.now()) {
  if (
    permit?.remedy !== 'review_revision' ||
    permit.key !== s.report.key ||
    permit.pr !== s.binding.pr ||
    permit.board !== s.board ||
    permit.base !== s.binding.base ||
    permit.head !== s.head ||
    s.pendingComments ||
    s.hold ||
    s.paused ||
    s.finished ||
    s.resolved ||
    s.abandoned ||
    s.merge ||
    s.report.scope !== 'Mr. OneHook' ||
    s.report.action !== 'fix' ||
    !s.plan ||
    !s.baseline ||
    s.baseline.ticket !== s.report.key ||
    s.baseline.digest !== permit.digest ||
    s.baseline.digest !== envelope(s.report.key, s.baseline.revision, 'reproduce', s.plan).digest ||
    !Number.isSafeInteger(permit.expires) ||
    permit.expires <= now ||
    permit.expires > now + 3600000 ||
    !/^line-[1-9][0-9]*$/.test(permit.comment) ||
    !/^[a-f0-9]{32}$/.test(permit.token) ||
    s.operatorReview?.token === permit.token
  )
    return false;
  const original = s.discussion?.[permit.comment];
  if (
    original?.by !== ownerId ||
    original.token !== permit.token ||
    !['question', 'explain'].includes(original.kind)
  )
    return false;
  s.pendingComments = [original.token];
  s.operatorReview = { head: s.head, token: original.token };
  s.reviewAfter = now;
  return true;
}

// A developer can provide constrained edits to already-owned date modules.
// Keep forecast transport, identity and network access outside planEdit. The
// only bridge is the exact local activity selector used by the final outing.
export async function dateRevision(gh, sha, files, permit) {
  const outings = 'backend/src/knowledge/outings.ts';
  const intent = 'backend/src/knowledge/dateIntent.ts';
  const forecast = 'backend/src/knowledge/forecast.ts';
  const patch = planEdit({ [outings]: files[outings], [intent]: files[intent] }, permit.edits);
  if (!patch[outings] || !patch[intent]) return;
  const read = await gh('contents/' + forecast + '?ref=' + sha);
  if (read.type !== 'file' || read.encoding !== 'base64' || read.size > 100000) return;
  const text = Buffer.from(read.content, 'base64').toString('utf8');
  const once = (source, anchor, change) => {
    if (source.split(anchor).length !== 2) throw Error('Activity integration changed');
    return source.replace(anchor, () => change);
  };
  patch[outings] = once(
    patch[outings],
    'function activityFor(details: string, context: ToolContext) {',
    'export function activityFor(details: string, context: ToolContext) {',
  );
  const original = `      const interest = context.shared?.interests[0] ?? context.personal?.interests?.[0];
      const lead = kind === 'date' && interest ? 'Let’s build around ' + interest + '. ' : '';`;
  const prompt = `      const preference = kind === 'date' ? activityFor(details, context) : undefined;
      const lead = preference?.reason ? preference.reason + '. ' : '';`;
  patch[forecast] = once(
    once(text, "import { outing } from './outings';", "import { activityFor, outing } from './outings';"),
    original,
    prompt,
  );
  return patch;
}
