import { signIn } from './synthetic-login.mjs';
import assert from 'node:assert/strict';

// One synthetic gamma session. Refuse arbitrary prompts, identities and revisions.
const revision = 'b774bfac1a82596427ab834429da4919b61c6a16';
const session = '18fca2ec-e1d1-4d6d-a414-ef24939219fd';
const control = 'd13fc10b-3a3d-49ac-a3b8-7acbe2354414';
const member = 'https://chatbot.gamma.onehook.club/api/member/product-connection-chat';
const path = '/sessions/' + session;
let step = 'sign-in';
try {
  assert.equal(process.env.EXPECT_REVISION, revision);
  const token = await signIn();
  async function request(route, status, method = 'GET', body, key = session) {
    const response = await fetch(member + route, {
      method, redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { Authorization: 'Bearer ' + token, 'Cache-Control': 'no-cache',
        ...(body && { 'Content-Type': 'application/json' }),
        ...(route === '' && { 'Idempotency-Key': key }) },
      ...(body && { body: JSON.stringify(body) }),
    });
    assert.equal(response.status, status);
    assert.equal(response.headers.get('x-onehook-revision'), revision);
    if (status === 200) return response.json();
  }
  step='positive city control';
  const other='/sessions/'+control;
  await request(other,404);
  try{
    const ok=await request('',200,'POST',{ message:'Plan a date in Pune',sessionOptions:{persist:true} },control);
    assert.equal(ok.session?.sessionId,control);
    assert.ok(ok.reply&&!ok.degraded&&!ok.error);
    assert.match(ok.reply,/\bPune\b/i);
    assert.doesNotMatch(ok.reply,/identify that location|city or town|which place/i);
    console.log('Control passed. Gamma recognized the city without a timing qualifier.');
  }finally{
    await request(other,204,'DELETE');
    await request(other,404);
  }
  step = 'isolated session';
  await request(path, 404);
  let rating;
  try {
    step = 'gamma conversation';
    const turn = await request('', 200, 'POST', {
      message: 'Plan a date in Pune this weekend',
      sessionOptions: { persist: true },
    });
    assert.equal(turn.session?.sessionId, session);
    assert.ok(turn.reply && turn.feedbackToken && !turn.error && !turn.degraded);
    step = 'weekend location handling';
    assert.match(turn.reply,/identify that location|which city or town|which place did you mean/i);
    assert.doesNotMatch(turn.reply,/\bPune\b/i);
    console.log('Defect reproduced. Gamma requested the location again when the time was added.');
    step = 'synthetic rating';
    rating = {feedbackToken:turn.feedbackToken,helpful:false,
      detail:'Plan a date in Pune works. When I type Plan a date in Pune this weekend it can no longer identify the location. Pune is the city and this weekend is when I want to go. Please keep the city and give a date idea for the weekend.'};
    const vote = await request('/feedback', 200, 'POST', rating);
    assert.ok(vote.accepted && vote.rating?.helpful === false && vote.rating.hasDetail);
    console.log('Accepted one synthetic thumbs-down with detail');
  } finally {
    await request(path, 204, 'DELETE');
    await request(path, 404);
    console.log('Verified deletion of the synthetic conversation');
  }
  step = 'idempotent delivery';
  const repeat = await request('/feedback', 200, 'POST', rating);
  assert.ok(repeat.accepted && repeat.rating?.helpful === false && repeat.rating.hasDetail);
  console.log('Confirmed repeated delivery after deletion');
  step = 'receipt after deletion';
  const receipt=await request('/feedback',200,'POST',{feedbackToken:rating.feedbackToken,helpful:false,statusOnly:true});
  assert.equal(receipt.accepted,false);
  assert.equal(receipt.rating?.helpful,false);
  assert.equal(receipt.rating?.hasDetail,true);
  console.log('Verified the persisted negative rating after session deletion.');
} catch {
  console.error('Gamma intake verification stopped during ' + step);
  process.exitCode = 1;
}
