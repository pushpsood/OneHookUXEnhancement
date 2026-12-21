import { approvedDiagnosis, isRef, policy, hash } from './cases.mjs';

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
  'draft', 'verification', 'confirmed', 'legacy', 'revision', 'guided', 'evidence']);
export function triage(s, row, registry) {
  const c = s.report;
  const current = !!row?.c && row.c.key === c.key;
  const next = row?.c;
  const binding = row?.data?.ticket?.engineering;
  const successor = !current && next && next.ref === c.ref && next.id === c.id &&
    Date.parse(next.at) > Date.parse(c.at) && binding?.caseKey === next.key &&
    Number.isSafeInteger(binding.board) && binding.board > 0 && binding.board !== s.board
    ? binding.board : undefined;
  const t = current ? row.data.ticket : undefined;
  const reason = s.investigation?.reason;
  const revision = row?.data?.delivery?.revision;
  return {
    fixture: fixtureOf(c.ref, registry),
    current,
    successor,
    isolated: row?.data?.ticket?.status === 'synthetic',
    adminClosed: row?.data?.ticket?.status === 'resolved' && !row.data.resolution &&
      row.data.ticket.at === c.at && row.data.ticket.id === c.id,
    // Optional, short-lived operator census. A match grants no permissions.
    member: (process.env.GAMMA_FEEDBACK_CENSUS ?? '').split(',').includes(hash(c.ref.split('/')[1])),
    status: ['open','resolved','synthetic'].includes(row?.data?.ticket?.status) ? row.data.ticket.status : 'missing',
    verifiedRun: Number.isSafeInteger(row?.data?.ticket?.engineering?.verification?.run) ? row.data.ticket.engineering.verification.run : undefined,
    submitted: Number.isFinite(Date.parse(c.at)) ? new Date(c.at).toISOString() : undefined,
    helpful: typeof t?.helpful === 'boolean' ? t.helpful : undefined,
    hasDetail: typeof t?.hasDetail === 'boolean' ? t.hasDetail : undefined,
    legacy: current && !Array.isArray(t?.engineering?.components),
    reason: reasons.has(reason) ? reason : undefined,
    diagnosis: approvedDiagnosis(t?.engineering?.diagnosis),
    cause: policy.causes.includes(c.diagnosis?.cause) ? c.diagnosis.cause : undefined,
    connected: !!c.connected,
    intake: /^[0-9a-f]{40}$/.test(revision) ? revision.slice(0, 8) : undefined,
    replayOnly: !!row?.c?.replayOnly,
    guidance: !!row?.data?.guidance,
  };
}

// Only terminal, unbound test records are eligible. The caller holds the case
// lease. The ETag also fences a concurrent Admin action or changed rating.
export async function segregate(s, row, registry, proof) {
  const c = s.report;
  const fixture = fixtureOf(c.ref, registry);
  const t = row?.data.ticket;
  if (!fixture || !s.finished || !s.board || s.binding?.pr || s.head || s.merge || s.related ||
      s.resolved || s.done || s.proposal || s.prepared || s.reverted || s.needs?.length ||
      !['investigate','handoff','paused','unconfirmed'].includes(s.last) ||
      !t || row.data.pending || row.data.guidance || row.data.resolution || !row.etag ||
      (t.engineering?.caseKey && t.engineering.caseKey !== c.key)) return false;
  if (t.status === 'synthetic') return t.engineering?.caseKey === c.key;
  if (!row.c || row.c.key !== c.key || t.status !== 'open') return false;
  let verification;
  if (s.baseline || s.investigation?.reason === 'confirmed') {
    if (!proof || !s.plan || s.baseline?.ticket !== c.key) return false;
    const revision = await proof.current();
    if (revision === s.baseline.revision || !(await proof.verify(c.key, revision, s.plan))) return false;
    verification = {run: proof.run, revision};
  }
  const ticket = {
    ...t, status:'synthetic',
    engineering:{...t.engineering,caseKey:c.key,fixture,...(verification && {verification})},
  };
  await row.blob.uploadData(Buffer.from(JSON.stringify({...row.data,ticket})), {
    conditions:{ifMatch:row.etag},metadata:{status:'synthetic',dispatch:'complete',due:'0'},
  });
  return true;
}
