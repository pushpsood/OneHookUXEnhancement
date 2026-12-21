import test from 'node:test';
import assert from 'node:assert/strict';
import {migration,archiveLegacy} from '../closure.mjs';
import {boardFields} from '../cases.mjs';

test('only current, named, idle historical records can be closed by an expiring deployment permit',async()=>{
  const c={key:'a'.repeat(64),scope:'Mr. OneHook',scenario:'general'};
  const s={report:c,board:3,finished:true,paused:true,last:'paused',binding:{operation:'op'},research:{outcome:'verified'}};
  const permit={expires:Date.now()+60000,remedy:'archive_legacy',cases:{[c.key]:3}};
  const row={c,etag:'v',data:{ticket:{status:'open',stage:'gamma',engineering:{caseKey:c.key,board:3}}}};
  for(const patch of [{paused:false},{board:4},{binding:{pr:5}},{head:'new'},{done:true},{related:2}])
    assert.equal(migration({...s,...patch},row,permit),undefined);
  for (const patch of [{pending:{}},{guidance:{}},{evidence:{}}])
    assert.equal(migration(s,{...row,data:{...row.data,...patch}},permit),undefined);
  assert.equal(migration(s,row,permit,permit.expires),undefined);
  let data;
  row.blob={uploadData:async (bytes,opts)=>{assert.equal(opts.conditions.ifMatch,'v');data=JSON.parse(bytes)}};
  await archiveLegacy(s,row,permit,{board:async x=>{
    const fields=boardFields(c,x);
    assert.match(fields['System.Title'],/Administrative closure/);
    assert.equal(fields['System.State'],'Done');
  },save:async()=>{}});
  assert.equal(data.ticket.status,'resolved');
  assert.equal(data.resolution,undefined);
  assert.equal(data.adminClosure.reason,'migration');
  assert.equal(s.done,true);
  assert.equal(migration(s,row,permit),undefined);
});
