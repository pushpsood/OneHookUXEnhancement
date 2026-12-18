import test from 'node:test';
import assert from 'node:assert/strict';
import { controls, summary, resume, recover, beginDraft, pause, Budget, note } from '../investigation.mjs';

const make = () => ({ binding:{branch:'codex/mr-feedback-'+'c'.repeat(20)},
  report:{key:'c'.repeat(64),action:'fix',scope:'Mr. OneHook',scenario:'general',symptom:'follow_up',finding:'lost_context'} });
const save = async () => {};
const io = { classify: async () => 'implementation', save };
test('two routine drafts escalate to two deep drafts without replacing a proven test', async () => {
  const s=make();
  for (let i=1;i<=4;i++) {
    assert.equal(beginDraft(s), i>2);
    s.proofRun=i; s.head=String(i).repeat(40); s.proving=s.head;
    assert.equal(await recover(s,'candidate',io),i===4?'paused':'retrying');
    assert.equal(s.original,'1'.repeat(40));
  }
  const hold=summary(s);
  assert.equal(hold.canResume,true);
  const command={cycle:1,focus:'concurrency',expectation:'deduplicate',caseKey:s.report.key};
  assert.equal(resume(s,{...command,caseKey:'other'}),false);
  assert.equal(resume(s,{...command,focus:'auth'}),false);
  assert.equal(resume(s,command),true);
  assert.equal(resume(s,command),false);
  assert.equal(summary(s).cycle,2);
  assert.equal(beginDraft(s),true);
  assert.equal(s.original,'1'.repeat(40));
});
test('infrastructure retry budget survives redelivery and does not consume code attempts',async()=>{
  const s=make(); s.head='a'.repeat(40);
  for(let i=0;i<4;i++) assert.equal(await recover(s,'infrastructure',io),i<3?'retrying':'paused');
  assert.equal(s.head,'a'.repeat(40)); assert.equal(s.investigation.sol,0);
  assert.equal(summary(s).canResume,true);
});
test('reservations precede provider calls, include failed requests and cap all cycles',async()=>{
  const s=make(); const events=[];
  const request=controls(s,async()=>events.push('save'),async()=>{ events.push('call'); throw Error('no response'); });
  const send=()=>request.azure('url','scope','POST',{model:'gpt-6-luna',max_completion_tokens:100,messages:[]});
  await assert.rejects(send(),/no response/);
  assert.deepEqual(events,['save','call']);
  const before=summary(s);
  assert.ok(before.tokens>=100 && before.calls===1);
  pause(s,'candidate');
  assert.ok(resume(s,{cycle:1,caseKey:s.report.key,focus:'routing',expectation:'continue_task'}));
  assert.equal(summary(s).tokens,before.tokens);
  s.investigation.tokens=before.tokenLimit;
  await assert.rejects(send(),Budget);
  assert.equal(events.filter(e=>e==='call').length,1);
  pause(s,'budget');
  assert.equal(summary(s).canResume,false);
});
test('operator guidance cannot unlock blocked ownership, bypass a PR or restart an exhausted case',()=>{
  for(const stage of ['handoff','investigate','fix']) {
    const s=make(); s.report.action=stage;
    note(s,'baseline'); pause(s,'budget');
    assert.equal(resume(s,{cycle:1,caseKey:s.report.key,focus:'validation',expectation:'grounding'}),false);
  }
});
