'use strict';
const { createHash } = require('node:crypto');

// Shared by the trusted intake service and the keyless engineering worker.
// Only fixed, revision-bound names are read. This verifier never writes.
class EvidenceIncident extends Error {
  constructor(code) {
    super('FEEDBACK_EVIDENCE_UNAVAILABLE');
    this.name = 'EvidenceIncident';
    this.code = code;
  }
}
const revision = (value) => typeof value === 'string' && /^[\w-]{43}$/.test(value);
function check(value, rev) {
  if (!value) throw new EvidenceIncident('missing');
  if (typeof value !== 'string' || createHash('sha256').update(value).digest('base64url') !== rev)
    throw new EvidenceIncident('corrupt');
  return value;
}
async function verifyEvidence(data, load) {
  const evidence = data.evidence;
  if (data.incident || evidence?.fault) throw new EvidenceIncident('blocked');
  if (!evidence) throw new EvidenceIncident('missing');
  if (!revision(evidence.rev)) throw new EvidenceIncident('corrupt');
  const pending = data.pending && check(data.pending.sealed, evidence.rev);
  const inline = evidence.format === 'inline';
  const sealed = inline && (pending || check(evidence.ciphertext, evidence.rev));
  // Older ratings had two external objects per revision. Losing even one
  // is an incident. An intact sibling never substitutes for a missing object.
  if (
    (!inline && evidence.format !== undefined) ||
    (evidence.previous !== undefined && !revision(evidence.previous))
  )
    throw new EvidenceIncident('corrupt');
  const values = await Promise.all(
    [inline ? undefined : evidence.rev, evidence.previous].filter(Boolean).flatMap((rev) =>
      ['primary', 'recovery'].map(async (role) => {
        let value;
        try {
          value = await load(rev, role);
        } catch (e) {
          if (e?.statusCode !== 404) throw e;
          throw new EvidenceIncident('missing');
        }
        return check(value, rev);
      }),
    ),
  );
  return sealed || values[0];
}
// A historical praise record is still a member rating. Do not drop a
// linked case, suppress a new incident or infer praise from message text.
function legacyPraise(data) {
  const t = data.ticket,
    e = t?.engineering;
  return (
    data.helpful === true &&
    t?.helpful === true &&
    t.finding === 'useful' &&
    t.status === 'open' &&
    (!e || e.action === 'praise') &&
    !e?.caseKey &&
    !e?.board &&
    !e?.pr &&
    !data.evidence &&
    !data.pending &&
    !data.closure &&
    !data.guidance &&
    !data.resolution &&
    (!data.incident || (data.incident.notified === true && data.incident.channel === 'monitor'))
  );
}
module.exports = { verifyEvidence, EvidenceIncident, legacyPraise };
