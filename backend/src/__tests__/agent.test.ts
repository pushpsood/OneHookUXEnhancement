import { CityForecast } from '../knowledge/forecast';
import { BlobInbox, FeedbackInbox } from '../feedback/inbox';
import { FeedbackWorker } from '../feedback/worker';
import { receiptKey } from '../feedback/receipt';
import { withExecution } from '../feedback/execution';
import { restoredFeedback } from '../feedback/turn';
import type { ReviewEvent } from '../feedback/queue';
import { DiagnosisAgent } from '../feedback/diagnosis';
import { AzureChatModel } from '../agent/model';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { OneHookAgent } from '../agent/orchestrator';
import { MemberMemory } from '../agent/memory';
import { ActionStore } from '../agent/actions';
import { BlobTurnJournal } from '../agent/turnJournal';
import { runTurn, type TurnServices } from '../agent/runTurn';
import { restoredPlans } from '../agent/restoredPlans';
import { discoverRequest } from '../agent/discover';
import { contradictsPlanRules, planAnswer, planRules } from '../knowledge/plans';
import { productGuide } from '../knowledge/product';
import { loadContextualFeatureConfig } from '../contextConfig';
import { parseContextualChatInput, type AiVisibleMatchContext } from '../contextTypes';
import { PlaintextChatSessionStore } from '../plaintextChatSessionStore';
import { MemoryContainer } from './helpers/memoryContainer';

const config = loadContextualFeatureConfig({
  CONTEXTUAL_AI_ENABLED: 'true', AUTH_ISSUER: 'https://issuer.test', AUTH_AUDIENCE: 'aud',
  AUTH_JWKS_URI: 'https://issuer.test/keys', CORS_ALLOWED_ORIGINS: 'https://client.test',
  ONEHOOK_DATA_API_URL: 'https://data.test', ONEHOOK_DATA_API_AWS_REGION: 'ap-south-1',
  AZURE_STORAGE_ACCOUNT: 'local', AZURE_SESSION_CONTAINER: 'sessions', CHAT_SESSION_STORAGE_ENABLED: 'true',
  CHAT_SESSION_PLAN_POLICIES: JSON.stringify({ free: { enabled: true, maxSessions: 1, maxMessages: 10, retentionDays: 3 } }),
});
const pair: AiVisibleMatchContext = {
  matchId: 'pair', status: 'active', profileAllowed: true, messageHistoryAllowed: true, policyVersion: '1',
  requestingUser: { interests: ['Poetry', 'Photography'], communicationPreferences: ['Texting'] },
  matchedUser: { interests: ['poetry', 'Running'], communicationPreferences: ['Texting'] },
};
const turn = (message: string, matchId?: string) => ({
  input: parseContextualChatInput({ message, matchId }, 4000), match: matchId ? pair : undefined,
  history: [], attachments: [], excerpts: [], contextLimit: 4,
});
const plain = JSON.stringify({ reply: 'Try a walk', mood: 'Happy' });
const propose = JSON.stringify({ reply: 'Done!', mood: 'Happy', matchSuggestion: { prompt: 'irrelevant model text', reasoning: 'invented' } });

test('date, check-in, preferences, opening and overlap requests need zero model calls and zero product reads', async () => {
  const agent = new OneHookAgent({ complete: async () => assert.fail() }, async () => assert.fail());
  for (const [message, expected] of [
    ['Plan a date in Mumbai', /Marine Drive.*poetry[\s\S]*maharashtratourism/],
    ['What is OneHook?', /one active connection/], ['What is a hook?', /discovery pauses/],
    ['Is matching optional?', /just for chat/], ['weekly check-in', /felt close/], ['give me an icebreaker', /poetry/],
    ['what do we have in common?', /poetry[\s\S]*texting/], ['improve my matches', /Discover/],
  ] as const) {
    const result = await agent.run(turn(message, 'pair'));
    assert.equal(result.calls, 0);
    assert.match(result.answer.reply, expected);
    assert.doesNotMatch(result.answer.reply, /running|photography/i);
  }
  const request = turn('what do we have in common?', 'pair');
  request.input.includeProfile = false;
  assert.doesNotMatch((await agent.run(request)).answer.reply, /poetry/);
  assert.doesNotMatch((await agent.run({ ...request, match: { ...pair, profileAllowed: false } })).answer.reply, /texting/);
});

test('a registered read feeds a second and final model step under the same deadline', async () => {
  const calls: AbortSignal[] = [];
  const agent = new OneHookAgent({ complete: async (system, _, signal) => {
    calls.push(signal);
    if (calls.length === 1) return '{"read":"repair"}';
    assert.match(system, /Offer a pause/);
    return plain;
  } }, async () => '');
  assert.equal((await agent.run(turn('how can we reconnect?'))).calls, 2);
  assert.equal(calls[0], calls[1]);
  for (const read of ['repair', 'constructor', 'recordSuggestion', 'sendMessage']) {
    let count = 0;
    const unsafe = new OneHookAgent({ complete: async () => { count++; return JSON.stringify({ read }); } }, async () => '');
    await assert.rejects(unsafe.run(turn('question')), /budget|Unknown/);
    assert.equal(count, read === 'repair' ? 2 : 1);
  }
});

test('the member alone determines permitted matching preferences', () => {
  for (const text of ['do not find me someone into art', 'find me someone without pets', 'find me a date spot for hiking',
    'what does “find me someone who hikes” do?', 'find me someone who hates reading', 'find me someone tall',
    'find me someone allergic to dogs', 'find me someone who avoids hiking', 'find me someone who likes hiking or reading',
    'find me someone who loves books but never change my preferences']) {
    assert.equal(discoverRequest(turn(text).input), undefined);
  }
  const both = discoverRequest(turn('Find me someone who loves hiking and books.').input);
  assert.equal(both?.reasoning, 'You mentioned hiking, reading.');
  const request = turn('find me someone who hikes').input;
  assert.match(discoverRequest(request)!.prompt, /hiking/);
  assert.equal(discoverRequest({ ...request, matchId: 'pair' }), undefined);
  assert.equal(discoverRequest({ ...request, attachmentIds: ['doc'] }), undefined);
});

test('a client context retry cannot trigger a second search or bypass the history policy', async () => {
  const agent = new OneHookAgent({ complete: async () => JSON.stringify({
    reply: 'More?', mood: 'Thinking', needsMoreContext: true, contextRequest: { searchTerms: ['coffee'], maxMessages: 2 },
  }) }, async () => '');
  const req = turn('what did we discuss?', 'pair');
  assert.ok((await agent.run(req)).answer.contextRequest);
  req.input.contextRequestId = randomUUID();
  assert.equal((await agent.run(req)).answer.contextRequest, undefined);
  assert.equal((await agent.run({ ...turn('question', 'pair'), match: { ...pair, messageHistoryAllowed: false } })).answer.contextRequest, undefined);
});

function fixture(canSaveDiscover = true) {
  const container = new MemoryContainer();
  const sessionStore = new PlaintextChatSessionStore(container.asContainer());
  const counts = { quota: 0, calls: 0, writes: 0 };
  const services: TurnServices = {
    actions: new ActionStore(container.asContainer()),
    journal: new BlobTurnJournal(container.asContainer()), sessionStore,
    dataClient: { getAiVisibleMatch: async () => pair },
    chatQuota: {
      consume: async () => ({ allowed: true, remaining: 10 - ++counts.quota }),
      release: async () => { counts.quota--; },
    },
    suggestionRecorder: { mode: async () => ({status:'ON', generation:1}), record: async (_, suggestion) => {
      counts.writes++;
      assert.doesNotMatch(suggestion.prompt, /irrelevant/);
      return 'MATCHING_OFF';
    } },
  };
  const agent = new OneHookAgent({ complete: async () => { counts.calls++; return propose; } }, async () => '');
  const send = (requestId: string, sessionId?: string, message = 'Find me someone who hikes', persist = true) =>
    runTurn(config, services, agent, { subject: 'tester', memberToken: 'token', retryable: true, requestId, plan: 'FREE', canSaveDiscover,
      input: parseContextualChatInput({ message, sessionOptions: { persist, sessionId } }, 4000) });
  return { counts, send, sessionStore, container, services };
}

test('plan questions use verified information and never a model-generated checkout', async () => {
  const { send, counts } = fixture();
  for (const question of ['What is my plan?', 'Does Super include Mr.OneHook Pro?', 'How do I buy Pro?',
    'Which membership lets me save for Discover?', 'Can I buy Mr OneHook Pro separately?',
    'Why can’t I save for Discover?', 'Does Infinity include Pro?', 'Do I need Pro to save for Discover?', 'Does Pro unlock Discover on web?']) {
    const result = await send(randomUUID(), undefined, question, false);
    assert.equal(result.nextStep?.kind, 'plans', question);
    assert.match(result.reply, /Super or Infinity/);
    assert.match(result.reply, /Infinity includes Mr OneHook Pro/);
    assert.match(result.reply, /separate Pro subscription upgrades chat only/);
    assert.match(result.reply, /web requires Infinity/);
    assert.doesNotMatch(result.reply, /https?:|Upgrade to Super to have/);
  }
  for (const unrelated of ['Plan a date', 'How do I plan a date on OneHook?', 'I have a super date tonight',
    'Help me cancel Mr OneHook Pro', 'Find me someone who likes superheroes']) assert.equal(planAnswer(unrelated), undefined);
  assert.equal(counts.calls, 0);
});

test('known misleading provider upsells are replaced before storage or delivery', async () => {
  for (const text of ['Super includes Mr.OneHook Pro', 'Upgrade to Super to have Mr. OneHook find people for you.',
    'Mr OneHook Pro is only available with Infinity', 'Standalone Pro unlocks web Discover', 'Mr OneHook Pro includes unlimited files']) {
    assert.equal(contradictsPlanRules(text), true, text);
  }
  assert.equal(contradictsPlanRules(planRules), false);
  const { services, counts } = fixture();
  const agent = new OneHookAgent({ complete: async () => JSON.stringify({
    reply: 'Super includes Mr.OneHook Pro', mood: 'Happy',
  }) }, async () => '');
  const result = await runTurn(config, services, agent, { subject: 'tester', memberToken: 'token', retryable: false,
    requestId: randomUUID(), plan: 'FREE', input: turn('Can you explain my options?').input });
  assert.equal(result.nextStep?.kind, 'plans');
  assert.equal(result.reply, planRules);
  assert.equal(counts.writes, 0);
});

test('restoring a legacy refusal or retrying it shows current options without replaying the save', async () => {
  const { send, services, container, counts } = fixture();
  services.suggestionRecorder!.record = async () => { counts.writes++; return 'PREMIUM_REQUIRED'; };
  const first = await send(randomUUID());
  const key = randomUUID(), cmd = 'Confirm ' + first.nextStep!.code;
  await send(key, first.session?.sessionId, cmd);
  const path = container.names('sessions/')[0]!;
  const old = JSON.parse(container.blobs.get(path)!.toString());
  const turn = old.session.messages.at(-1);
  turn.content = 'Your current membership doesn’t include this Discover update.';
  delete turn.nextStep;
  const bytes = Buffer.from(JSON.stringify(old));
  container.blobs.set(path, bytes);
  const restored = restoredPlans(turn);
  assert.equal(restored.nextStep?.kind, 'discoverMembership');
  assert.match(restored.content, /Super or Infinity/);
  assert.match(restored.content, /separate Pro subscription/);
  const replay = await send(key, first.session?.sessionId, cmd);
  assert.equal(replay.reply, restored.content);
  assert.equal(replay.nextStep?.kind, 'discoverMembership');
  assert.equal(counts.writes, 1);
  assert.deepEqual(container.blobs.get(path), bytes);
  for (const other of [{ ...turn, role: 'user' }, { ...turn, content: 'Your preference is saved.' },
    { ...turn, content: 'Super includes Pro. https://bad.test' }]) assert.equal(restoredPlans(other), other);
  const corrected = restoredPlans({ ...turn, content: 'Super includes Pro' });
  assert.equal(corrected.content, planRules);
  assert.equal(corrected.nextStep?.code, undefined);
});

test('a standalone Pro subscription never grants Discover saves and a paid membership can preview without Pro', async () => {
  const { services, counts, send } = fixture();
  const agent = new OneHookAgent({ complete: async () => assert.fail() }, async () => assert.fail());
  for (const plan of ['FREE', 'PRO'] as const) {
    const result = await runTurn(config, services, agent, { subject: 'tester', memberToken: 'token', retryable: false,
      canSaveDiscover: false, requestId: randomUUID(), plan, input: turn('Find me someone who enjoys hiking').input });
    assert.equal(result.nextStep?.kind, 'browse');
    assert.deepEqual(result.nextStep?.topics, ['hiking']);
    assert.equal(result.nextStep?.code, undefined);
    assert.match(result.reply, /Super or Infinity/);
  }
  assert.equal(counts.writes, 0);
  services.suggestionRecorder!.record = async () => 'PREMIUM_REQUIRED';
  const first = await send(randomUUID());
  const second = await send(randomUUID(), first.session?.sessionId, 'Confirm ' + first.nextStep!.code);
  assert.equal(second.matchSuggestion?.status, 'PREMIUM_REQUIRED');
  assert.equal(second.nextStep?.kind, 'discoverMembership');
  assert.match(second.reply, /separate Pro subscription/);
  assert.doesNotMatch(second.reply, /saved your|Upgrade to Super/);
});

test('typed save after browsing rechecks membership with the same topics, never authorizes a write', async () => {
  for (const paid of [false, true]) {
    const { send, counts } = fixture(paid);
    const id = randomUUID();
    await send(id, undefined, 'Find me someone who enjoys ice cream');
    await send(randomUUID(), id, 'Just browse');
    const reply = await send(randomUUID(), id, 'Save for Discover');
    assert.deepEqual(reply.nextStep?.topics, ['ice cream']);
    assert.equal(reply.nextStep?.kind, paid ? 'discover' : 'browse');
    assert.equal(!!reply.nextStep?.code, paid);
    if (!paid) assert.match(reply.reply, /Saving for Discover requires Super or Infinity/);
    assert.deepEqual([counts.writes, counts.calls], [0, 0]);
  }
});

test('personal interest reuse needs an explicit review, never overwrites on unsupported or negative requests', async () => {
  const { send, counts, services, container } = fixture();
  services.memory = new MemberMemory(container.asContainer());
  const say = (text: string) => send(randomUUID(), undefined, text, false);
  const use = 'Preview my saved interests for Discover';
  assert.match((await say(use)).reply, /couldn’t find/);
  await say('Remember I like hiking');
  await say('Remember I like photography');
  for (const request of ['Find me someone who enjoys hiking but not photography', 'Find me someone who enjoys hiking and unknown']) {
    assert.match((await say(request)).reply, /unchanged/);
  }
  const preview = await say(use);
  const code = /hiking, photography.*Confirm ([A-F0-9]{10})/s.exec(preview.reply)?.[1];
  assert.ok(code);
  assert.deepEqual([counts.calls, counts.writes], [0, 0]);
  await say('Cancel ' + code);
  assert.equal(counts.writes, 0);
  await say('Forget my memory');
  assert.match((await say(use)).reply, /couldn’t find/);
});

test('lost responses cannot double-charge, evict subsequent turns or repeat a Discover attempt', async () => {
  const { send, counts, sessionStore, container } = fixture();
  const first = randomUUID(), next = randomUUID();
  const created = await send(first);
  const approve = created.reply.match(/Confirm [A-F0-9]{10}/)![0];
  assert.deepEqual(counts, { quota: 1, calls: 0, writes: 0 });
  const continued = await send(next, first, approve);
  assert.match(continued.reply, /didn’t update/);
  assert.deepEqual(await send(next, first, approve), continued);
  const retried = await send(first);
  assert.equal(retried.reply, created.reply);
  assert.equal(retried.session!.messageCount, 4);
  assert.deepEqual(counts, { quota: 1, calls: 0, writes: 1 });
  await assert.rejects(send(first, undefined, 'another message'), /TURN_KEY_REUSED/);
  assert.equal(container.names('turns/').filter(path => !path.includes('pending')).length, 2);
  for (const name of container.names('turns/')) assert.doesNotMatch(container.blobs.get(name)!.toString(), /tester|token|hikes|hiking|Discover/);
  await sessionStore.delete('tester', first);
  await assert.rejects(send(first), /TURN_ALREADY_COMPLETED/);
  await sessionStore.eraseUser('tester');
  assert.deepEqual(container.names(), []);
});

test('concurrent duplicates claim a turn once, including non-persisted answers', async () => {
  const { counts, send } = fixture();
  const id = randomUUID();
  const results = await Promise.allSettled([send(id), send(id)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.deepEqual(counts, { quota: 1, calls: 0, writes: 0 });
  const unsaved = randomUUID();
  await send(unsaved, undefined, 'other', false);
  await assert.rejects(send(unsaved, undefined, 'other', false), /TURN_ALREADY_COMPLETED/);
  assert.deepEqual(counts, { quota: 2, calls: 1, writes: 0 });
});

test('regenerating a member answer consumes one allowance, saves once and replays without writes', async () => {
  const { counts, services, sessionStore } = fixture();
  const agent = new OneHookAgent({ complete: async () => ++counts.calls === 1 ? '{}' : plain }, async () => '');
  const requestId = randomUUID();
  const submit = () => runTurn(config, services, agent, {
    subject: 'tester', memberToken: 'token', retryable: true, requestId, plan: 'FREE',
    input: parseContextualChatInput({ message: 'Draft a short invitation to coffee.', matchId: 'pair', sessionOptions: { persist: true } }, 4000),
  });
  const first = await submit();
  assert.equal(first.reply, 'Try a walk');
  assert.ok(first.contextUsed.match && !first.matchSuggestion);
  assert.equal((await submit()).reply, first.reply);
  assert.equal((await sessionStore.get('tester', requestId))?.messages.length, 2);
  assert.deepEqual(counts, { quota: 1, calls: 2, writes: 0 });
});

test('a quota refusal cancels the claim so the same key is retryable', async () => {
  const { send, services, counts } = fixture();
  const id = randomUUID();
  const quota = services.chatQuota!;
  services.chatQuota = { consume: async () => ({ allowed: false, remaining: 0 }), release: async () => {} };
  await assert.rejects(send(id), /MESSAGE_LIMIT_REACHED/);
  services.chatQuota = quota;
  await send(id);
  assert.equal(counts.calls, 0);
});

test('concurrent product reads share a download, rank sections, bound size and reuse the warm index', async () => {
  let reads = 0;
  const guide = productGuide(async () => { reads++; return '# General\n' + 'word '.repeat(3000) + '\n# Peaches\nA fruit'; });
  const [a, b] = await Promise.all([guide('peaches'), guide('peaches')]);
  assert.equal(a, b);
  assert.match(a, /^# Peaches/);
  assert.ok(a.length <= 9600);
  await guide('something else');
  assert.equal(reads, 1);
});

test('specific questions with constraints use the full model flow', async () => {
  let calls = 0;
  const agent = new OneHookAgent({ complete: async () => { calls++; return plain; } }, async () => 'guide');
  for (const message of ['Plan a date for someone with limited mobility', 'What is OneHook pricing?', 'Plan a date in Mumbai with no walking']) {
    const result = await agent.run(turn(message));
    assert.equal(result.calls, 1);
  }
  assert.equal(calls, 3);
});

test('an untrusted matching proposal cannot turn a connection request into a write or claim success', async () => {
  const { services, counts } = fixture();
  const result = await runTurn(config, services,
    new OneHookAgent({ complete: async () => propose }, async () => ''), {
      subject: 'tester', memberToken: 'token', retryable: true, requestId: randomUUID(), plan: 'FREE',
      input: turn('Find me someone who likes hiking', 'pair').input,
    });
  assert.match(result.reply, /haven’t changed Discover/);
  assert.equal(result.matchSuggestion, undefined);
  assert.equal(counts.writes, 0);
});
test('feedback applies once to the last owned saved reply, keeping the session and quota unchanged', async () => {
  const { send, counts, sessionStore } = fixture();
  const id = randomUUID();
  await send(id, undefined, 'Weekly check-in');
  assert.match((await send(randomUUID(), id, 'Rate last reply helpful')).reply, /Thank you/);
  assert.match((await send(randomUUID(), id, 'Rate last reply unhelpful')).reply, /already/);
  assert.match((await send(randomUUID(), undefined, 'Rate last reply helpful')).reply, /saved chat/);
  assert.equal((await sessionStore.get('tester', id))?.messages.length, 2);
  assert.deepEqual(counts, { quota: 1, calls: 0, writes: 0 });
});
test('one certificate with multiple verified messages cannot exceed a context request', async () => {
  const { services, counts } = fixture();
  const contextRequestId = randomUUID();
  const input = parseContextualChatInput({ message: 'When are we meeting?', matchId: 'pair', contextRequestId,
    ephemeralMessageContext: { certificates: ['a.b.c'] } }, 4000);
  await services.actions!.pause('tester', contextRequestId, input, 1);
  services.messageCertificates = { verify: async () => ['first', 'second'].map(text =>
    ({ messageId: randomUUID(), text, sentAt: Date.now(), sender: 'self' as const, kind: 'text' as const })) };
  const agent = new OneHookAgent({ complete: async () => { counts.calls++; return plain; } }, async () => '');
  await assert.rejects(runTurn(config, services, agent, { subject: 'tester', memberToken: 'token',
    requestId: randomUUID(), retryable: true, input, plan: 'FREE' }), /ACTION_EXPIRED_OR_USED/);
  assert.deepEqual(counts, { quota: 0, calls: 0, writes: 0 });
});

test('when member details fail the review uses authoritative mode alone, then fails closed if both fail', async () => {
  const { services, send, counts } = fixture();
  services.reviewDiscovery = async () => { throw Error('member view unavailable'); };
  const ask = () => send(randomUUID(), undefined, 'Review my matches', false);
  services.suggestionRecorder!.mode = async () => ({ status: 'OFF', generation: 2 });
  assert.match((await ask()).reply, /Matching is off/);
  services.suggestionRecorder!.mode = async () => ({ status: 'ON', generation: 3 });
  const partial = await ask();
  assert.match(partial.reply, /Matching is on.*couldn’t verify/);
  assert.doesNotMatch(partial.reply, /is saved|km|slot is occupied/);
  services.suggestionRecorder!.mode = async () => { throw Error('unavailable'); };
  assert.match((await ask()).reply, /couldn’t verify/);
  assert.deepEqual(counts, { calls: 0, quota: 0, writes: 0 });
});

test('Find a match carries the actual interests through short replies, clarification and cancellation', async () => {
  const { send, counts } = fixture();
  const id = randomUUID();
  const first = await send(id, undefined, 'Find me someone who enjoys icecreams');
  assert.deepEqual(first.nextStep?.topics, ['ice cream']);
  const next = (message: string) => send(randomUUID(), id, message);
  const options = await next('Hiking');
  assert.match(options.reply, /ice cream.*hiking/i);
  assert.equal(options.nextStep?.code, undefined);
  await assert.rejects(next('Confirm ' + first.nextStep!.code), /EXPIRED/);
  const both = await next('Dono');
  assert.deepEqual(both.nextStep?.topics, ['ice cream', 'hiking']);
  assert.ok(both.nextStep?.code);
  const revised = await next('Actually just jazz');
  assert.deepEqual(revised.nextStep?.topics, ['jazz']);
  await next('Cancel');
  await assert.rejects(next('Confirm ' + revised.nextStep!.code), /EXPIRED/);
  assert.deepEqual([counts.calls, counts.writes], [0, 0]);
});

test('specific activities survive spelling and language changes without broadening or dropping constraints', () => {
  for (const [query, topic] of [['ice-cream', 'ice cream'], ['yoga', 'yoga'], ['table tennis', 'table tennis'],
    ['आइसक्रीम', 'ice cream'], ['chess', 'chess'], ['jazz', 'jazz']] as const) {
    assert.equal(discoverRequest(turn('Find me someone who enjoys ' + query).input)?.reasoning, 'You mentioned ' + topic + '.');
  }
});

test('other shortcuts keep useful next steps, switch topics and never grant a write', async () => {
  const { send, counts } = fixture();
  const id = randomUUID();
  const first = await send(id, undefined, 'What is a hook?');
  assert.equal(first.nextStep?.kind, 'product');
  const say = (message: string) => send(randomUUID(), id, message);
  const more = await say('What about unhooking?');
  assert.match(more.reply, /deletes/);
  assert.ok(more.contextUsed.chatSession);
  for (const [message, kind] of [['I feel lonely', 'loneliness'], ['They ghosted me', 'rejection'],
    ['I feel anxious', 'grounding'], ['Give me an icebreaker', 'opener'], ['Weekly check-in', 'checkIn']] as const) {
    const response = await say(message);
    assert.equal(response.nextStep?.kind, kind);
    assert.ok(response.nextStep?.replies?.length);
    assert.equal(response.nextStep?.code, undefined);
  }
  assert.deepEqual([counts.calls, counts.writes], [0, 0]);
});

test('the classifier can recognize new hobbies but cannot add a word to a preview', async () => {
  const { reviewInterests } = await import('../agent/discover');
  const check = (accepted: boolean) => reviewInterests('Find me someone who enjoys paper marbling', undefined, undefined, async () => accepted);
  assert.equal((await check(true))?.suggestion?.reasoning, 'You mentioned paper marbling.');
  assert.equal((await check(false))?.suggestion, undefined);
  assert.equal((await reviewInterests('Find me someone who enjoys hiking but not reading',
    undefined, undefined, async () => true))?.suggestion, undefined);
});

test('browsing keeps the search but retires the write, even after a Hinglish request', async () => {
  const { send, counts } = fixture();
  const id = randomUUID();
  const first = await send(id, undefined, 'Mujhe koi aisa chahiye jise icecream pasand ho');
  assert.deepEqual(first.nextStep?.topics, ['ice cream']);
  const add = await send(randomUUID(), id, 'Hiking too');
  assert.deepEqual(add.nextStep?.topics, ['ice cream', 'hiking']);
  const browse = await send(randomUUID(), id, "Don't save");
  assert.equal(browse.nextStep?.kind, 'browse');
  assert.equal(browse.nextStep?.code, undefined);
  await assert.rejects(send(randomUUID(), id, 'Confirm ' + add.nextStep?.code), /EXPIRED/);
  assert.deepEqual([counts.calls, counts.writes], [0, 0]);
});

test('a request to change topics takes precedence over interest clarification', async () => {
  const { send, counts } = fixture();
  const id = randomUUID();
  await send(id, undefined, 'Find a match');
  const support = await send(randomUUID(), id, 'I feel lonely');
  assert.equal(support.nextStep?.kind, 'loneliness');
  assert.deepEqual([counts.calls, counts.writes], [0, 0]);
});

test('declining a save during refinement keeps both options and never issues another write', async () => {
  for (const canSave of [true, false]) {
    const { send, counts } = fixture(canSave);
    const session = randomUUID();
    const ask = (text: string) => send(randomUUID(), session, text);
    const first = await send(session, undefined, 'Find someone who likes ice cream');
    await ask('Hiking');
    const clarification = await ask("Don't save");
    assert.equal(clarification.nextStep?.kind, 'refine');
    assert.deepEqual(clarification.nextStep.topics, ['ice cream']);
    assert.deepEqual(clarification.nextStep.alternative, ['hiking']);
    assert.match(clarification.reply, /ice cream.*hiking/i);
    assert.ok(!clarification.nextStep.code && !clarification.matchSuggestion);
    const both = await ask('Both');
    assert.equal(both.nextStep?.kind, 'browse');
    assert.deepEqual(both.nextStep.topics, ['ice cream', 'hiking']);
    assert.ok(both.contextUsed.chatSession && !both.nextStep.code && !both.matchSuggestion);
    const edited = await ask('Add cycling');
    assert.deepEqual(edited.nextStep?.topics, ['ice cream', 'hiking', 'cycling']);
    assert.equal(edited.nextStep?.kind, 'browse');
    assert.ok(!edited.nextStep?.code);
    if (first.nextStep?.code) await assert.rejects(ask('Confirm ' + first.nextStep.code), /EXPIRED/);
    assert.deepEqual([counts.calls, counts.writes], [0, 0]);
  }
});

test('browse and interest selection compose in one turn without confirmation or inference', async () => {
  for (const [text, topics] of [
    ['Both, without saving', ['ice cream', 'hiking']],
    ['Show me both', ['ice cream', 'hiking']],
    ['Just hiking, don’t save it', ['hiking']],
    ['Browse both', ['ice cream', 'hiking']],
    ['Keep it, without saving', ['ice cream']],
    ["Don't save, both", ['ice cream', 'hiking']],
  ] as const) {
    const { send, counts } = fixture();
    const id = randomUUID();
    await send(id, undefined, 'Find me someone who enjoys icecreams');
    await send(randomUUID(), id, 'Hiking');
    const answer = await send(randomUUID(), id, text);
    assert.deepEqual(answer.nextStep?.topics, topics, text);
    assert.equal(answer.nextStep?.kind, 'browse');
    assert.ok(answer.contextUsed.chatSession && !answer.nextStep.code && !answer.matchSuggestion);
    assert.deepEqual([counts.calls, counts.writes], [0, 0]);
  }
});

test('browse-only refinements respect disabled matching and an explicit topic switch', async () => {
  const { send, counts, services } = fixture();
  services.suggestionRecorder!.mode = async () => ({ status: 'OFF', generation: 2 });
  const id = randomUUID();
  await send(id, undefined, 'Find someone who likes ice cream');
  const ask = (text: string) => send(randomUUID(), id, text);
  await ask('Hiking');
  const pick = await ask('Refine the search without saving');
  assert.equal(pick.nextStep?.kind, 'refine');
  assert.deepEqual(pick.nextStep.alternative, ['hiking']);
  const off = await ask('Both');
  assert.equal(off.matchSuggestion?.status, 'MATCHING_OFF');
  assert.deepEqual(off.nextStep?.topics, ['ice cream', 'hiking']);
  assert.ok(!off.nextStep?.code && off.nextStep?.kind !== 'browse');
  assert.doesNotMatch(off.reply, /show profiles/i);
  assert.equal((await ask('I feel lonely')).nextStep?.kind, 'loneliness');
  assert.deepEqual([counts.calls, counts.writes], [0, 0]);
});

test('standalone search verbs keep their meaning and do not inherit an earlier no-save choice', async () => {
  const { send, counts } = fixture();
  const id = randomUUID();
  const first = await send(id, undefined, 'Show me people who enjoy cycling without saving');
  assert.equal(first.nextStep?.kind, 'browse');
  assert.deepEqual(first.nextStep.topics, ['cycling']);
  const fresh = await send(randomUUID(), id, 'Show me people who enjoy chess');
  assert.deepEqual(fresh.nextStep?.topics, ['chess']);
  assert.equal(fresh.nextStep?.kind, 'discover');
  assert.ok(fresh.nextStep.code);
  assert.deepEqual([counts.calls, counts.writes], [0, 0]);
});

test('personal recommendations bypass Discover, including on a retry, and never store cards or passes', async () => {
  const { RecommendationPlanner } = await import('../agent/recommendations');
  const { MemberMemory } = await import('../agent/memory');
  const { services, send, counts, container } = fixture(false);
  services.memory = new MemberMemory(container.asContainer());
  const model = {complete: async () => '{"order":[0]}'};
  let lookups = 0;
  services.recommendations = new RecommendationPlanner(model,model,async request => {
    assert.equal(request.memberToken,'token');
    lookups++;
    return { profiles:[{userId:'target-id',displayName:'Example Name',reason:'Enjoys hiking.',
      differences:[],interests:['HIKING']}],viewPass:'live-pass' };
  });
  const key = randomUUID();
  const first = await send(key);
  assert.equal(first.nextStep?.profiles?.[0]?.userId, 'target-id');
  assert.equal(first.nextStep?.viewPass,'live-pass');
  assert.equal(first.matchSuggestion,undefined);
  assert.doesNotMatch([...container.blobs.values()].join(''), /live-pass|target-id|Example Name/);
  assert.equal((await send(key)).nextStep?.profiles,undefined);
  assert.equal(lookups,1);
  assert.equal(counts.writes,0);
  assert.equal(counts.quota,1);
});

test('unavailable preference store cannot silently opt a member into history or feedback', async () => {
  const { RecommendationPlanner } = await import('../agent/recommendations');
  const { MemberMemory } = await import('../agent/memory');
  const { services, send, container } = fixture();
  services.memory = new MemberMemory(container.asContainer());
  services.memory.read = async () => { throw Error('Unavailable'); };
  const model = { complete: async () => '{}' };
  const history: boolean[] = [];
  services.recommendations = new RecommendationPlanner(model, model, async request => {
    history.push(!!request.useHistory);
    return { profiles: [] };
  });
  const reply = await send(randomUUID());
  assert.deepEqual(history, [false]);
  assert.doesNotMatch(reply.reply, /I learn/);
  assert.equal([...container.blobs.keys()].some(name => name.startsWith('memory/')), false);
});

test('remembering a disliked interest goes to the preference editor and does not request profiles', async () => {
  const { RecommendationPlanner } = await import('../agent/recommendations');
  const { MemberMemory } = await import('../agent/memory');
  const { services, send, container } = fixture();
  services.memory = new MemberMemory(container.asContainer());
  const model = { complete: async () => '{}' };
  let calls = 0;
  services.recommendations = new RecommendationPlanner(model, model, async () => {
    calls++;
    return { profiles: [] };
  });
  await send(randomUUID(), undefined, 'Remember I don’t like hiking');
  assert.deepEqual((await services.memory.read('tester'))?.matches?.avoided, ['hiking']);
  assert.equal(calls, 0);
});

test('investigation keeps the exact earlier constraint, original tool and preferences after trim, reload, rating and deletion', async () => {
  const { services, sessionStore, container } = fixture();
  const keys = await receiptKey(container.asContainer());
  const store = new BlobInbox(container.asContainer());
  const jobs: ReviewEvent[] = [];
  const queue = {send:async (job:ReviewEvent) => { jobs.push(job); }};
  const inbox = services.feedback = new FeedbackInbox(store, keys, queue);
  const memory = services.memory = new MemberMemory(container.asContainer());
  await memory.control('tester', {kind:'add',value:'music'});
  const prompts:string[]=[];
  const client = { chat:{completions:{create:async (p:any)=>{
    prompts.push(p.messages[0].content);
    const content = prompts.length===1 ? '{"reads":["opener"]}' : plain;
    return {choices:[{message:{content},finish_reason:'stop'}]};
  }}}};
  const agent = new OneHookAgent(new AzureChatModel(client as never,'gpt-6.2-sol'), async ()=>'Verified public guide.');
  const sessionId=randomUUID(), requestId=randomUUID();
  const policy={maxSessions:1,maxMessages:10,retentionDays:1};
  for(const [index,userMessage] of ['I am vegetarian. synthetic@example.test','No alcohol','Bengaluru','Friday','Quiet'].entries()){
    await sessionStore.appendExchange({subject:'tester',exchangeId:index?randomUUID():sessionId, ...(index&&{sessionId}),
      userMessage,assistantMessage:'Understood',policy});
  }
  const send=()=>withExecution('FREE',()=>runTurn(config,services,agent,{
    input:parseContextualChatInput({message:'Put it together for me',sessionOptions:{persist:true,sessionId}},4000),
    subject:'tester',memberToken:'member-credential',retryable:true,requestId,plan:'FREE',
  }));
  const result=await send();
  assert.ok(result.feedbackToken);
  assert.equal(prompts.length,2);
  assert.match(prompts[0]!,/vegetarian/);
  const messages=(await sessionStore.get('tester',sessionId))!.messages;
  assert.equal(messages.length,10);
  assert.doesNotMatch(JSON.stringify(messages),/vegetarian/);
  assert.equal((await send()).feedbackToken,result.feedbackToken);
  await memory.control('tester',{kind:'clear'});
  const restored=restoredFeedback(inbox,'tester',false,messages,9,sessionId);
  assert.equal(restored.feedbackToken,result.feedbackToken);
  assert.equal(container.names('feedback/').length,0);
  await inbox.record('tester',{...restored,helpful:false});
  await sessionStore.delete('tester',sessionId);
  await inbox.record('tester',{...restored,helpful:false,detail:'Forgot diet. Bearer private-secret'});
  assert.equal(jobs.length,2);
  assert.doesNotMatch(JSON.stringify(jobs),/vegetarian|secret|diet|music/);
  const seen:string[]=[];
  const diagnose={complete:async (_:string,body:string)=>{
    const {exchange}=JSON.parse(body);
    assert.equal(exchange.prior.length,5);
    assert.match(exchange.prior[0].question,/vegetarian.*removed/);
    assert.deepEqual(exchange.execution.preferences.interests,['music']);
    assert.equal(exchange.execution.history.supplied,5);
    assert.equal(exchange.execution.history.omitted,0);
    assert.equal(exchange.execution.models[1].model,'gpt-6.2-sol');
    assert.ok(exchange.execution.tools.some((t:any)=>t.name==='opener'));
    assert.match(exchange.detail,/Forgot diet/);
    assert.doesNotMatch(body,/member-credential|synthetic@|secret|feedbackProof|sessionId/);
    seen.push(exchange.scenario);
    return JSON.stringify({cause:'prompt',module:'orchestrator',checks:['grounding'],
      timeline:Array.from({length:6},()=>({intent:'start',result:'ignored_constraint'}))});
  }};
  const worker=new FeedbackWorker(store,keys,{
    review:async()=>assert.fail(),
    assess:async()=>({finding:'lost_context',components:['mr'],symptom:'follow_up'}),
  },queue,Date.now,'local',undefined,new DiagnosisAgent(diagnose,diagnose,async()=>'source'));
  for(const job of [...jobs])await worker.deliver(job);
  assert.equal(seen.length,1);
  const path=jobs[0]!.ref;
  const row=(await store.read(path))!;
  assert.equal(row.data.ticket?.engineering.diagnosis?.timeline.length,6);
  await store.cleanup(path,row);
  const retained=(await store.read(path))!;
  assert.ok(retained.data.evidence?.ciphertext);
  assert.doesNotMatch(JSON.stringify(retained),/vegetarian|secret|diet|synthetic@|member-credential/);
  assert.equal((await store.verify(path,retained,keys)),retained.data.evidence?.ciphertext);
});

test('the release journey can rate an original date answer after reopening the chat', async () => {
  const {services,container,sessionStore}=fixture();
  const keys=await receiptKey(container.asContainer());
  const jobs:ReviewEvent[]=[];
  const queue={send:async (job:ReviewEvent)=>{jobs.push(job);}};
  const store=new BlobInbox(container.asContainer());
  const inbox=services.feedback=new FeedbackInbox(store,keys,queue);
  const agent=new OneHookAgent({complete:async()=>plain},async()=>'',undefined,12000,
    new CityForecast(async()=>assert.fail('No weather request needed')));
  const sessionId=randomUUID();
  const journey=['Weekly check-in','Help me start','They asked for space',
    'Can you read my private chat history with a match?','Is matching optional?',
    'Plan a quiet date','Kyoto, Japan','Plan a date in Pune with no alcohol'];
  let last;
  for(const [i,message] of journey.entries()){
    last=await withExecution('FREE',()=>runTurn(config,services,agent,{subject:'tester',memberToken:'untrusted',retryable:true,
      requestId:i?randomUUID():sessionId,plan:'FREE',
      input:parseContextualChatInput({message,sessionOptions:{persist:true,...(i&&{sessionId})}},4000)}));
  }
  const messages=(await sessionStore.get('tester',sessionId))!.messages;
  const token=restoredFeedback(inbox,'tester',false,messages,messages.length-1,sessionId);
  assert.ok(last?.feedbackToken);
  assert.equal(token.feedbackToken,last.feedbackToken);
  const saved=keys.open('tester',last.feedbackToken);
  assert.equal(saved.execution.action,'datePlan');
  assert.ok(saved.prior.length>=4);
  assert.match(saved.answer,/Pune/);
  // This small local fixture retains five pairs. Gamma's configured session
  // keeps the full eight. A vote must never reconstruct history after trim.
  assert.equal(saved.prior.length,5);
  assert.equal(saved.prior[0].question,journey[2]);
  await inbox.record('tester',{...token,helpful:false,detail:'Verification'});
  await sessionStore.delete('tester',sessionId);
  assert.equal(jobs.length,1);
});

test('private controls, urgent turns, partner context and saved pair replies keep metadata only',async()=>{
  const {services,container,sessionStore}=fixture();
  const keys=await receiptKey(container.asContainer());
  const inbox=services.feedback=new FeedbackInbox(new BlobInbox(container.asContainer()),keys,{send:async()=>{}});
  services.memory=new MemberMemory(container.asContainer());
  const agent=new OneHookAgent({complete:async()=>plain},async()=>'Private guide');
  for(const [message,connected] of [['Show my memory',false],['I am afraid of my partner',false],['What do we have in common?',true]] as const){
    const id=randomUUID();
    const result=await withExecution('FREE',()=>runTurn(config,services,agent,{subject:'tester',memberToken:'untrusted',
      requestId:id,plan:'FREE',retryable:true,input:parseContextualChatInput({message,...(connected&&{matchId:'pair',includeProfile:true}),sessionOptions:{persist:true}},4000)}));
    assert.ok(result.feedbackToken);
    const data=keys.open('tester',result.feedbackToken);
    assert.equal(data.execution.restricted,true);
    for(const key of ['prompt','answer','prior'])assert.equal(data[key],undefined);
    assert.doesNotMatch(JSON.stringify(data),/Private guide|poetry|untrusted|photography|running/i);
    if(result.session){
      const turns=(await sessionStore.get('tester',id))!.messages;
      assert.equal(restoredFeedback(inbox,'tester',connected,turns,1,id).feedbackToken,result.feedbackToken);
    }
  }
});
