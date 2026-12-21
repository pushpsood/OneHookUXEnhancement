import { requireQaRegistration } from '../scripts/gamma-fixture.mjs';
import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

const origin = process.env.GAMMA_ORIGIN;
const sha = process.env.EXPECT_REVISION;
const file = process.env.ONEHOOK_GAMMA_TEST_FILE;
assert.ok(['https://chatbot.gamma.onehook.club','https://onehook-chatbot-api.azurewebsites.net',
  'https://mr-gamma-api.victoriousmushroom-b64e4ae5.southindia.azurecontainerapps.io'].includes(origin));
assert.match(sha, /^[0-9a-f]{40}$/);
const chat = '/api/member/product-connection-chat';
let token;
if (file) {
  assert.equal(statSync(file).mode & 0o077, 0);
  const fixture = JSON.parse(readFileSync(file));
  const claims = JSON.parse(Buffer.from(fixture.token.split('.')[1],'base64url'));
  assert.ok(fixture.feedbackOnly && claims.iss.endsWith('/ap-south-1_7cHT1Kxr6') &&
    /^mr-onehook-qa-[a-f0-9]{26}$/.test(claims['cognito:username']));
  requireQaRegistration(claims.sub);
  token=fixture.token;
}
const times = {};
async function call(label, path='/health', body, method=body?'POST':'GET') {
  const start = performance.now();
  const r = await fetch(origin + path, { redirect:'error', method, signal:AbortSignal.timeout(80000),
    headers:{...(path.startsWith(chat) && {Authorization:'Bearer '+token}),
      ...(body && {'Content-Type':'application/json','Idempotency-Key':randomUUID()})},
    ...(body && {body:JSON.stringify(body)}) });
  assert.equal(r.headers.get('x-onehook-revision'),sha);
  assert.equal(r.status,method==='DELETE'?204:200,label);
  const data = method==='DELETE' ? {} : await r.json();
  if (path==='/health') assert.equal(data.status,'ok');
  (times[label]??=[]).push(Math.round(performance.now()-start));
  return data;
}
function report(label) {
  const a=times[label].sort((x,y)=>x-y);
  const at=q=>a[Math.ceil(q*a.length)-1];
  console.log(JSON.stringify({label,n:a.length,p50:at(.5),p95:at(.95),p99:at(.99),max:a.at(-1)}));
}
await call('first');
report('first');
for(let i=0;i<20;i++) await call('serial');
report('serial');
if (token) {
  const answer=await call('persist',chat,{message:'Weekly check-in',sessionOptions:{persist:true}});
  const id=answer.session?.sessionId;
  assert.ok(id && answer.feedbackToken);
  const path=chat+'/sessions/'+id;
  try {
    report('persist');
    for(let i=0;i<4;i++) {
      const turn=await call('member',chat,{message:'Weekly check-in',sessionOptions:{persist:false}});
      assert.ok(turn.reply && !turn.session);
    }
    report('member');
    const receipt=await call('vote',chat+'/feedback',{feedbackToken:answer.feedbackToken,helpful:true});
    assert.equal(receipt.rating.helpful,true);
    report('vote');
    for(let i=0;i<8;i++) {
      const turn=(await call('restore',path)).session.messages.at(-1);
      assert.ok(turn.content===answer.reply && turn.rating.helpful===true);
    }
    report('restore');
  } finally {await call('delete',path,undefined,'DELETE');}
}
// Only the read-only health handler sees sustained load. No tokens, model calls or writes.
let failures=0;
const start=performance.now();
await Promise.all(Array.from({length:16},async()=>{
  for(let i=0;i<110 && failures<4;i++) {
    const t=performance.now();
    try {await call('burst');} catch {failures++;}
    await wait(Math.max(0,350-(performance.now()-t)));
  }
}));
console.log(JSON.stringify({failures,elapsed:Math.round(performance.now()-start)}));
assert.equal(failures,0);
report('burst');
