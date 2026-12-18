import { createHmac, timingSafeEqual } from 'node:crypto';

// Keep an actionable permission name without persisting the provider response,
// identities, query parameters or any supplied build inputs.
export function deniedOperation(url, method, error) {
  if (error?.typeKey !== 'AccessDeniedException') return;
  const target = new URL(url);
  if (target.hostname !== 'dev.azure.com') return;
  const action = target.pathname.split('/_apis/')[1];
  if (!/^(?:build\/builds|pipelines)(?:\/\d+)?(?:\/timeline|\/runs)?$/.test(action ?? '')) return;
  const words = String(error.message ?? '')
    .replace(/[a-z0-9_+=-]{28,}/gi, ' ')
    .match(
      /\b(?:use|view|read|queue|manage|create|authorize|administer|edit|permissions?|access|denied|pipeline|definition|library|environment|variable|group|agent|pool|build|service|endpoint|connection|protected|resource|file|secure|repository|project|check|branch|run|[a-z]+(?:builds|definition|permissions|resource|pipeline|file|variablegroup))\b/gi,
    );
  return [method, action, ...(words ?? []).slice(0, 18)].join(' ');
}

export function validSignature(bytes, signature, secret) {
  if (!secret || !/^sha256=[0-9a-f]{64}$/.test(signature ?? '')) return false;
  const expected = createHmac('sha256', secret).update(bytes).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'));
}

// Authoritative snapshots come from GitHub. A webhook is only a wake-up.
export function latestReviews(binding, reviews) {
  const latest = new Map();
  for (const r of reviews) {
    if (
      r.user?.type !== 'User' ||
      !binding.reviewers.includes(r.user.id) ||
      !['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state)
    )
      continue;
    latest.set(r.user.id, r);
  }
  return [...latest.values()];
}

// GitHub write access governs approval and merge. Keep private reviewer commands
// on their separate allowlist, even when a repository writer approves a change.
export const ownerId = 48652538;

export function authorizedMerger({ pr, writers = [] }) {
  const actor = pr.merged_by;
  return actor?.type === 'User' && Number.isSafeInteger(actor.id) &&
    (actor.id === ownerId || writers.includes(actor.id));
}

export function decide(b, pr, reviews, writers = b.reviewers) {
  if (
    pr.number !== b.pr ||
    pr.draft ||
    pr.user?.type !== 'Bot' ||
    pr.user.id !== b.bot ||
    pr.head?.repo?.id !== b.repo ||
    pr.base?.repo?.id !== b.repo ||
    pr.base.ref !== 'main' ||
    pr.head.ref !== b.branch ||
    pr.head.sha !== b.head ||
    !/^[a-f0-9]{40}$/.test(b.head) ||
    (!pr.merged && pr.base.sha !== b.base)
  )
    return 'blocked';
  if (pr.state === 'closed' && !pr.merged) return 'closed';
  const latest = latestReviews({ reviewers: writers }, reviews).filter(r => r.user.id !== pr.user.id);
  if (latest.some((r) => r.state === 'CHANGES_REQUESTED')) return 'changes';
  if (
    !latest.some(
      (r) =>
        r.state === 'APPROVED' &&
        r.commit_id === b.head &&
        (!b.reviewAfter || Date.parse(r.submitted_at) > b.reviewAfter) &&
        (!pr.merged || !pr.merged_at || Date.parse(r.submitted_at) <= Date.parse(pr.merged_at)),
    )
  )
    return 'waiting';
  return pr.merged ? 'merged' : 'approved';
}

export async function checksOK(checks, sha, azurePassed, annotations) {
  if (!azurePassed) return false;
  for (const c of checks) {
    if (c.head_sha !== sha || c.status !== 'completed') return false;
    if (c.conclusion === 'success') continue;
    if (c.app?.id !== 15368 || c.name !== 'sdk' || c.conclusion !== 'failure') return false;
    const reasons = await annotations(c.id);
    if (
      reasons.length !== 1 ||
      reasons[0].message !== 'The job was not started because your account is locked due to a billing issue.'
    )
      return false;
  }
  return true;
}

// Never apply a model-generated diff using a shell. Review edits can touch
// only specific source and test files already present in the pinned commit.
export const editable = [
  ...[
    'discover',
    'topics',
    'discoveryReview',
    'followUp',
    'support',
    'capabilities',
    'conversation',
    'specialists',
    'restoredPlans',
    'memberOutput',
    'memory',
    'turnJournal',
    'orchestrator',
    'runTurn',
  ].map((n) => 'backend/src/agent/' + n + '.ts'),
  ...['product', 'plans', 'dateIntent', 'dates', 'outings'].map((n) => 'backend/src/knowledge/' + n + '.ts'),
];
export function planEdit(files, edits) {
  if (!Array.isArray(edits) || !edits.length || edits.length > 5) throw Error('Manual revision needed');
  const result = {};
  for (const { path, before, after } of edits) {
    if (
      !editable.includes(path) ||
      !Object.hasOwn(files, path) ||
      typeof before !== 'string' ||
      typeof after !== 'string' ||
      before.trim().length < 8 ||
      before.length > 2000 ||
      after.length > 2400 ||
      before === after ||
      /\b(?:import|export|require|fetch|globalThis|process|eval|Function|child_process|WebSocket|XMLHttpRequest|Buffer|Deno)\b|https?:|node:|@ts-|\.skip\(|\.only\(|[\u0000\u202a-\u202e]/i.test(
        after,
      )
    )
      throw Error('Invalid revision');
    const text = result[path] ?? files[path];
    if (text.split(before).length !== 2) throw Error('Ambiguous edit');
    result[path] = text.replace(before, () => after);
  }
  return result;
}
