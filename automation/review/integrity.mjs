import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';

const require = createRequire(import.meta.url);
const { verifyEvidence, EvidenceIncident } = require(
  existsSync(new URL('./integrity.cjs', import.meta.url))
    ? './integrity.cjs'
    : '../../backend/src/feedback/integrity.cjs',
);

// This worker never gets the receipt key. Check the sealed bytes against the
// digest recorded by the intake worker, including every legacy object.
export async function requireEvidence(row) {
  try {
    if (!row) throw new EvidenceIncident('missing');
    await verifyEvidence(row.data, row.loadEvidence);
  } catch (error) {
    if (!(error instanceof EvidenceIncident)) throw error;
    if (!row?.data?.incident) await row?.reportIncident?.(error.code);
    throw error;
  }
}

// A stable operation ID prevents a queue retry sending a fresh alert for the
// same incident. Neither the path nor the encrypted payload leaves storage.
export async function reportLoss(ref, row, code, send) {
  // Cluster bursts by their original detection time, never the retry time.
  const at = row?.data.incident?.at ?? new Date().toISOString();
  const bucket = row ? String(Math.floor(Date.parse(at) / 300000)) : ref;
  const operation = createHash('sha256')
    .update('onehook-gamma-evidence-incident/' + bucket)
    .digest('hex')
    .replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, '$1-$2-4$3-a$4-$5');
  if (!row?.etag) return send(operation);
  if (row.data.incident?.notified) return;
  const incident = row.data.incident ?? { code, at };
  const write = (etag, notified) =>
    row.blob.uploadData(
      Buffer.from(
        JSON.stringify({
          ...row.data,
          incident: { ...incident, notified },
        }),
      ),
      {
        conditions: { ifMatch: etag },
        metadata: {
          status: row.data.ticket?.status ?? 'pending',
          integrity: notified ? 'blocked' : 'notify',
          dispatch: 'complete',
          due: '0',
        },
      },
    );
  // Block first, even when the mail provider or the network is down.
  const etag = row.data.incident ? row.etag : (await write(row.etag, false)).etag;
  if (await send(operation)) await write(etag, true);
}

// Store delivery progress separately from evidence. A lost response retries
// the same operation ID. A burst of workers can claim a single provider request
// per minute. The intake sweep drives retries without poisoning review events.
export async function incidentMail(slot, send, poll, now = Date.now()) {
  let current = {},
    etag;
  try {
    const response = await slot.download();
    etag = response.etag;
    current = JSON.parse(Buffer.concat(await Array.fromAsync(response.readableStreamBody)).toString());
  } catch (e) {
    if (e.statusCode !== 404) throw e;
  }
  if (current.complete) return true;
  if (current.next > now) return false;
  async function save(value) {
    const result = await slot.uploadData(Buffer.from(JSON.stringify(value)), {
      conditions: etag ? { ifMatch: etag } : { ifNoneMatch: '*' },
    });
    etag = result.etag;
  }
  const claim = { accepted: current.accepted === true, next: now + 60000 };
  try {
    await save(claim);
  } catch (e) {
    if ([409, 412].includes(e.statusCode)) return false;
    throw e;
  }
  let status;
  try {
    status = await (claim.accepted ? poll() : send());
  } catch (error) {
    if (claim.accepted && error.statusCode === 404) await save({ ...claim, accepted: false });
    else if (!error.statusCode || [408, 429].includes(error.statusCode) || error.statusCode >= 500) {
      console.warn('Gamma incident mail temporarily unavailable');
    } else throw error;
    return false;
  }
  if (['Failed', 'Canceled'].includes(status)) throw Error('Incident delivery failed');
  const complete = status === 'Succeeded';
  await save({ ...claim, accepted: true, complete });
  return complete;
}
