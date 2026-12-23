import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { parseContextualChatInput } from '../contextTypes';
import { MemberMemory } from '../agent/memory';
import { MemoryContainer } from './helpers/memoryContainer';
import { RecommendationPlanner, type Retrieve } from '../agent/recommendations';
import { TurnBudget, within } from '../agent/actPlanner';
import type { ChatModel } from '../agent/model';
import { withExecution, execution } from '../feedback/execution';

function scenario() {
  const memory = new MemberMemory(new MemoryContainer().asContainer());
  const seen: {stage:string, payload:string, system:string}[] = [];
  const searches: Parameters<Retrieve>[0][] = [];
  const settings = {
    theme:'READING', roles:['editor','chitchat','recommender'], invalid:false, unsafe:false,
    reason:'fresh_fit', difference:false, winner:'', pause:false, empty:false,
  };
  const model: ChatModel = {complete: async (system, payload, _signal, _budget, format) => {
    const stage = format!.recommendation!.stage;
    seen.push({stage,payload,system});
    if (stage === 'rank') return '{"order":[0,1],"exception":0}';
    if (stage === 'plan') return JSON.stringify({
      response:'rejected', consult: settings.roles,
      guidance:'changeAngle', advice:{editor:'narrow',chitchat:'pause',recommender:'changeAngle'}, next:'editor'
    });
    if (stage === 'draft') return JSON.stringify({
      editor:settings.unsafe ? 'Open Discover now?' : 'Would you rather share a book or coffee?',
      chitchat:'We can take a break.'
    });
    const choices=JSON.parse(payload).choices;
    const rec=choices.find((c:any)=>c.act==='recommender');
    const id=settings.winner || (rec?.summary[0]?.tags.includes('reading')?'recommender':'editor');
    return JSON.stringify({selected:settings.invalid?'fake':choices.find((c:any)=>c.act===id)?.id,reason:settings.reason,
      reply:'UNTRUSTED REWRITE',profiles:[{name:'OTHER PERSON'}]});
  }};
  const planner = new RecommendationPlanner(model, model, async query=>{
    searches.push(query);
    return {viewPass:'SECRET_PASS', profiles: settings.empty?[]:[{
      userId:'private-target-'+searches.length,displayName:'Private Person',reason:'Confidential reason',
      interests:[settings.theme],differences:settings.difference?['height']:[],
    }]};
  },Date.now,async()=>({status:settings.pause?'OFF':'ON'}));
  const send=async(message:string, recommendationEvents:string[]=[],defer=false)=>planner.run(
    parseContextualChatInput({message,recommendationEvents},4000),'viewer','SECRET_TOKEN',randomUUID(),
    undefined,await memory.read('viewer'),memory,defer);
  return {settings,send,seen,searches,memory};
}

test('identical renewed request chooses different drafts from actual shortlist evidence, with one search and four calls',async()=>{
  for(const fresh of [true,false]) {
    const f=scenario();
    f.settings.theme='HIKING';
    const first=await f.send('Find me someone who enjoys hiking');
    const receipt=first!.step!.profiles![0]!.receipt;
    if(fresh) f.settings.theme='READING';
    f.seen.length=0;
    await withExecution('PRO',async()=>{
      const r=await f.send('Show me more. These all feel the same.',[receipt+'.skip']);
      assert.equal(r?.calls,4);
      assert.equal(f.searches.length,2);
      assert.deepEqual(f.seen.map(x=>x.stage),['plan','draft','rank','select']);
      assert.match(f.seen[1]!.system,/unresolved tradeoff/);
      assert.match(f.seen[1]!.system,/without pressure/);
      assert.doesNotMatch(JSON.stringify(f.seen),/SECRET|private-target|Private Person|Confidential reason/);
      assert.ok(!JSON.stringify(f.seen).includes(receipt));
      assert.doesNotMatch(r!.reply,/UNTRUSTED/);
      assert.equal(execution()?.match?.selected,fresh?'recommender':'editor');
      assert.equal(r?.step?.profiles?.length??0,fresh?1:0);
      if(!fresh) {
        assert.equal(r?.step?.viewPass,undefined);
        assert.match(r!.reply,/share a book/);
        assert.deepEqual(execution()?.match?.ranking?.selected,[]);
      }
      const state=(await f.memory.read('viewer'))!.matches!;
      assert.equal(state.impressions.length,fresh?2:1);
      assert.equal(state.turns?.[0]?.reaction,'rejected');
      assert.equal(state.turns?.[1]?.act,fresh?'recommender':'editor');
      assert.equal(state.lessons[0]?.advice?.recommender,'changeAngle');
      assert.deepEqual(state.avoided,[]);
    });
  }
});

test('untrusted planner roles cannot authorize retrieval, unsafe alternatives and invented winners are ignored',async()=>{
  const f=scenario();
  await f.send('Find me matches');
  f.settings.roles.push('system','recommender');
  f.settings.unsafe=true;
  const reaction=await f.send('Not my type');
  assert.equal(reaction?.reply,'We can take a break.');
  assert.equal(reaction?.calls,2);
  assert.equal(f.searches.length,1);
  f.settings.invalid=true;
  f.settings.unsafe=false;
  const again=await f.send('Show me more. These all feel the same.');
  assert.equal(again?.step?.profiles?.length,1);
  assert.doesNotMatch(again!.reply,/UNTRUSTED|Discover/);
  f.settings.pause=true;
  const off=await f.send('Show me more. These all feel the same.');
  assert.match(off!.reply,/Matching is off/);
  assert.equal(f.searches.length,2);
});

test('single responder, explicit disinterest and permission to retrieve remain separate',async()=>{
  const f=scenario();
  f.settings.roles=['chitchat'];
  await f.send('I dislike hiking');
  assert.equal(f.searches.length,0);
  const rejection=await f.send('Not my type');
  assert.equal(rejection?.calls,2);
  assert.match(rejection!.reply,/break/);
  await f.send('Yes');
  assert.equal(f.searches.length,0);
  const g=scenario();
  await g.send('I dislike hiking');
  const confirm=await g.send('Reading');
  assert.match(confirm!.reply,/show you matches for reading/);
  assert.equal(g.searches.length,0);
  await g.send('Yes');
  assert.deepEqual(g.searches[0]?.topics,['reading']);
  assert.deepEqual(g.searches[0]?.avoided,['hiking']);
  const stop=await g.send('Just chat');
  assert.equal(stop?.calls,0);
  assert.equal(stop?.step,undefined);
});

test('commit only the delivered selection and discard pending writes after forget or learning disable',async()=>{
  for(const kind of ['clear','pauseLearning'] as const){
    const f=scenario();
    await f.send('I dislike hiking');
    const pending=await f.send('Show my picks',[],true);
    assert.equal((await f.memory.read('viewer'))?.matches?.impressions.length,0);
    await f.memory.control('viewer',{kind});
    await pending?.commit?.();
    assert.equal((await f.memory.read('viewer'))?.matches,undefined);
  }
});

test('strict requests forbid even approved exceptions and a short history remains bounded',async()=>{
  const f=scenario();
  f.settings.difference=true;
  assert.equal((await f.send('Show me matches, no exceptions'))?.step?.profiles,undefined);
  f.settings.difference=false;
  for(let i=0;i<7;i++) await f.send('Show me more');
  assert.equal((await f.memory.read('viewer'))?.matches?.turns?.length,6);
});

test('hung providers cannot occupy the turn after cancellation and attempts stop at four', async()=>{
  const controller=new AbortController();
  const hung=within(controller.signal,()=>new Promise<never>(()=>{}));
  controller.abort();
  await assert.rejects(hung,{name:'AbortError'});
  let calls=0;
  const m={complete:async()=>{calls++;return '{}'}};
  const budget=new TurnBudget(m,m);
  await Promise.all(Array.from({length:6},()=>budget.ask('draft','draft',{})));
  assert.equal(calls,4);
});

test('a complaint about repetition keeps an explicitly liked topic and separate corrective strategy',async()=>{
  const f=scenario();
  await f.send('Find a match');
  await f.send('I like hiking, but I don’t want every date to be a hike');
  const state=(await f.memory.read('viewer'))!.matches!;
  assert.deepEqual(state.liked,['hiking']);
  assert.deepEqual(state.avoided,[]);
  assert.equal(state.lessons.at(-1)?.guidance,'changeAngle');
  assert.equal(f.searches.length,1);
  await f.send('I dislike hiking but I love reading');
  assert.deepEqual((await f.memory.read('viewer'))?.matches?.liked,['reading']);
  assert.deepEqual((await f.memory.read('viewer'))?.matches?.avoided,['hiking']);
});
