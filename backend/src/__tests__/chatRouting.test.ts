import test from 'node:test';
import assert from 'node:assert/strict';
import { OneHookAgent } from '../agent/orchestrator';
import { AzureChatModel, ModelRouter, generation } from '../agent/model';
import { memberOutput } from '../agent/memberOutput';
import { parseContextualChatInput } from '../contextTypes';
import { FeedbackAgent, type Assessment, type Evidence } from '../feedback/reviewer';
import { DiagnosisAgent } from '../feedback/diagnosis';
import { Receipts } from '../feedback/receipt';
import { randomBytes } from 'node:crypto';
import { reviewHistory } from '../feedback/turn';

test('the same server-selected model handles an entire task including retries and matching classification', async () => {
  const used: string[] = [];
  const client = { chat: { completions: { create: async (request: any) => {
    used.push(request.model);
    assert.equal(request.max_tokens, undefined);
    assert.ok(request.max_completion_tokens > 0);
    assert.equal(request.reasoning_effort, request.model === 'gpt-6-luna' ? 'none' : 'low');
    const content = JSON.stringify(request.response_format.type === 'json_object' ? { accepted: true }
      : { turn: { reply: 'Your draft', mood: 'Happy' } });
    return { choices: [{ message: { content }, finish_reason: 'stop' }] };
  } } } };
  const wire = (name: string) => new AzureChatModel(client as never, name, memberOutput);
  const router = new ModelRouter(wire('gpt-6.2-sol'), wire('gpt-6-luna'), undefined, true);
  const agent = new OneHookAgent(router, async () => '');
  const ask = (message: string, pair = false) => agent.run({
    input: parseContextualChatInput({ message, ...(pair && { matchId: 'pair' }) }, 4000),
    match: pair ? { matchId: 'pair', status: 'active', profileAllowed: true, messageHistoryAllowed: false,
      policyVersion: '1', requestingUser: {}, matchedUser: {} } : undefined,
    attachments: [], history: [], excerpts: [], contextLimit: 4,
  });
  for (const [question, pair] of [['Give me an icebreaker', true], ['Write my Headlight about coffee', false],
    ['Write a quick reply about dinner', true], ['Hello!', false]] as const) {
    used.length = 0;
    assert.equal((await ask(question, pair)).answer.reply, 'Your draft');
    assert.deepEqual(used, ['gpt-6-luna']);
  }
  for (const question of ['Help after an argument', 'What are reasonable dating preferences?', 'How can I trust my partner?']) {
    used.length = 0;
    await ask(question);
    assert.deepEqual(used, ['gpt-6.2-sol']);
  }
  used.length = 0;
  assert.ok(await agent.classifyInterests(['gardening']));
  assert.deepEqual(used, ['gpt-6.2-sol']);
  assert.deepEqual(generation('gpt-4o', 900), { max_tokens: 900 });
});

test('negative feedback routes to the correct investigator and projections cannot smuggle evidence into work items', async () => {
  const evidence: Evidence = { helpful: false, connected: false, scenario: 'opener', prompt: 'An opener', answer: 'private detail' };
  const classifier = new FeedbackAgent({ complete: async () =>
    JSON.stringify({ finding: 'inaccurate', components: ['mr'], symptom: 'hallucinated_match' }) });
  const a = await classifier.assess(evidence);
  const used: string[] = [];
  const wire = (model: string, leak = false) => ({ complete: async (_s: string, request: string) => {
    const body = JSON.parse(request);
    assert.equal(body.exchange.answer, evidence.answer);
    assert.ok(body.sources[Object.keys(body.sources)[0]!] && body.expected);
    used.push(model);
    return JSON.stringify({ cause: 'validation', module: Object.keys(body.sources)[0], checks: ['grounding'],
      ...(leak && { transcript: 'private detail' }) });
  } });
  const planner = new DiagnosisAgent(wire('sol'), wire('astra'), async () => 'synthetic source');
  const inspect = (assessment: Assessment) => planner.inspect(evidence, assessment, 'Do not invent details');
  assert.equal((await inspect(a))?.depth, 'standard');
  for (const symptom of ['race_condition', 'matching_edge', 'memory_corruption'] as const) {
    const plan = await inspect({ ...a, symptom });
    assert.equal(plan?.depth, 'deep');
    assert.ok(!JSON.stringify(plan).includes('private detail'));
  }
  assert.equal(await inspect({ ...a, components: ['ios'], symptom: 'ui_timeout' }), undefined);
  assert.equal(await inspect({ ...a, finding: 'unsafe' }), undefined);
  assert.deepEqual(used, ['sol','astra','astra','astra']);
  await assert.rejects(new DiagnosisAgent(wire('sol', true), wire('astra'), async () => 'source')
    .inspect(evidence, a, 'expected'), /Invalid diagnosis/);
});

test('rating history is bounded, contiguous, redacted and excludes private and connection exchanges', () => {
  const receipts = new Receipts(randomBytes(32));
  const prior = reviewHistory(['first', 'second', 'third'].flatMap(exchangeId => [
    { role: 'user', exchangeId, content: exchangeId + ' user@example.test' },
    { role: 'assistant', exchangeId, content: 'sample' },
  ]) as never);
  assert.equal(prior.length, 2);
  const turn = { requestId: 'test', question: 'follow up', reply: 'response', prior, connected: false, privateContext: false };
  const read = (patch: Partial<typeof turn>) => receipts.open('member', receipts.issue('member', { ...turn, ...patch }, 0));
  assert.match(read({}).prior[0].question, /^second \[removed\]/);
  assert.equal(read({ connected: true }).prior, undefined);
  assert.equal(read({ privateContext: true }).prompt, undefined);
  assert.equal(read({ privateContext: true }).prior, undefined);
});
