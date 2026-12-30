import { execution, withExecution } from '../feedback/execution';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { RecommendationPlanner, type Retrieve } from '../agent/recommendations';
import { MemberMemory } from '../agent/memory';
import { MemoryContainer } from './helpers/memoryContainer';
import { parseContextualChatInput } from '../contextTypes';
import { createOneHookApiClient } from '../oneHookApiClient';
import { emptyMemory, observe } from '../agent/matchMemory';
import { stableReference } from '../plaintextChatSessionStore';

function batch() {
  return { profiles: Array.from({length: 7}, (_, i) => ({
    userId: 'private-id-' + i, displayName: 'Private Name ' + i, interests: ['MUSIC'],
    photoKey: i === 1 ? 'media/private-id-1/chat/first' : 'media/someone-else/matching/other',
    differences: i === 1 ? ['height'] : [], reason: 'Enjoys music.',
  })), viewPass: 'viewer-proof' };
}
function fixture() {
  const container = new MemoryContainer();
  const memory = new MemberMemory(container.asContainer());
  const calls: string[] = [];
  const requests: Parameters<Retrieve>[0][] = [];
  const model = { complete: async (role: string, data: string) => {
    assert.doesNotMatch(data, /private-id|Private Name|viewer-proof|token-proof/);
    calls.push(role);
    if (role.includes('Classify')) return JSON.stringify({ response: 'rejected', guidance: 'narrow', next: 'editor',
      consult:['chitchat','editor','recommender'], advice:{editor:'narrow',recommender:'changeAngle'} });
    if (role.includes('Choose one existing')) return JSON.stringify({selected:'p0',reason:'clarify'});
    if (role.includes('Recommender.')) return JSON.stringify({ order: [1,1,8,-1,0,2,3,4,5], exception: 1 });
    return JSON.stringify({chitchat:'Take your time.',editor:'What about live music?'});
  } };
  const planner = new RecommendationPlanner(model, model, async q => { requests.push(q); return batch(); });
  const send = async (message: string, events: string[] = [], subject = 'viewer') =>
    planner.run(parseContextualChatInput({message, recommendationEvents: events}, 4000),
      subject, 'token-proof', randomUUID(), undefined, await memory.read(subject), memory);
  return { send, planner, memory, container, calls, requests };
}

test('one selected reply, five real profiles, a grounded difference, no identity in the prompts', async () => {
  const f = fixture();
  const first = await f.send('Find me someone who enjoys music');
  assert.equal(first?.calls, 1);
  assert.equal(first?.step?.kind,'matches');
  assert.equal(first?.step?.profiles?.length,5);
  assert.equal(new Set(first?.step?.profiles?.map(p => p.userId)).size,5);
  assert.equal(first?.step?.profiles?.[0]?.userId,'private-id-1');
  assert.equal(first?.step?.profiles?.[0]?.photoKey, 'media/private-id-1/chat/first');
  assert.ok(first?.step?.profiles?.slice(1).every(card => !card.photoKey));
  assert.match(first!.step!.profiles![0]!.difference!, /height range/);
  assert.deepEqual(f.requests[0]?.topics, ['music']);
  assert.equal(f.requests[0]?.memberToken, 'token-proof');
  const receipt = first!.step!.profiles![0]!.receipt;
  const second = await f.send('Show me more',[receipt + '.skip']);
  assert.equal(second?.calls, 4);
  assert.equal(second?.reply, 'What about live music?');
  assert.equal(second?.step?.profiles,undefined);
  assert.equal(second?.step?.kind, 'matches');
  assert.ok(f.requests[1]?.exclude?.includes(stableReference('private-id-1')));
  assert.equal((await f.memory.read('viewer'))?.matches?.scores.music,-3);
  assert.equal((await f.memory.read('viewer'))?.matches?.lessons.at(-1)?.guidance,'narrow');
  assert.doesNotMatch([...f.container.blobs.values()].join(''), /private-id|Private Name|viewer-proof|token-proof/);
});

test('explicit dislikes and height direction survive topic switches and respect member boundaries and erasure', async () => {
  const f = fixture();
  await f.send('I don’t like short girls');
  await f.send('I dislike hiking');
  assert.equal(f.requests.length,0);
  assert.equal(await f.send('Plan a date in London'), undefined);
  await f.send('Find a match');
  assert.deepEqual(f.requests[0]?.avoided,['hiking']);
  assert.equal(f.requests[0]?.heightDirection,'taller');
  await f.send('Suggest matches', [], 'another');
  assert.equal(f.requests[1]?.heightDirection,undefined);
  await f.memory.control('viewer', {kind:'clear'});
  assert.equal(await f.memory.read('viewer'),undefined);
  await f.memory.control('viewer', {kind:'pauseLearning'});
  await f.send('Find a match');
  assert.equal(f.requests.at(-1)?.useHistory,false);
  assert.equal((await f.memory.read('viewer'))?.matches,undefined);
});

test('negative feedback adjusts strategy without pushing a new batch, and topic change stops retrieval', async () => {
  const f = fixture();
  await f.send('Find a match');
  const correction = await f.send("That's not what I want");
  assert.equal(correction?.reply,'What about live music?');
  assert.equal(correction?.step?.profiles, undefined);
  const pause = await f.send('Just chat');
  assert.match(pause!.reply,/leave matches/);
  assert.equal(pause?.calls,0);
  assert.equal(f.requests.length,1);
  assert.equal(await f.send('Next'),undefined);
  assert.equal(await f.planner.run(parseContextualChatInput({message:'Find a match',matchId:'connection'},4000),
    'viewer','token',randomUUID(), undefined,undefined),undefined);
});

test('untrusted, duplicate, expired and conflicting observations cannot inflate learning', () => {
  const state = emptyMemory();
  state.impressions.push({receipt:'given', target:'opaque',tags:['music'],until:100});
  observe(state,['forged.open', 'given.open','given.open','given.dwell'], 50);
  assert.equal(state.scores.music,2);
  observe(state,['given.skip','given.dwell'],60);
  assert.equal(state.scores.music,-3);
  observe(state,['given.open'],100);
  assert.equal(state.impressions.length,0);
  assert.throws(() => parseContextualChatInput({message:'Hello',recommendationEvents:['target.skip']},4000));
  assert.throws(() => parseContextualChatInput({message:'Hello',matchId:'pair',recommendationEvents:[randomUUID()+'.open']},4000));
});

test('unavailable model cannot authorize soft exceptions, missing proof cannot produce cards', async () => {
  const down = { complete: async () => { throw Error('timeout'); } };
  const input = parseContextualChatInput({ message: 'Find a match' },4000);
  const run = (fetch: Retrieve) => new RecommendationPlanner(down,down,fetch)
    .run(input,'viewer','token',randomUUID(),undefined,undefined);
  assert.equal((await run(async () => batch()))?.step?.profiles?.length,4);
  assert.equal((await run(async () => ({profiles:batch().profiles})))?.step?.profiles,undefined);
  assert.equal((await run(async () => { throw Error('Matching down'); }))?.step?.profiles,undefined);
});

test('only the signed IAM profile route receives the member proof, never a device position, prompt or viewer ID', async () => {
  let sent = 0;
  const api = createOneHookApiClient({baseUrl:'https://test.invalid/gamma',timeoutMs:800,
    signer: { sign: async ({headers,body,url}) => {
      assert.equal(url.pathname,'/gamma/matching/internal/recommendations');
      assert.equal(headers['X-OneHook-Member-Token'],'member-proof');
      assert.deepEqual(JSON.parse(body!),{topics:['music']});
      return {...headers,authorization:'signed'};
    } },
    fetchImpl: async (_url, init) => {
      sent++;
      assert.equal(init?.method,'POST');
      assert.equal(new Headers(init?.headers).get('authorization'),'signed');
      assert.equal(init?.redirect,'error');
      return Response.json(batch());
    } });
  await api.recommendProfilesInternal({memberToken:'member-proof',topics:['music']});
  assert.equal(sent,1);
});

test('single profile requests, an explicit stop and an affirmative restart respect the requested batch', async () => {
  const f = fixture();
  assert.equal((await f.send('Show me one match'))?.step?.profiles?.length, 1);
  assert.equal((await f.send('I don’t want you to show me profiles'))?.step, undefined);
  assert.equal(f.requests.length, 1);
  assert.equal((await f.send('Show my picks'))?.step?.profiles?.length, 5);
  assert.equal(f.requests.length, 2);
});

test('State must confirm matching is on before requesting profiles', async () => {
  let calls = 0;
  const model = {complete: async () => '{}'};
  for (const status of ['OFF', 'ERASING', 'unavailable']) {
    const planner = new RecommendationPlanner(model, model, async () => {
      calls++;
      return batch();
    }, Date.now, async () => {
      if (status === 'unavailable') throw Error('timeout');
      return { status };
    });
    const input = parseContextualChatInput({message: 'Find a match'}, 4000);
    assert.equal((await planner.run(input, 'viewer', 'proof', randomUUID(), undefined, undefined))?.step?.profiles, undefined);
  }
  assert.equal(calls, 0);
});

test('advice, own-profile help and a topic switch after a skip cannot authorize retrieval', async () => {
  const f = fixture();
  const initial = await f.send('Show me matches');
  const skip = initial!.step!.profiles![0]!.receipt + '.skip';
  for (const question of ['How can I meet people?', 'Show me how to improve my dating profile',
    'I can’t find someone', 'Why do you recommend these profiles?']) {
    assert.equal(await f.send(question, [skip]), undefined);
  }
  assert.equal(f.requests.length, 1);
  assert.equal((await f.memory.read('viewer'))?.matches?.scores.music, -3);
});

test('a focused follow-up continues the active search', async () => {
  const f = fixture();
  await f.send('Find a match');
  await f.send('What about hiking?');
  assert.deepEqual(f.requests[1]?.topics, ['hiking']);
});

test('capture search decisions without profile identities, passes, tokens or card receipts',async()=>{
  const f=fixture();
  await withExecution('PRO',async()=>{
    const result=await f.send('Find me someone who enjoys music');
    assert.equal(result?.step?.profiles?.length,5);
    const trace=execution()!;
    assert.deepEqual(trace.match?.topics,['music']);
    assert.equal(trace.match?.selected,'recommender');
    assert.ok(trace.tools.some(t=>t.name==='matching.selection'&&t.count===5));
    assert.doesNotMatch(JSON.stringify(trace),/private-id|Private Name|viewer-proof|token-proof|photoKey|receipt/);
  });
});

test('a short batch request uses only the active matching conversation and honors the requested count', async () => {
  const f = fixture();
  assert.equal(await f.send('Show just one'), undefined);
  await f.send('Find me someone who enjoys ice cream');
  const one = await f.send('Show just one');
  assert.equal(one?.step?.profiles?.length, 1);
  assert.deepEqual(f.requests[1]?.topics, ['ice cream']);
  assert.equal((await f.send('Show me only two'))?.step?.profiles?.length, 2);
  assert.equal((await f.send('More profiles please'))?.step?.kind, 'matches');
  await f.send('Just chat');
  assert.equal(await f.send('Show just one'), undefined);
  assert.equal(f.requests.length, 4);
});

test('a new task that starts with “more” does not grant permission to look up another profile', async () => {
  for (const task of ['Show me more date ideas', 'More help with messaging', 'Next week plan a date']) {
    const f = fixture();
    await f.send('Find a match');
    const calls = f.calls.length;
    assert.equal(await f.send(task), undefined, task);
    assert.equal(f.calls.length, calls);
    assert.equal(await f.send('Next'), undefined);
    assert.equal(f.requests.length, 1);
  }
});

test('negative search requests cannot open the shortlist or grant permission for another turn', async () => {
  for (const message of ['I would rather not see profiles', 'Please do not show me more matches', 'I no longer want to see profiles', 'I am not looking for matches']) {
    const f = fixture();
    await f.send('Find a match');
    const stopped = await f.send(message);
    assert.equal(stopped?.calls, 0, message);
    assert.equal(stopped?.step, undefined);
    assert.equal(await f.send('Next'), undefined);
    assert.equal(f.requests.length, 1);
  }
});

test('standalone reactions commit without chat, survive lost acknowledgements and inform the next act once', async () => {
  const f = fixture();
  const first = await f.send('Find me someone who enjoys music');
  const id = first!.step!.profiles![0]!.receipt;
  const send = (action: string) => f.memory.recordCardEvents('viewer', [id + '.' + action]);
  assert.equal(await f.memory.recordCardEvents('other', [id + '.skip']), 0);
  assert.equal(await f.memory.read('other'), undefined);
  const results = await Promise.all([send('open'), send('open')]);
  assert.equal(results[0] + results[1], 1);
  assert.equal(await send('dwell'), 1);
  assert.equal(await send('skip'), 1);
  assert.equal(await send('skip'), 0);
  assert.equal(await send('open'), 0);
  const saved = (await f.memory.read('viewer'))!.matches!;
  assert.equal(saved.scores.music, -3);
  assert.equal(saved.impressions[0]!.pendingSkip, true);
  assert.equal(f.calls.length, 1);
  await f.send('Show me more');
  const next = (await f.memory.read('viewer'))!.matches!;
  assert.equal(next.impressions[0]!.pendingSkip, undefined);
  assert.equal(next.lessons.at(-1)?.pattern, 'rejected');
  assert.equal(next.scores.music, -3);
});

test('racing a new shortlist preserves acknowledged reactions, but cannot undo a memory control', async () => {
  const f = fixture();
  const first = await f.send('Find me someone who enjoys music');
  const event = first!.step!.profiles![0]!.receipt + '.skip';
  const old = await f.memory.read('viewer');
  const plan = structuredClone(old!.matches!);
  plan.revision = randomUUID();
  plan.impressions.push({receipt:randomUUID(), target:'new', tags:[], until:Date.now()+1000});
  assert.equal(await f.memory.recordCardEvents('viewer', [event]), 1);
  assert.equal(await f.memory.saveMatches('viewer', plan, old), true);
  const newer = await f.memory.read('viewer');
  assert.equal(newer!.matches!.scores.music, -3);
  assert.equal(newer!.matches!.impressions.length, 6);
  await f.memory.control('viewer', {kind:'pauseLearning'});
  assert.equal(await f.memory.saveMatches('viewer', plan, newer), false);
  assert.equal(await f.memory.recordCardEvents('viewer', [event]), 0);
  assert.equal((await f.memory.read('viewer'))!.matches, undefined);
  f.container.failPrefix = 'memory/';
  await assert.rejects(f.memory.recordCardEvents('viewer', [event]));
});
