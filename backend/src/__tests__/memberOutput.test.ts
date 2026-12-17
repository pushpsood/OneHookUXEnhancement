import { memberOutput } from '../agent/memberOutput';
import test from 'node:test';
import assert from 'node:assert/strict';
import { OneHookAgent } from '../agent/orchestrator';
import { parseContextualChatInput } from '../contextTypes';
import { AzureChatModel, ModelRouter, type ChatModel } from '../agent/model';
import { guardDraft, withheld, FilteredCompletion } from '../agent/guardrails';

const input = parseContextualChatInput({ message: 'Draft a short, respectful invitation to coffee.', matchId: 'pair' }, 4000);
const turn = { input, match: {
  matchId: 'pair', status: 'active' as const, profileAllowed: true, messageHistoryAllowed: true, policyVersion: '1',
  requestingUser: {}, matchedUser: {},
}, history: [], attachments: [], excerpts: [], contextLimit: 4 };
const reply = 'Would you like to get coffee sometime?';
const plain = JSON.stringify({ reply, mood: 'Happy' });
const run = (model: ChatModel) => new OneHookAgent(model, async () => '').run(turn);

test('nonessential mood variation retains a validated draft without another model call', async () => {
  for (const mood of ['Friendly', undefined, '', null, {}, 'HAPPY']) {
    const response = await run({ complete: async () => JSON.stringify({ reply, mood }) });
    assert.deepEqual(response.answer, { reply, mood: 'Neutral' });
    assert.equal(response.calls, 1);
    assert.equal(response.contextUsed.match, true);
  }
  const blocked = await run({ complete: async () => JSON.stringify({ reply: 'password=secret' }) });
  assert.equal(guardDraft(blocked.answer).reply, withheld);
});

test('one invalid answer can be regenerated under the same deadline without echoing it or invoking tools', async () => {
  for (const broken of ['{private text', '', 'null', '{"reply":""}', '{"reply":4}', '{}']) {
    const signals: AbortSignal[] = [];
    const response = await run({ complete: async (system, _, signal) => {
      signals.push(signal);
      if (signals.length === 1) return broken;
      assert.doesNotMatch(system, /private text/);
      assert.match(system, /[Nn]o tools/);
      return plain;
    } });
    assert.equal(response.calls, 2);
    assert.equal(signals[0], signals[1]);
    assert.equal(response.answer.reply, reply);
  }
});

test('the recovery budget is shared with provider failover and never retries denied or unsafe work', async () => {
  for (const [original, expected] of [
    [new FilteredCompletion(), 1], [Object.assign(new Error(), { status: 403 }), 1],
    [Object.assign(new Error(), { status: 429 }), 1], ['{"reads":["constructor"]}', 1],
    ['{"reply":"no","mood":"Sad","needsMoreContext":true,"contextRequest":{"searchTerms":["all"],"maxMessages":999}}', 1],
    ['invalid', 2], [Object.assign(new Error(), { status: 503 }), 2],
  ] as const) {
    let calls = 0;
    await assert.rejects(run(new ModelRouter({ complete: async () => {
      calls++;
      if (original instanceof Error) throw original;
      return original;
    } })));
    assert.equal(calls, expected);
  }
  let total = 0;
  await assert.rejects(run(new ModelRouter(
    { complete: async () => { total++; throw Object.assign(new Error(), { status: 502 }); } },
    undefined, { complete: async () => { total++; return 'broken'; } },
  )));
  assert.equal(total, 2);
});

test('a transient upstream 503 is retried once without rerunning the agent', async () => {
  let calls = 0;
  const result = await run(new ModelRouter({ complete: async () => {
    if (++calls === 1) throw Object.assign(new Error(), { status: 503 });
    return plain;
  } }));
  assert.equal(calls, 2);
  assert.equal(result.answer.reply, reply);
});

test('Azure constrains member turns to the permitted reads and excludes actions during recovery', async () => {
  const formats: string[] = [];
  const client = { chat: { completions: { create: async (request: { response_format: unknown }) => {
    formats.push(JSON.stringify(request.response_format));
    return { choices: [{ finish_reason: 'stop', message: {
      content: JSON.stringify({ turn: formats.length === 1 ? {} : { reply, mood: 'Happy' } }),
    } }] };
  } } } };
  const response = await run(new ModelRouter(new AzureChatModel(client as never, 'gpt-4o', memberOutput)));
  assert.equal(response.answer.reply, reply);
  assert.equal(formats.length, 2);
  assert.match(formats[0]!, /"type":"json_schema"/);
  assert.match(formats[0]!, /"strict":true/);
  assert.match(formats[0]!, /"reads"/);
  assert.doesNotMatch(formats[1]!, /reads|contextRequest|matchSuggestion/);
});

test('a model cannot request new actions while regenerating a malformed draft', async () => {
  for (const action of [{ read: 'repair' }, { matchSuggestion: {} }, { needsMoreContext: true, contextRequest: {} }]) {
    let count = 0;
    await assert.rejects(run({ complete: async () => ++count === 1 ? '{}' : JSON.stringify({ reply, mood: 'Happy', ...action }) }));
    assert.equal(count, 2);
  }
});

test('a malformed final draft does not run a read twice', async () => {
  let lookups = 0;
  const decisions = ['{"reads":["opener"]}', 'invalid', plain];
  const agent = new OneHookAgent({ complete: async () => decisions.shift()! }, async () => '', {
    opener: { description: 'Draft', read: () => { lookups++; return 'Ask first.'; } },
  });
  assert.equal((await agent.run(turn)).answer.reply, reply);
  assert.equal(lookups, 1);
});

test('structured turns preserve bounded history searches and reject bad dates', async () => {
  const request = { searchTerms: ['coffee'], maxMessages: 2, dateRange: { from: '2026-12-01T00:00:00Z', to: null } };
  const client = { chat: { completions: { create: async () => ({
    choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ turn: {
      reply: 'Could you share the earlier message?', mood: 'Thinking', needsMoreContext: true, contextRequest: request,
    } }) } }],
  }) } } };
  const model = new AzureChatModel(client as never, 'gpt-4o', memberOutput);
  const result = await run(model);
  assert.deepEqual(result.answer.contextRequest?.dateRange, { from: '2026-12-01T00:00:00.000Z' });
  request.dateRange.from = 'invalid';
  await assert.rejects(run(model), /context/);
});
