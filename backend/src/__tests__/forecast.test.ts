import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveCity } from '../knowledge/geography';
import { CityForecast, requestCity } from '../knowledge/forecast';
import { parseContextualChatInput } from '../contextTypes';
import { OneHookAgent } from '../agent/orchestrator';
import { guardDraft, unsafe } from '../agent/guardrails';
import { scanSdkCalls } from './contract/sourceScan';

const start = Date.parse('2026-12-15T11:22:00Z');
const sample = (at = start, rain = 0) => ({
  properties: { meta: { updated_at: new Date(at).toISOString(),
    units: { air_temperature: 'celsius', precipitation_amount: 'mm' } },
    timeseries: [{ time: '2026-12-15T11:00:00Z', data: { instant: { details: { air_temperature: 18.6 } },
      next_1_hours: { details: { precipitation_amount: rain } } } }] },
});
const make = (data: unknown) => Response.json(data, { headers: { expires: new Date(start + 120000).toUTCString() } });

test('live date plans share a public city read, include local time and source, and skip the model', async () => {
  let now = start;
  let requests = 0;
  const forecast = new CityForecast(async city => {
    requests++;
    assert.equal(city.name, 'New Delhi');
    return make(sample(start, 2));
  }, () => now);
  const agent = new OneHookAgent({ complete: async () => assert.fail() }, async () => assert.fail(), undefined, 12000, forecast);
  const input = parseContextualChatInput({ message: 'Plan a date in New Delhi now' }, 4000);
  const results = await Promise.all(Array.from({ length: 12 }, () => agent.run({ input, attachments: [], history: [], excerpts: [], contextLimit: 3, match: undefined })));
  for (const { answer, calls } of results) {
    assert.equal(calls, 0);
    assert.match(answer.reply, /Delhi.*16:30.*19°C.*2 mm/s);
    assert.match(answer.reply, /indoor/i);
    assert.match(answer.reply, /MET Norway/);
    assert.equal(guardDraft(answer).reply, answer.reply);
    assert.equal(unsafe(answer.reply), false);
    assert.doesNotMatch(answer.reply, /[?&](lat|lon)=/);
    assert.ok(unsafe('https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=28.6&lon=77.2'));
  }
  assert.equal(requests, 1);
  await forecast.answer('Weather in New Delhi');
  assert.equal(requests, 1);
  now += 180000;
  await forecast.answer('Weather in New Delhi');
  assert.equal(requests, 2);
});

test('private text, arbitrary places and multiple cities never become network arguments', async () => {
  let network = 0;
  const forecast = new CityForecast(async () => { network++; return make(sample()); }, () => start);
  for (const text of ['Delhi or Mumbai?', 'Plan a date in Delhi', 'What is a hook?',
    'Weather in Delhi and Mumbai', 'Weather in Delhi https://invalid.test', 'Weather in Springfield']) {
    await forecast.answer(text);
  }
  assert.equal(network, 0);
  const seen: string[] = [];
  const mumbai = resolveCity('Mumbai');
  assert.ok('city' in mumbai);
  const data = await requestCity(mumbai.city, async (url, init) => {
    assert.equal(init?.redirect, 'error');
    assert.ok(!new Headers(init?.headers).has('authorization'));
    seen.push(String(url));
    return make(sample());
  });
  assert.equal(data.status, 200);
  assert.match(seen[0]!, /^https:\/\/api\.met\.no\/weatherapi\/locationforecast\/2\.0\/compact\?lat=\d+\.\d{4}&lon=\d+\.\d{4}$/);
  assert.equal(scanSdkCalls([{ file: 'src/knowledge/forecast.ts', text: "fetch('https://other.example')" }]).problems.length, 1);
});

test('outages, stale forecasts and malformed data do not invent current facts', async () => {
  for (const raw of [sample(start - 12 * 3600000), sample(start, -1), {}, 'offline']) {
    const forecast = new CityForecast(async () => { if (raw === 'offline') throw Error(); return make(raw); }, () => start);
    const answer = await forecast.answer('Plan a date in Mumbai now');
    assert.match(answer!, /couldn’t verify/);
    assert.doesNotMatch(answer!, /°C|mm /);
  }
});
