import { requireEvidence } from './integrity.mjs';
import { identity } from './lifecycle.mjs';

// Only a CAS-protected command from the authenticated desk can authorize this.
// The lease serializes all engineering writes. A lost acknowledgment resumes
// from the rating, even if the case was already saved as finished.
export async function settle(s, row, io) {
  const cmd = row?.data?.closure;
  if (!cmd) return false;
  await requireEvidence(row);
  if (
    !row.etag ||
    row.c?.key !== s.report.key ||
    row.data.ticket?.status !== 'open' ||
    row.data.ticket.engineering?.status !== 'closing' ||
    !['verified_manually', 'duplicate', 'expected_behavior', 'withdrawn'].includes(cmd.reason) ||
    !/^[\w-]{43}$/.test(cmd.actor) ||
    !/^[a-f0-9-]{36}$/.test(cmd.id) ||
    !Number.isFinite(Date.parse(cmd.at)) ||
    (s.adminClosure && s.adminClosure.id !== cmd.id)
  )
    throw Error('Closure conflict');
  const b = s.binding;
  if (b.pr && !s.related) {
    const path = 'pulls/' + b.pr;
    const get = async () => {
      const pr = await io.github(path);
      if (!identity(s, pr) || (!pr.merged && pr.head.sha !== s.head)) throw Error('Pull request changed');
      return pr;
    };
    let pr = await get();
    if (!pr.merged && pr.state === 'open') {
      await io.github(path, 'PATCH', { state: 'closed' });
      pr = await get();
    }
    if (pr.state !== 'closed') throw Error('Pull request pending');
  }
  const next = {
    ...s,
    adminClosure: { id: cmd.id, reason: cmd.reason, at: cmd.at, operation: b.operation },
    done: true,
    resolved: true,
    finished: true,
    paused: false,
    last: 'administratively closed',
  };
  delete next.fields;
  delete next.monitor;
  delete next.alert;
  delete next.reminder;
  if (io.recheck) await io.recheck(row);
  await io.board(next);
  if (!Number.isSafeInteger(next.board)) throw Error('Board pending');
  Object.assign(s, next);
  await io.save();
  const ticket = {
    ...row.data.ticket,
    status: 'resolved',
    review: 'Closed by OneHook Admin',
    engineering: { ...row.data.ticket.engineering, caseKey: row.c.key, board: s.board, status: s.last },
  };
  await row.blob.uploadData(
    Buffer.from(JSON.stringify({ ...row.data, ticket, adminClosure: s.adminClosure, cleanupReady: true })),
    {
      conditions: { ifMatch: row.etag },
      metadata: { status: 'resolved', dispatch: 'complete', due: '0', cleanup: 'pending' },
    },
  );
  return true;
}
