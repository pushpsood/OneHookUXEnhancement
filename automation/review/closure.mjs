// A migration permit travels in a short-lived operator deployment, never in
// an HTTP request, queue payload, model output, issue field or source control.
export function migration(s,row,permit,now=Date.now()) {
  const c=s.report, t=row?.data?.ticket;
  if (permit?.remedy!=='archive_legacy' || !Number.isSafeInteger(permit.expires) ||
      permit.expires<=now || permit.expires>now+3600000 ||
      !Number.isSafeInteger(s.board) || permit.cases?.[c.key]!==s.board ||
      !s.finished || !s.paused || s.last!=='paused' || s.research?.outcome!=='verified' ||
      s.binding.pr || s.head || s.merge || s.related || s.done || s.resolved || s.needs?.length ||
      !row?.etag || row.c?.key!==c.key || t?.status!=='open' || t.stage!=='gamma' ||
      row.data.guidance || row.data.pending || row.data.evidence || t.engineering?.caseKey!==c.key ||
      t.engineering.board!==s.board || row.data.resolution) return;
  return {reason:'migration',at:new Date(now).toISOString(),operation:s.binding.operation};
}

export async function archiveLegacy(s,row,permit,io){
  const closure=migration(s,row,permit);
  if(!closure)return false;
  const next={...s,adminClosure:closure,done:true,resolved:true,finished:true,paused:false,last:'administratively closed'};
  // Never report a successful automatic fix. The case lease serializes delivery.
  // A failed conditional write is retried against a fresh rating and Board revision.
  const ticket={...row.data.ticket,status:'resolved',review:'Administratively closed during feedback migration',
    engineering:{...row.data.ticket.engineering,status:next.last}};
  await io.board(next);
  await row.blob.uploadData(Buffer.from(JSON.stringify({...row.data,ticket,adminClosure:closure})),{
    conditions:{ifMatch:row.etag},metadata:{status:'resolved',dispatch:'complete',due:'0'}});
  Object.assign(s,next);
  await io.save();
  return true;
}
