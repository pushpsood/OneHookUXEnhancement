import { isRef, policy } from './cases.mjs';

// The partition is bound to the authenticated subject by FeedbackInbox.
// Never trust a client flag, a model judgement or words in the note.
export function fixtureOf(ref, registry = process.env.GAMMA_FEEDBACK_FIXTURES) {
  if (!isRef(ref) || !registry) return;
  try {
    const kind = JSON.parse(registry)?.[ref.split('/')[1]];
    if (kind === 'ci' || kind === 'qa') return kind;
  } catch {
    // Misconfiguration must never hide member feedback.
  }
}

const reasons = new Set(['infrastructure', 'baseline', 'candidate', 'reproduction', 'budget',
  'draft', 'verification', 'confirmed', 'legacy', 'revision', 'guided']);
export function triage(s, row, registry) {
  const c = s.report;
  const current = !!row?.c && row.c.key === c.key;
  const t = current ? row.data.ticket : undefined;
  const reason = s.investigation?.reason;
  const revision = row?.data?.delivery?.revision;
  return {
    fixture: fixtureOf(c.ref, registry),
    current,
    submitted: Number.isFinite(Date.parse(c.at)) ? new Date(c.at).toISOString() : undefined,
    helpful: typeof t?.helpful === 'boolean' ? t.helpful : undefined,
    hasDetail: typeof t?.hasDetail === 'boolean' ? t.hasDetail : undefined,
    legacy: current && !Array.isArray(t?.engineering?.components),
    reason: reasons.has(reason) ? reason : undefined,
    cause: policy.causes.includes(c.diagnosis?.cause) ? c.diagnosis.cause : undefined,
    connected: !!c.connected,
    intake: /^[0-9a-f]{40}$/.test(revision) ? revision.slice(0, 8) : undefined,
    replayOnly: !!row?.c?.replayOnly,
    guidance: !!row?.data?.guidance,
  };
}
