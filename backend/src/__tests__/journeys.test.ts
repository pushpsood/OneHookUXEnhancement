import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolveCity, localPlaces } from '../knowledge/geography';
import { CityForecast } from '../knowledge/forecast';
import { gammaDiscoveryReview } from '../agent/discoveryReview';
import { OneHookAgent } from '../agent/orchestrator';
import { parseContextualChatInput } from '../contextTypes';
import type { ChatSessionMessage } from '../plaintextChatSessionStore';

const member = { userId: randomUUID(), idToken: 'test-only' };
const history = (...messages: string[]): ChatSessionMessage[] => messages.map(content => ({ content, role: 'user', exchangeId: 'e', createdAt: new Date().toISOString() }));
const turn = (message: string, ...previous: string[]) => ({
  input: parseContextualChatInput({ message }, 4000), match: undefined,
  history: history(...previous), excerpts: [], attachments: [], contextLimit: 4,
});
const never = async () => assert.fail('Unexpected request');
const planner = new CityForecast(never);
const agent = new OneHookAgent({ complete: never }, never, undefined, 12000, planner);

test('city and venue index resolves localized names, aliases, region qualifiers and ambiguous towns', () => {
  for (const [query, code] of [['Kyoto, Japan', 'JP'], ['京都', 'JP'], ['Sao Paulo', 'BR'], ['Springfield, Illinois, USA', 'US'],
    ['Manchester, UK', 'GB'], ['Gurgaon', 'IN'], ['Ludhiana', 'IN'], ['Auckland', 'NZ'], ['Nairobi', 'KE'], ['Udaipur, Rajasthan', 'IN']] as const) {
    const result = resolveCity(query!);
    assert.ok('city' in result, query);
    assert.equal(result.city.country, code, query);
  }
  const duplicate = resolveCity('Springfield');
  assert.ok('options' in duplicate && duplicate.options.length >= 2);
  const paris = resolveCity('Paris, France');
  assert.ok('city' in paris && localPlaces(paris.city).some(p => p.kind === 'MUS' && p.km < 8));
});

test('clarification, constraints and consented interests carry only within the active chat', async () => {
  const opening = await agent.run({ ...turn('Plan a quiet date'), preferences: { interests: ['reading'], expires: 100 } });
  assert.match(opening.answer.reply, /reading.*city/);
  const details = await agent.run({ ...turn('Kyoto, Japan', 'Plan a quiet date'), preferences: { interests: ['reading'], expires: 100 } });
  assert.match(details.answer.reply, /Kyoto.*saved reading.*geonames.org/s);
  assert.ok(details.contextUsed.chatSession && details.calls === 0);
  const changed = await agent.run(turn('Something cheaper', 'Plan a date in Paris with art'));
  assert.match(changed.answer.reply, /Paris.*art.*cap/s);
  const initial = await agent.run(turn('Plan a date in Springfield'));
  assert.match(initial.answer.reply, /Which place/);
  const selected = await agent.run(turn('Springfield, Illinois', 'Plan a date in Springfield'));
  assert.match(selected.answer.reply, /Illinois/);
  const next = await agent.run(turn('Plan a date in Kyoto with no walking'));
  assert.match(next.answer.reply, /step-free access/);
  const pair = await agent.run({ ...turn('Plan a date in Paris'), input: parseContextualChatInput({ message: 'Plan a date in Paris', matchId: 'm' }, 4000),
    match: { matchId: 'm', status: 'active', profileAllowed: true, messageHistoryAllowed: false, policyVersion: 'v1',
      requestingUser: { interests: ['Art', 'Football'] }, matchedUser: { interests: ['Art', 'hiking'] } },
    preferences: { interests: ['music'], expires: 100 } });
  assert.match(pair.answer.reply, /both mentioned art/);
  assert.doesNotMatch(pair.answer.reply, /music|football|hiking/i);
  assert.equal(await planner.plan({ question: 'Tokyo', shared: undefined }, [{role:'assistant',content:'Plan a date',exchangeId:'e',createdAt:new Date().toISOString()}]), undefined);
});

test('follow-up support uses the session, honors boundaries and does not use product retrieval', async () => {
  const calls: string[] = [];
  const guide = new OneHookAgent({ complete: async system => {
    calls.push(system);
    return JSON.stringify({ mood: 'Neutral', reply: 'A draft for you.' });
  } }, never);
  await guide.run(turn('We made tea on Tuesday', 'Weekly check-in'));
  await guide.run(turn('Leave our phones aside', 'Weekly check-in', 'We made tea on Tuesday'));
  await guide.run(turn('I missed our plans', 'Help me apologize'));
  assert.match(calls[0]!, /moment.*more of/);
  assert.match(calls[1]!, /experiment.*request.*Tuesday|Tuesday.*experiment.*request/s);
  assert.match(calls[2]!, /apology/);
  const noContact = await guide.run(turn('Help me apologize', 'They asked for space'));
  assert.equal(calls.length, 3);
  assert.match(noContact.answer.reply, /private/);
});

test('member review verifies current state, never copies raw interests, private suggestions or identities', async () => {
  const urls: string[] = [];
  const review = gammaDiscoveryReview(async (url, options) => {
    assert.equal(options?.method, 'GET');
    assert.equal(options?.redirect, 'error');
    assert.equal(new Headers(options?.headers).get('authorization'), 'Bearer test-only');
    urls.push(String(url));
    assert.equal(new URL(String(url)).origin, 'https://api.gamma.onehook.club');
    return Response.json(String(url).includes('/state/') ? {
      userId: member.userId, state: 'AVAILABLE', activeConnections: 0, matchIds: [], subscriptionTier: 'INFINITY',
      effectiveCapacity: 1, discoveryPaused: false, matching: { status: 'ON', generation: 1 },
    } : String(url).endsWith('suggestions') ? { oneHook: { reasoning: 'confidential' } }
      : { userId: member.userId, maxDistanceKm: 14, religion: 'private' });
  });
  const answer = await review(member);
  assert.equal(urls.length, 3);
  assert.match(answer, /saved.*14 km/);
  assert.doesNotMatch(answer, /private|confidential|test-only/);
  const paused = gammaDiscoveryReview(async url => Response.json(String(url).includes('/state/') ? {
    userId: member.userId, activeConnections: 1, effectiveCapacity: 1, discoveryPaused: true, matching: { status: 'ON' },
  } : {}));
  assert.match(await paused(member), /paused.*slot is occupied/);
  await assert.rejects(gammaDiscoveryReview(async () => Response.json({ userId: randomUUID() }))(member), /Invalid member/);
});

test('distinct city misses respect the provider ceiling and do not block unrelated lookups', async () => {
  let requests = 0;
  const service = new CityForecast(async () => { requests++; throw Error(); }, () => 100000);
  const cities = ['London', 'Kyoto', 'Toronto', 'Paris', 'Pune', 'Nairobi'];
  await Promise.all(cities.map(city => service.answer('Weather in ' + city)));
  assert.equal(requests, 4);
  assert.match((await service.answer('Plan a date in Paris with art'))!, /Paris/);
});
