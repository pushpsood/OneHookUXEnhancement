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
  const operation = createHash('sha256')
    .update('evidence-incident/' + ref)
    .digest('hex')
    .replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, '$1-$2-4$3-a$4-$5');
  if (!row?.etag) return send(operation);
  if (row.data.incident?.notified) return;
  const incident = row.data.incident ?? { code, at: new Date().toISOString() };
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
