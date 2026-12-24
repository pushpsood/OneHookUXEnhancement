// Run once on two fresh, disposable gamma QA profiles. No AWS admin API or production endpoint.
import { isGammaMatchmakingMember } from './gamma-pair.mjs';
import { randomUUID } from 'node:crypto';
import { readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';

const chatPath = '/api/member/product-connection-chat';
const location = { lat: -54.901, lon: -127.355 };
const check = (ok, label) => { if (!ok) throw new Error(label); };
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const both = fn => Promise.all([0, 1].map(fn));

async function poll(read, ready, label) {
  for (let attempt = 0; attempt < 16; attempt++) {
    const value = await read();
    if (ready(value)) return value;
    await wait(Math.min(300 * (attempt + 1), 2000));
  }
  throw new Error(label + ' did not converge');
}

async function fixture() {
  const path = process.env.ONEHOOK_GAMMA_PAIR_FILE;
  const file = path && await stat(path);
  check(file && file.isFile() && file.uid === process.getuid() && (file.mode & 0o077) === 0, 'Expected a private gamma QA pair file');
  const tokens = JSON.parse(await readFile(path, 'utf8'));
  check(Array.isArray(tokens) && tokens.length === 2, 'Expected exactly two tokens');
  return tokens.map(token => {
    // These local checks prevent accidental use of a normal account. Both services verify the JWT.
    const c = JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
    check(isGammaMatchmakingMember(c) && uuid.test(c.sub) && c.exp * 1000 > Date.now() + 300000,
      'Fresh Gamma Identity registrations in the Mr OneHook series required');
    return { token, id: c.sub };
  });
}

// Optional bridge for the live app suites. Use an empty private directory.
async function checkClients(users, match) {
  const dir = process.env.ONEHOOK_GAMMA_CLIENT_DIR;
  if (!dir) return;
  const info = await stat(dir);
  check(info.isDirectory() && (info.mode & 0o077) === 0 && info.uid === process.getuid(), 'Private client directory required');
  const files = [];
  try {
    for (const [i, {token}] of users.entries()) {
      const path = dir + '/member' + i + '.json';
      await writeFile(path, JSON.stringify({ token, match }), { flag: 'wx', mode: 0o600 });
      files.push(path);
    }
    console.log('QA connection ready. Run the client suites and create the finished marker.');
    for (let attempt = 0; attempt < 1200; attempt++) {
      if (await stat(dir + '/finished').catch(() => undefined)) return;
      await wait(1000);
    }
    throw new Error('Client checks timed out');
  } finally {
    await Promise.all(files.map(path => unlink(path)));
  }
}

async function run() {
  const users = await fixture();
  check(users[0].id !== users[1].id, 'Expected two distinct members');
  async function request(i, path, body, method = body ? 'POST' : 'GET', expected = 200, key, viewPass) {
    const assistant = path.startsWith(chatPath);
    const { token, id } = users[i];
    const start = performance.now();
    const response = await fetch((assistant ? 'https://chatbot.gamma.onehook.club' : 'https://api.gamma.onehook.club') + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
        ...(!assistant && { 'X-User-Id': id }), ...(!assistant && viewPass && { 'X-View-Pass': viewPass }), ...(key && { 'Idempotency-Key': key }) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const label = method + ' ' + path.split('?')[0].replace(/[0-9a-f-]{32,}/ig, '<id>');
    if (expected === 'activation' && response.status === 403) {
      const pending = await response.json();
      if (pending.code === 'MATCHING_OFF') return null;
    }
    if (expected === 'ready' && response.status === 400) {
      const pending = await response.json();
      if (pending.error === 'Matching membership has changed' || pending.error === 'Introductions are unavailable right now') return null;
    }
    check(response.status === (typeof expected === 'string' ? 200 : expected), label + ' returned HTTP ' + response.status);
    console.log(label, response.status, Math.round(performance.now() - start) + 'ms');
    return response.status === 204 ? {} : response.json();
  }
  const state = i => request(i, '/state/' + users[i].id);
  const states = () => both(state);
  const available = s => s.state === 'AVAILABLE' && s.matchIds.length === 0;
  const chat = (i, message, extra = {}, expected = 200, key = randomUUID()) =>
    request(i, chatPath, { message, ...extra }, 'POST', expected, key);
  const suggestion = async () => (await request(0, '/matching/suggestions')).oneHook;
  const enabled = new Set();
  const recordedSessions = new Set();
  const pairId = ([a, b]) => a.matchIds.length === 1 && b.matchIds.length === 1 &&
    a.matchIds[0] === b.matchIds[0] && uuid.test(a.matchIds[0]) ? a.matchIds[0] : undefined;
  let attemptedPair = false;
  async function release() {
    const pair = await poll(states, s => !!pairId(s), 'Mutual hook');
    const matchId = pairId(pair);
    await request(0, '/state/unhook', { matchId, reason: 'mutual_decision' });
    attemptedPair = false;
    await poll(states, s => s.every(available), 'Hook release');
    const denied = await chat(1, 'What do we have in common?', { matchId }, 404);
    await chat(1, 'Plan a date in Kyoto, Japan now', { matchId }, 404);
    check(denied.error === 'MATCH_NOT_AVAILABLE', 'Former connection still readable');
  }

  const initial = await states();
  check(initial.every((s, i) => s.userId === users[i].id && available(s) && s.matching.status === 'OFF'
    && !s.activeConnections), 'Only fresh, chat-only QA profiles are supported');
  check(/Matching is off/i.test((await chat(0, 'Review my matches')).reply), 'Unexpected matching status');
  let originalFailure;
  try {
    for (const i of [0, 1]) {
      const ack = await request(i, '/state/matching/enable', {});
      enabled.add(i);
      check(ack.status === 'ON', 'Matching activation failed');
      // State publishes asynchronously. Wait for Matching to observe the new generation.
      await poll(() => request(i, '/matching/suggestions', null, 'GET', 'activation'), x => x !== null, 'Matching activation');
      const prefs = '/matching/' + users[i].id + '/preferences';
      await request(i, prefs, { minAge: 30, maxAge: 40, maxDistanceKm: 3,
        interestedInGenders: [i === 0 ? 'FEMALE' : 'MALE'] }, 'PUT');
      await request(i, '/matching/location', location);
      // The profile projection may follow the opt-in event several seconds later.
      await poll(() => request(i, prefs, { readyForIntroductions: true }, 'PUT', 'ready'),
        result => Boolean(result?.readyUntil), 'Profile readiness');
    }
    const preferencePath = '/matching/' + users[0].id + '/preferences';
    // Multi-select preferences are sets. Instances may serialize them in different orders.
    const settings = async () => JSON.stringify(await request(0, preferencePath),
      (_, value) => Array.isArray(value) && value.every(v => typeof v === 'string') ? [...value].sort() : value);
    const beforeSearch = await settings();
    check(!await suggestion(), 'Fresh accounts cannot have existing suggestions');
    const key = randomUUID();
    const ask = () => chat(0, 'Find me someone who enjoys hiking', { sessionOptions: { persist: true } }, 200, key);
    const answer = await ask();
    const sessionId = answer.session?.sessionId;
    check(uuid.test(sessionId), 'Missing persistent session');
    recordedSessions.add(sessionId);
    const step = answer.nextStep;
    check(step?.kind === 'matches' && !step.code && !answer.matchSuggestion && step.viewPass,
      'Missing chat recommendations');
    check(step.profiles?.length === 1 && step.profiles[0].userId === users[1].id,
      'Expected only the other fixture member');
    const card = step.profiles[0];
    check(card.reason && uuid.test(card.receipt), 'Missing match evidence or receipt');
    const opened = await request(0, '/profile/' + users[1].id + '/matching', undefined, 'GET', 200,
      undefined, step.viewPass);
    check(opened.userId === card.userId && opened.displayName === card.displayName, 'Wrong preview');
    const replay = await ask();
    check(replay.requestId === answer.requestId && !replay.nextStep?.profiles && !replay.nextStep?.viewPass,
      'Replay exposed an expired preview or created another turn');
    const response = await chat(0, 'Not my type', { sessionOptions: { persist: true, sessionId },
      recommendationEvents: [card.receipt + '.open', card.receipt + '.skip'] });
    check(!response.nextStep?.profiles && !response.nextStep?.viewPass, 'Rejection pushed more matches');
    const saved = await chat(0, 'Show my memory');
    check(/match learning/i.test(saved.reply), 'No preference memory after feedback');
    await chat(0, 'Forget my memory');
    check(await settings() === beforeSearch && !await suggestion(), 'Chat changed Matching settings');
    const review = await chat(0, 'Review my matches');
    check(/3 km/.test(review.reply), 'Review failed to verify radius');

    // Separate setup for the connection tests. Only ordinary deck passes are used to like the fixture peer.
    const pages = await poll(() => both(i => request(i, '/matching/discover?' + new URLSearchParams(location))),
      pages => pages.every((page, i) => {
        check(page.candidates.every(c => c.userId === users[1 - i].id && !c.suggestionId),
          'Unexpected member or chat attribution in QA discovery');
        return page.candidates.length === 1 && page.viewPass;
      }), 'Pair setup');
    await both(async i => {
      const other = users[1 - i].id;
      const card = await request(i, '/profile/' + other + '/matching', undefined, 'GET', 200, undefined, pages[i].viewPass);
      check(card.userId === other && card.interests?.some(s => s.toLowerCase() === 'hiking'), 'Missing visible profile evidence');
    });
    const like = i => request(i, '/matching/swipe', {
      targetId: users[1 - i].id, direction: 'RIGHT', viewPass: pages[i].viewPass, likeKind: 'LIKE',
      comment: 'We both enjoy hiking and music. Which trail would you try first?', likeTargetType: 'BIO',
    });
    check((await like(0)).status === 'SWIPE_RECORDED', 'First like was not recorded');
    const likes = await request(1, '/matching/likes');
    check(likes.likes.length === 1 && likes.likes[0].fromUserId === users[0].id, 'Expected a received like');
    attemptedPair = true;
    const reciprocal = await like(1);
    check(reciprocal.status === 'MUTUAL_MATCH', 'Expected a reciprocal match');
    const paired = await poll(states, s => !!pairId(s), 'Active connection');
    // The swipe returns a provisional choice. Only State can authorize a conversation.
    const matchId = pairId(paired);
    check(paired.every(s => s.state === 'HOOKED'), 'Expected two active memberships');
    for (const i of [0, 1]) {
      const result = await chat(i, 'What do we have in common?', { matchId });
      check(result.reply.includes('hiking') && result.reply.includes('music'), 'Missing shared interests');
    }
    const status = await chat(0, 'Review my matches');
    check(status.reply.includes('Matching is on.') && (paired[0].effectiveCapacity !== 1 ||
      status.reply.includes('slot is occupied')), 'Review missed connection capacity');
    const date = await chat(1, 'Plan a date in Kyoto, Japan now', { matchId });
    check(date.contextUsed.match && /both mentioned (the outdoors|music)/i.test(date.reply)
      && date.reply.includes('Kyoto'), 'Plan missed shared context');
    await checkClients(users, matchId);
    await release();
  } catch (error) {
    originalFailure = error;
    throw error;
  } finally {
    // Do not abandon cleanup for the other account when one operation fails.
    const failures = [];
    async function clean(fn) { try { await fn(); } catch (e) { failures.push(e); } }
    if (attemptedPair) await clean(release);
    for (const id of recordedSessions) await clean(() => request(0, chatPath + '/sessions/' + id, null, 'DELETE', 204));
    for (const i of enabled) {
      await clean(() => chat(i, 'Forget my memory'));
      await clean(() => request(i, '/matching/location', location, 'DELETE'));
      await clean(() => request(i, '/state/matching/disable', { confirm: 'ERASE_MATCHING' }, 'POST', 202));
    }
    if (failures.length) {
      console.error('Cleanup incomplete, verify the two disposable accounts.');
      if (!originalFailure) throw failures[0];
    }
  }
  console.log('Gamma matchmaking passed, both matching erasures requested.');
}
run().catch(error => {
  console.error(error instanceof SyntaxError ? 'Invalid fixture or response' : error.message);
  process.exitCode = 1;
});
