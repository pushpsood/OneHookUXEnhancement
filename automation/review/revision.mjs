import { planEdit } from './policy.mjs';
import { commit, inspectSource, suggest } from './proposal.mjs';

export async function revise({ gh, azure, binding: b, sha, reviews, s, allowed }) {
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
  const files = await inspectSource(gh, sha, b.scenario ?? 'discover', s?.report?.diagnosis?.focus);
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
