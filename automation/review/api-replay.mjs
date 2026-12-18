import { createHash, randomUUID } from 'node:crypto';

// Shared contract. The only variable inputs to the privileged runner are data.
// No generated code, expressions, selectors, account IDs, URLs or callbacks.
const exact = (obj, keys) =>
  obj &&
  Object.getPrototypeOf(obj) === Object.prototype &&
  Object.keys(obj).length === keys.length &&
  keys.every((k) => Object.hasOwn(obj, k));
const sha = (v) => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v);
const clean = (v, n) =>
  typeof v === 'string' &&
  v.trim() === v &&
  v.length > 0 &&
  v.length <= n &&
  !/[\p{C}@<>{}$\x60\\]|:\/\/|www\.|\d(?:[\d ().+-]*\d){6}|\w{30,}/u.test(v);
const kinds = new Set([
  'datePlan',
  'interest',
  'browse',
  'refine',
  'review',
  'matching',
  'opener',
  'checkIn',
  'repair',
  'product',
  'memory',
  'support',
  'commonGround',
  'reflection',
  'boundaries',
  'celebration',
  'rejection',
  'grounding',
  'loneliness',
  'public',
  'dates',
]);
const normalize = (s) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const texts = (values) =>
  Array.isArray(values) &&
  values.length > 0 &&
  values.length <= 4 &&
  values.every((t) => clean(t, 42) && normalize(t)) &&
  new Set(values.map(normalize)).size === values.length;
const predicates = {
  kind: (v) => kinds.has(v),
  topics: texts,
  alternative: texts,
  includes: (v) =>
    clean(v, 64) &&
    normalize(v).length >= 3 &&
    !/^(a|and|the|you|your|that|onehook|please|yes|can|for|are|this|not|with|but|help|will|its|let|how|what)$/.test(
      normalize(v),
    ),
  excludes: (v) => clean(v, 64) && normalize(v).length >= 3,
  browseOnly: (v) => v === true,
  noSave: (v) => v === true,
  context: (v) => v === true,
};
export function validatePlan(plan) {
  const invalid = () => {
    throw Error('Invalid synthetic replay plan');
  };
  if (!exact(plan, ['turns']) || !Array.isArray(plan.turns) || !plan.turns.length || plan.turns.length > 6)
    invalid();
  for (const [i, t] of plan.turns.entries()) {
    if (
      !exact(t, ['message', 'expect']) ||
      !clean(t.message, 240) ||
      /\b(?:confirm|cancel)\s+[a-f0-9]{10}\b|\b(?:remember|forget|delete|erase|store|remove|send|publish|upload|subscribe|unsubscribe|save)\b/i.test(
        t.message.replace(/\b(?:do not|don't|don’t|never|without|no)\s+sav(?:e|ing)\b/gi, ''),
      ) ||
      !Array.isArray(t.expect) ||
      !t.expect.length ||
      t.expect.length > 10
    )
      invalid();
    const unique = new Set();
    for (const condition of t.expect) {
      const field = Object.keys(condition ?? {})[0],
        val = condition?.[field];
      if (
        !exact(condition, [field]) ||
        !Object.hasOwn(predicates, field) ||
        !predicates[field](val) ||
        (field === 'context' && !i)
      )
        invalid();
      const key = ['includes', 'excludes'].includes(field) ? 'text:' + normalize(val) : field;
      if (unique.has(key)) invalid();
      unique.add(key);
    }
    if (!t.expect.some((c) => c.kind || c.topics || c.alternative || c.includes || c.browseOnly)) invalid();
  }
  return plan;
}

export function envelope(ticket, revision, mode, plan) {
  if (
    !sha(revision) ||
    !['reproduce', 'verify'].includes(mode) ||
    typeof ticket !== 'string' ||
    !/^[a-f0-9]{64}$/.test(ticket)
  )
    throw Error('Invalid replay binding');
  const script = Buffer.from(JSON.stringify(validatePlan(plan))).toString('base64url');
  const digest = createHash('sha256')
    .update(JSON.stringify([1, ticket, revision, mode, script]))
    .digest('hex');
  return { ticket, revision, mode, script, digest };
}
export function decode(input) {
  if (
    !exact(input, ['ticket', 'revision', 'mode', 'script', 'digest']) ||
    typeof input.script !== 'string' ||
    input.script.length > 12288 ||
    !/^[\w-]+$/.test(input.script)
  )
    throw Error('Invalid input');
  let plan;
  try {
    plan = JSON.parse(Buffer.from(input.script, 'base64url'));
  } catch {
    throw Error('Invalid encoding');
  }
  const canonical = envelope(input.ticket, input.revision, input.mode, plan);
  if (canonical.digest !== input.digest || canonical.script !== input.script)
    throw Error('Replay binding changed');
  return plan;
}

function matches(result, rule) {
  const [field, value] = Object.entries(rule)[0];
  const step = result.nextStep;
  if (field === 'kind') return step?.kind === value;
  if (field === 'context') return result.contextUsed?.chatSession === true;
  if (field === 'browseOnly') return step?.browseOnly === true;
  if (field === 'noSave')
    return !step?.code && (!result.matchSuggestion || result.matchSuggestion.status === 'MATCHING_OFF');
  if (field === 'topics' || field === 'alternative') {
    const list = step?.[field];
    return (
      texts(list) &&
      list.length === value.length &&
      list.every((v, i) => normalize(v) === normalize(value[i]))
    );
  }
  const hit = (' ' + normalize(result.reply) + ' ').includes(' ' + normalize(value) + ' ');
  return field === 'includes' ? hit : field === 'excludes' && !hit;
}
const host = 'https://chatbot.gamma.onehook.club';
const member = '/api/member/product-connection-chat';
export async function runConversation({ plan, revision, mode, token }, http = fetch) {
  validatePlan(plan);
  if (!token || !sha(revision) || !['reproduce', 'verify'].includes(mode))
    throw Error('Invalid credentials or binding');
  const session = randomUUID();
  const path = member + '/sessions/' + session;
  async function request(route, status, method = 'GET', body, key) {
    const r = await http(host + route, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
      headers: {
        'Cache-Control': 'no-cache',
        ...(route !== '/health' && { Authorization: 'Bearer ' + token }),
        ...(body && { 'Content-Type': 'application/json', 'Idempotency-Key': key }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
    if (r.status !== status) throw Error('Unexpected gamma HTTP status ' + r.status);
    if (r.headers.get('x-onehook-revision') !== revision) throw Error('Gamma revision changed');
    if (status === 200) return r.json();
  }
  const health = async () => {
    if ((await request('/health', 200)).status !== 'ok') throw Error('Unhealthy gamma');
  };
  await health();
  let misses;
  try {
    for (const [i, { message, expect }] of plan.turns.entries()) {
      const answer = await request(
        member,
        200,
        'POST',
        { message, sessionOptions: { persist: true, ...(i && { sessionId: session }) } },
        i ? randomUUID() : session,
      );
      if (
        answer?.session?.sessionId !== session ||
        typeof answer.reply !== 'string' ||
        !answer.reply.trim() ||
        answer.error ||
        answer.degraded ||
        (answer.matchSuggestion && answer.matchSuggestion.status !== 'MATCHING_OFF')
      )
        throw Error('Invalid gamma turn');
      misses = expect.flatMap((rule, index) => (matches(answer, rule) ? [] : [index]));
      if (i < plan.turns.length - 1 && misses.length)
        throw Error('Setup expectation failed at turn ' + (i + 1));
    }
    const saved = (await request(path, 200)).session;
    if (saved?.sessionId !== session || saved.messageCount !== 2 * plan.turns.length)
      throw Error('Invalid conversation history');
  } finally {
    await request(path, 204, 'DELETE');
    await request(path, 404);
  }
  await health();
  if (mode === 'reproduce' && !misses.length) throw Error('Defect not reproduced');
  if (mode === 'verify' && misses.length) throw Error('Final expectation failed');
  return { turns: plan.turns.length, failedAssertions: misses };
}
