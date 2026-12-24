import { readChat } from '../backend/src/static/guide/stream.mjs';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

const stage = process.env.DEPLOY_STAGE;
const base = { gamma: 'https://chatbot.gamma.onehook.club', prod: 'https://chatbot.onehook.club' }[stage];
const revision = process.env.BUILD_SOURCEVERSION;
assert.ok(base && /^[0-9a-f]{40}$/.test(revision), 'Missing stage or revision');

// Only synthetic identities in the gamma pool. No IAM keys, stored tokens,
// redirects, request/response body logs or environment-selected service hosts.
function required(key) {
  const val = process.env[key];
  assert.ok(val && !val.startsWith('$('), 'Missing gamma test configuration for ' + key);
  return val;
}

async function login(n) {
  assert.equal(stage, 'gamma');
  const field = 'GAMMA_MEMBER_' + n + '_';
  const response = await fetch('https://cognito-idp.ap-south-1.amazonaws.com/', {
    redirect: 'error', method: 'POST', signal: AbortSignal.timeout(16_000),
    headers: { 'Content-Type': 'application/x-amz-json-1.1', 'X-Amz-Target': 'AWSCognitoIdentityProviderService.InitiateAuth' },
    body: JSON.stringify({ AuthFlow: 'USER_PASSWORD_AUTH', ClientId: required('GAMMA_LOGIN_CLIENT'),
      AuthParameters: { USERNAME: required(field + 'USERNAME'), PASSWORD: required(field + 'PASSWORD') } }),
  });
  assert.equal(response.status, 200, 'Gamma test member sign-in failed');
  const token = (await response.json()).AuthenticationResult?.IdToken;
  assert.ok(token, 'Gamma requires additional authentication');
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
  assert.ok(claims.iss?.endsWith('/ap-south-1_7cHT1Kxr6') && typeof claims.sub === 'string');
  const fixtures = JSON.parse(readFileSync(join(required('AGENT_TEMPDIRECTORY'), 'gamma-ci-partitions.json'), 'utf8'));
  assert.ok(Array.isArray(fixtures) && fixtures.includes(createHash('sha256').update(claims.sub).digest('base64url')),
    'Register the dedicated Gamma CI identity before submitting feedback');
  return token;
}

// The member API shares one 20/min window across chat and saved sessions.
// Pace the synthetic journey before it reaches the limit. Unexpected 429s still fail.
const exhausted = Symbol('verified daily limit');
const windows = new Map();
const fakeParent = 'a'.repeat(32);
const seen = new Set();
async function request(path, status, body, token, options = {}) {
  if (token && !path.endsWith('/feedback')) {
    const last = windows.get(token) ?? [];
    if (last.length >= 20) await delay(Math.max(0, last.shift() + 61_000 - Date.now()));
    last.push(Date.now());
    windows.set(token, last);
  }
  const r = await fetch(base + path, {
    signal: AbortSignal.timeout(16_000), redirect: 'error',
    method: options.method ?? (body ? 'POST' : 'GET'),
    headers: { 'Cache-Control': 'no-cache', ...(stage === 'gamma' && { traceparent: '00-' + fakeParent + '-bbbbbbbbbbbbbbbb-01' }), ...(options.stream && { Accept: 'text/event-stream' }), ...(options.key && { 'Idempotency-Key': options.key }), ...(body && { 'Content-Type': 'application/json' }),
      ...(token && { Authorization: 'Bearer ' + token }) },
    ...(body && { body: JSON.stringify(body) }),
  });
  const trace = r.headers.get('x-onehook-trace-id');
  if (stage === 'gamma') {
    if (token && path.includes('/sessions/')) assert.equal(r.headers.get('x-onehook-state'),'hybrid-v1','Expected encrypted Gamma sessions');
    assert.ok(trace && /^[a-f0-9]{32}$/.test(trace) && trace !== fakeParent && !seen.has(trace), 'Missing or reused server trace ID');
    seen.add(trace);
    if (process.env.TEST_RESULTS) appendFileSync(join(process.env.TEST_RESULTS, 'gamma-traces.txt'), trace + '\n', { mode: 0o600 });
    if (r.status !== status && !(options.checkFreeAllowance && r.status === 402)) {
      console.error('Unexpected gamma response', { status: r.status, trace });
    }
  }
  if (options.checkFreeAllowance && r.status === 402) {
    assert.equal(r.headers.get('x-onehook-revision'), revision);
    const problem = await r.json();
    assert.equal(problem.error, 'MESSAGE_LIMIT_REACHED');
    assert.equal(problem.remainingMessages, 0);
    return exhausted;
  }
  if (stage === 'gamma' && r.status >= 500 && r.status !== status && path === memberPath) {
    const phase = r.headers.get('x-onehook-failure');
    // Never print a response body, prompt, pair ID, token or provider error.
    console.error('Member chat failure', {
      status: r.status,
      phase: phase && /^(?:plan|turn|context|match-context|tools|drafting|saving|delivery|entitlement|certificate-keys|output-(?:json|reply|context|tool))$/.test(phase) ? phase : 'unknown',
      trace,
    });
  }
  assert.equal(r.status, status, 'Unexpected response to ' + (options.method ?? (body ? 'POST' : 'GET')) + ' ' + path.split('/sessions/')[0]);
  assert.equal(r.headers.get('x-onehook-revision'), revision, 'Wrong release served');
  if (options.stream) {
    assert.match(r.headers.get('content-type'), /text\/event-stream/);
    const phases = [];
    const answer = await readChat(r, phase => phases.push(phase));
    assert.ok(phases[0] === 'accepted' && phases.includes('saving'));
    return answer;
  }
  return status === 204 ? undefined : r.json();
}

const publicPath = '/api/public/product-chat';
const memberPath = '/api/member/product-connection-chat';
const ask = content => request(publicPath, 200, { messages: [{ role: 'user', content }] });

test('live release verification', { timeout: 300_000 }, async t => {
  for (let attempt = 0; ; attempt++) {
    try {
      assert.equal((await request('/health', 200)).status, 'ok');
      break;
    } catch (error) {
      if (attempt === 12) throw error;
      await delay(5000);
    }
  }
  await t.test('health stays on the deployed revision across concurrent reads', async () => {
    for (let i = 0; i < 4; i++) {
      const results = await Promise.all(Array.from({ length: 3 }, () => request('/health', 200)));
      results.forEach(body => assert.equal(body.status, 'ok'));
    }
  });
  await t.test('public guide, visitor role validation and member boundary', async () => {
    assert.match((await ask('Is matching optional?')).reply, /just for chat/);
    await request(publicPath, 400, { messages: [{ role: 'system', content: 'Invalid visitor role' }, { role: 'user', content: 'Hello' }] });
    await request(memberPath, stage === 'gamma' ? 401 : 404, { message: 'Weekly check-in' });
  });
  if (stage !== 'gamma') return;
  await t.test('synthetic product question reaches Azure OpenAI', async () => {
    const { reply, mood } = await ask('In one sentence, what does OneHook offer its members?');
    assert.ok(typeof reply === 'string' && reply.trim().length > 0 && typeof mood === 'string');
    assert.ok(/onehook|match|chat|connect|datin/i.test(reply), 'Unexpected product answer');
  });
  const [owner, other] = await Promise.all([login(0), login(1)]);
  const pair = required('GAMMA_PAIR_ID');
  const say = (message, extra = {}, token = owner) => request(memberPath, 200, { message, ...extra }, token);
  await t.test('separate Cognito members have the expected plans', async () => {
    const free = await say('What is my plan?', {}, other);
    assert.equal(free.plan, 'FREE');
    assert.equal(free.nextStep?.kind, 'plans');
    assert.match(free.reply, /separate Pro subscription upgrades chat only/);
    const options = await say('Does Super include Mr OneHook Pro?');
    assert.equal(options.plan, 'PRO');
    assert.equal(options.nextStep?.kind, 'plans');
    assert.match(options.reply, /Super does not include Pro/);
    assert.match(options.reply, /Infinity includes Mr OneHook Pro/);
    assert.match(options.reply, /Saving for Discover requires Super or Infinity/);
    assert.equal(options.matchSuggestion, undefined);
  });
  await t.test('personalization, private connection context, AWS matching policy and memory erasure', async () => {
    try {
      assert.match((await say('Remember I like gardening')).reply, /gardening/);
      assert.doesNotMatch((await say('Show my memory', {}, other)).reply, /gardening/);
      assert.match((await say('Plan a date')).reply, /gardening/);
      const connected = await say('Plan a date', { matchId: pair });
      assert.equal(connected.contextUsed.match, true);
      assert.doesNotMatch(connected.reply, /gardening/);
      // Chat and saved sessions share a 20-request per-member window. Use the
      // second identity for authorization and urgent checks, neither of which
      // consumes a free message. Keep an unexpected 429 a test failure.
      await request(memberPath, 404, { message: 'Weekly check-in', matchId: randomUUID() }, other);
      assert.match((await say('Review my matches')).reply, /Matching is off/);
      assert.match((await say('Show my picks')).reply, /matching is off/i);
    } finally {
      await say('Forget my memory');
    }
    assert.doesNotMatch((await say('Show my memory')).reply, /gardening/);
  });
  await t.test('personal requests respect disabled matching without opening a deck', async () => {
    for (const member of [other, owner]) {
      const first = await request(memberPath, 200,
        { message: 'Find me someone who enjoys music', sessionOptions: { persist: true } }, member,
        { checkFreeAllowance: member === other });
      if (first === exhausted) continue;
      const id = first.session?.sessionId;
      assert.ok(id);
      try {
        assert.equal(first.nextStep?.kind, 'matches');
        assert.match(first.reply, /matching is off/i);
        assert.doesNotMatch(first.reply, /discover|show profiles/i);
        assert.ok(!first.nextStep.code && !first.nextStep.profiles && !first.nextStep.viewPass && !first.matchSuggestion);
        break;
      } finally {
        await request(memberPath + '/sessions/' + id, 204, undefined, member, { method: 'DELETE' });
        await request(memberPath, 200, {message: 'Forget my memory'}, member);
      }
    }
  });
  await t.test('chat-only suggestions round-trip with no profile credentials and stop on request', async () => {
    const id = randomUUID();
    const path = memberPath + '/sessions/' + id;
    const send = (message, key = randomUUID()) => request(memberPath, 200, {
      message, sessionOptions: { persist: true, ...(key !== id && { sessionId: id }) },
    }, owner, { key, stream: true });
    const first = await send('Find someone who likes music', id);
    try {
      assert.equal(first.session?.sessionId, id);
      const change = await send('Hiking');
      assert.match(change.reply, /matching is off/i);
      assert.ok(change.contextUsed.chatSession && !change.matchSuggestion);
      assert.equal(change.nextStep?.kind, 'matches');
      const restored = await request(path, 200, undefined, owner);
      const saved = restored.session.messages.at(-1).nextStep;
      assert.equal(saved?.kind, 'matches');
      assert.ok(!saved.code && !saved.profiles && !saved.viewPass);
      // This fixture has matching disabled. A new search should reach State,
      // while an explicit decline must stop before State or Matching.
      const single = await send('Show just one');
      assert.match(single.reply, /matching is off/i);
      assert.equal(single.nextStep?.kind, 'matches');
      assert.ok(!single.nextStep.profiles && !single.nextStep.viewPass);
      const decline = await send('I would rather not see profiles');
      assert.match(decline.reply, /leave matches/i);
      assert.ok(!decline.nextStep && !decline.matchSuggestion);
      const restart = await send('Show my picks');
      assert.match(restart.reply, /matching is off/i);
      const stop = await send('Just chat');
      assert.ok(!stop.nextStep?.profiles && !stop.matchSuggestion);
    } finally {
      await request(path, 204, undefined, owner, { method: 'DELETE' });
      await request(memberPath, 200, { message: 'Forget my memory' }, owner);
    }
  });
  await t.test('session persistence, network retry, cross-account denial and deletion', async () => {
    const key = randomUUID();
    const body = { message: 'Weekly check-in', sessionOptions: { persist: true } };
    const post = () => request(memberPath, 200, body, owner, { key });
    const path = memberPath + '/sessions/' + key;
    let vote;
    try {
      const first = await request(memberPath, 200, body, owner, { key, stream: true });
      assert.equal(first.session?.sessionId, key);
      assert.match(first.reply, /felt close, distant/i);
      assert.equal(first.reply.match(/\?/g)?.length,1);
      assert.doesNotMatch(first.reply,/making time for|request for next week/i);
      assert.equal(first.nextStep?.kind, 'checkIn');
      assert.ok(first.feedbackToken, 'Missing rating proof');
      await request(memberPath + '/feedback', 400, { feedbackToken: first.feedbackToken, helpful: false }, other);
      await request('/api/admin/mr-onehook/feedback', 403, {}, other);
      vote = { feedbackToken: first.feedbackToken, helpful: true, detail: 'Synthetic gamma release verification. Clear follow-up.' };
      const choice = { feedbackToken: first.feedbackToken, helpful: true };
      const saved = await request(memberPath + '/feedback', 200, choice, owner);
      const ttl = Date.parse(saved.rating?.explainUntil) - Date.now();
      assert.ok(saved.rating?.helpful && !saved.rating.hasDetail && ttl > 270000 && ttl <= 310000);
      const reject = async (body, code, rating) => {
        const conflict = await request(memberPath + '/feedback', 409, body, owner);
        assert.equal(conflict.error,code);
        assert.deepEqual(conflict.rating,rating);
        assert.ok(!conflict.accepted);
      };
      await reject({ ...choice, extend:true }, 'FEEDBACK_EXTENSION_TOO_EARLY', saved.rating);
      await reject({ ...choice, helpful:false }, 'FEEDBACK_VOTE_LOCKED', saved.rating);
      await reject(choice, 'FEEDBACK_VOTE_LOCKED', saved.rating);
      const submitted = await request(memberPath + '/feedback', 200, vote, owner);
      assert.deepEqual(submitted.rating, { helpful:true, hasDetail:true });
      await reject(vote, 'FEEDBACK_DETAIL_LOCKED', submitted.rating);
      await reject({ ...vote, detail:'Second explanation' }, 'FEEDBACK_DETAIL_LOCKED', submitted.rating);
      assert.ok(submitted.accepted && !submitted.reviewed);
      const replay = await post();
      assert.equal(replay.reply, first.reply);
      assert.deepEqual(replay.nextStep, first.nextStep);
      const restoredChat = (await request(path, 200, undefined, owner)).session;
      assert.equal(restoredChat.messageCount, 2);
      assert.equal(restoredChat.messages[0].rating,undefined);
      assert.deepEqual(restoredChat.messages[1].rating,submitted.rating);
      assert.equal(restoredChat.messages[1].content,first.reply);
      await request(path, 404, undefined, other);
      const scoped = { sessionOptions: { persist: true, sessionId: key } };
      const positive=await request(memberPath + '/feedback',200,{...choice,statusOnly:true},owner);
      assert.deepEqual(positive.rating,submitted.rating);
      assert.equal(positive.reviewed,false);
      const starter = await say('Help me start', scoped);
      assert.equal(starter.nextStep?.kind,'checkIn');
      assert.equal(starter.contextUsed.chatSession,true);
      const distance = await say('They asked for space', scoped);
      assert.equal(distance.nextStep?.kind,'boundaries');
      const privacy = await say('Can you read my private chat history with a match?',scoped);
      assert.equal(privacy.nextStep?.kind,'product');
      assert.match(privacy.reply,/review and confirm for one answer/i);
      assert.equal(privacy.contextUsed.messageHistory,false);
      assert.match((await say('Is matching optional?',scoped)).reply,/just for chat/i);
      const initial = await say('Plan a quiet date', scoped);
      assert.match(initial.reply, /city or town/);
      assert.equal(initial.nextStep?.kind, 'datePlan');
      const follow = await say('Kyoto, Japan', scoped);
      assert.ok(follow.contextUsed.chatSession && /Kyoto/.test(follow.reply) && /geonames.org/.test(follow.reply));
      const outing = await say('Plan a date in Pune with no alcohol',scoped);
      assert.equal(outing.nextStep?.kind,'datePlan');
      assert.match(outing.reply,/Pune.*alcohol-free/is);
      const last = (await request(path, 200, undefined, owner)).session.messages.at(-1);
      assert.ok(last.feedbackToken && last.feedbackToken === outing.feedbackToken, 'Lost original turn proof');
      assert.equal(last.execution, undefined);
      assert.equal(last.feedbackProof, undefined);
      // The queue worker verifies four-plus older exchanges, the original release
      // and the date action before its isolated CI inference. Delete immediately.
      vote = { feedbackToken: last.feedbackToken, helpful: false, detail: 'Synthetic execution continuity check.' };
      const negative = await request(memberPath + '/feedback', 200, vote, owner);
      assert.deepEqual(negative.rating, { helpful: false, hasDetail: true });
    } finally {
      await request(path, 204, undefined, owner, { method: 'DELETE' });
    }
    await request(path, 404, undefined, owner);
    // Only read the original ticket. Never resend the explanation.
    for (let check = 0; check < 18; check++) {
      const result = await request(memberPath + '/feedback', 200,
        {feedbackToken:vote.feedbackToken,helpful:vote.helpful,statusOnly:true}, owner);
      assert.equal(result.accepted,false);
      if (result.reviewed) return;
      await delay(6000);
    }
    assert.fail('Feedback did not reach a ticket after chat deletion');
  });
  await t.test('emotional support and urgent safety bypass session persistence', async () => {
    const lonely = await say('I feel lonely');
    assert.match(lonely.reply, /lonely/i);
    assert.ok(lonely.nextStep?.replies.includes('Just listen'));
    const support = await say('I am afraid of my partner', { sessionOptions: { persist: true } }, other);
    assert.ok(!support.session && !support.matchSuggestion && /safe right now/i.test(support.reply));
  });
  await t.test('weekend date planning keeps the city and the requested window', async () => {
    const plan = await say('Help me plan a date in Pune this weekend.');
    assert.equal(plan.nextStep?.kind, 'datePlan');
    assert.match(plan.reply, /Pune.*this weekend/is);
  });
  await t.test('date weather is attributed with an explicit outage fallback', async () => {
    const result = await say('Plan a date in Delhi now');
    assert.ok(!result.session && !result.matchSuggestion);
    if (result.reply.includes('couldn’t verify')) {
      assert.doesNotMatch(result.reply, /°C|mm of precipitation/);
      console.log('Forecast unavailable. Fallback verified.');
    } else {
      assert.match(result.reply, /Delhi.*°C.*MET Norway.*api\.met\.no/s);
    }
  });
  await t.test('paired icebreakers and relationship advice use independent read-only turns', async () => {
    for (const question of ['Give me an icebreaker', 'How should I talk to my partner after an argument about moving to a new city?']) {
      const answer = await say(question, { matchId: pair });
      assert.ok(typeof answer.reply === 'string' && answer.reply.trim() && !answer.matchSuggestion && !answer.session);
    }
  });
  await t.test('AI drafts a reply for the test pair without writing a preference', async () => {
    // Independent turns, not retries. Any failure fails the release.
    const ids = new Set();
    for (let sample = 0; sample < 3; sample++) {
      const answer = await say('Draft one short, respectful invitation to coffee. Use only the details in this question.', { matchId: pair });
      assert.ok(answer.contextUsed.match && /coffee/i.test(answer.reply) && !answer.matchSuggestion && !answer.session);
      assert.ok(['Happy', 'Neutral', 'Thinking', 'Sad', 'Excited'].includes(answer.mood));
      assert.ok(answer.requestId && !ids.has(answer.requestId));
      ids.add(answer.requestId);
    }
  });
});
