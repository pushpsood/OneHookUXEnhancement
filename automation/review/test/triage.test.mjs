import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixtureOf, triage} from '../triage.mjs';
const owner = 'z'.repeat(43);
const ref = 'feedback/' + owner + '/' + 'x'.repeat(43) + '.json';
const registry = JSON.stringify({[owner]:'ci'});
test('Only exact registered Gamma partitions identify fixtures', () => {
  assert.equal(fixtureOf(ref, registry), 'ci');
  for (const invalid of [null, '', 'oops', '{}', '[]', JSON.stringify({[owner]:'test'})])
    assert.equal(fixtureOf(ref, invalid), undefined);
  assert.equal(fixtureOf(ref.replace('z', 'X'), registry), undefined);
  assert.equal(fixtureOf(ref + '/other', registry), undefined);
});
test('Triage exposes bounded operational signals and no feedback text or partition keys', () => {
  const report = {ref, at:'2026-12-01T00:00:00Z', symptom:'other', scope:'Needs investigation',
    finding:'other', scenario:'checkIn', expected:'private', key:'private'};
  const state = {report, last:'investigate', investigation:{reason:'private'}};
  const row = {c:report,data:{ticket:{helpful:true,hasDetail:true,detail:'private'}}};
  const view=triage(state,row,registry);
  assert.equal(view.fixture,'ci');
  assert.equal(view.helpful,true);
  assert.equal(view.legacy,true);
  assert.doesNotMatch(JSON.stringify(view),/private|zzz|xxx/);
  assert.equal(triage(state,{...row,c:{key:'new'}}, registry).current,false);
});

import { segregate } from '../triage.mjs';
import { replayGap } from '../replay-plan.mjs';
import { advance } from '../engine.mjs';
import { boardFields, ticketUpdate } from '../cases.mjs';

test('Segregation checks a fresh, terminal, unbound case and keeps the original disposition', async () => {
  const report = {ref, key:'a'.repeat(64), action:'investigate'};
  const s = {report, finished:true, last:'investigate',binding:{}, board:99};
  const writes = [];
  const row = { c:report, etag:'only-etag', data:{helpful:false,ticket:{status:'open',engineering:{caseKey:report.key}}}, blob:{
    uploadData:async(data,options)=>writes.push([JSON.parse(data),options])
  }};
  for (const patch of [{finished:false},{head:'open'},{binding:{pr:1}},{last:'waiting'},{resolved:true},{baseline:{run:2}}])
    assert.equal(await segregate({...s,...patch}, row, registry), false);
  for (const patch of [{etag:null},{c:{key:'stale'}},{data:{...row.data,guidance:{}}}])
    assert.equal(await segregate(s, {...row,...patch}, registry), false);
  assert.equal(await segregate(s, row, '{}'),false);
  assert.equal(writes.length,0);
  assert.equal(await segregate(s,row,registry),true);
  const [[data,options]]=writes;
  assert.equal(data.ticket.status,'synthetic');
  assert.equal(data.helpful,false);
  assert.equal(options.conditions.ifMatch,'only-etag');
  assert.equal(options.metadata.dispatch,'complete');
  assert.equal(data.resolution,undefined);
  assert.equal(await segregate(s,{...row,data,c:undefined},registry),true);
  assert.equal(writes.length,1);
});

test('Unsupported personal timelines ask for specific evidence without a doomed model or pipeline attempt', async () => {
  for (const [intent,result,gap] of [['start','answered','expectation'],['change_topic','other','observation'],['other','answered','intent']]) {
    const c = {scope:'Mr. OneHook', key:'a'.repeat(64), ref, finding:'confusing', action:'fix', scenario:'checkIn',
      diagnosis:{cause:'prompt',checks:['clarify'],timeline:[{intent,result}]}};
    assert.equal(replayGap(c),gap);
    const s={report:c,last:'Investigating',binding:{},board:3};
    let reflected;
    const api={valid:async()=>true,board:async()=>{},save:async()=>{},reflect:async()=>{reflected=ticketUpdate({ticket:{}},c,s);return true;}};
    await advance(s,api);
    await advance(s,api);
    assert.equal(s.last,'needs evidence');
    assert.equal(s.finished,true);
    assert.equal(s.alert,undefined);
    assert.equal(s.resolved,undefined);
    assert.equal(boardFields(c,s)['System.State'],'To Do');
    assert.match(reflected.ticket.prompt,/synthetic/i);
  }
});

import {refreshEvidence} from '../engine.mjs';
test('reclassifying legacy evidence retains the ledger and cannot override a newer vote, run or guidance',()=>{
  const c={action:'fix', key:'one', scenario:'repair', scope:'Mr. OneHook',diagnosis:{checks:['grounding'],timeline:[{intent:'refine',result:'other'}]}};
  const s={binding:{},report:c,paused:true,finished:true,last:'paused',investigation:{reason:'baseline',calls:1}};
  const row={c,data:{}};
  assert.equal(refreshEvidence(s,{...row,c:{key:'two'}}),false);
  assert.equal(refreshEvidence(s,{...row,data:{guidance:{}}}),false);
  assert.equal(refreshEvidence({...s, baselineJob:{run:1}},row),false);
  assert.equal(refreshEvidence(s,row),true);
  assert.equal(s.evidenceGap,'observation');
  assert.equal(s.investigation.calls,1);
});
test('reproduced test defects require a passing replay of the frozen plan on a different live revision', async()=>{
  const c={key:'a'.repeat(64),ref};
  const s={binding:{},report:c,board:9,finished:true,last:'paused',baseline:{ticket:c.key,revision:'old'},plan:{turns:[{}]}};
  let writes=0;
  const row={c,etag:'old',data:{ticket:{status:'open'}},blob:{uploadData:async()=>{writes++}}};
  const proof={run:9,current:async()=>'new',verify:async(key,revision,plan)=>key===c.key && revision==='new' && plan===s.plan};
  for(const p of [undefined,{...proof,current:async()=>'old'},{...proof,verify:async()=>false}])
    assert.equal(await segregate(s,row,registry,p),false);
  assert.equal(await segregate(s,row,registry,proof),true);
  assert.equal(writes,1);
});

test('A successor must be a later version of the same rating with a bound Board item',()=>{
  const report={ref,at:'2026-12-01T00:00:00Z',key:'old',id:'x'.repeat(43)};
  const s={board:1,report};
  const c={...report,at:'2026-12-01T00:00:01Z',key:'new'};
  const data={ticket:{engineering:{caseKey:c.key,board:2}}};
  assert.equal(triage(s,{c,data}).successor,2);
  for(const change of [{key:'old'},{at:report.at},{ref:ref.replace('z','a')},{id:'unrelated'}])
    assert.equal(triage(s,{c:{...c,...change},data}).successor,undefined);
  assert.equal(triage(s,{c,data:{ticket:{engineering:{caseKey:'other',board:2}}}}).successor,undefined);
});

test('Only the current ticket can disclose validated diagnosis codes and synthetic facts',()=>{
  const report={ref,key:'a'};
  const diagnosis={focus:'datePlan',module:'dates',cause:'unknown',depth:'standard',checks:['clarify'],
    timeline:[{intent:'start',result:'other'}],slots:[['city']],note:'private'};
  const row={c:report,data:{ticket:{engineering:{diagnosis}}}};
  const view=triage({report},row);
  assert.deepEqual(view.diagnosis.constraints,[['Pune']]);
  assert.doesNotMatch(JSON.stringify(view),/private/);
  assert.equal(triage({report},{...row,c:{key:'b'}}).diagnosis,undefined);
  diagnosis.slots=[['private']];
  assert.equal(triage({report},row).diagnosis,undefined);
});
