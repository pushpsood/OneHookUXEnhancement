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
    ['Draft one short, respectful invitation to coffee. Use only the details in this question.', true],
    ['Write a quick reply about dinner', true], ['Hello!', false]] as const) {
    used.length = 0;
    assert.equal((await ask(question, pair)).answer.reply, 'Your draft');
    assert.deepEqual(used, ['gpt-6-luna']);
  }
  for (const question of ['A quick invitation after an argument', 'Help after an argument', 'What are reasonable dating preferences?', 'How can I trust my partner?']) {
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
    return JSON.stringify({ cause: 'validation', module: Object.keys(body.sources)[0], checks: ['grounding'], timeline: [{ intent: 'start', result: 'invented_fact' }],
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

test('Sol escalates a newly identified race to Astra with ordered evidence and a matching source snapshot', async () => {
  const evidence: Evidence = { helpful: false, connected: false, scenario: 'opener', prompt: 'again', answer: 'stale',
    prior: [{question: 'private example', reply: 'first'}] };
  const a: Assessment = { finding:'lost_context', components:['mr'], symptom:'follow_up' };
  const timeline = [{intent:'start',result:'answered'}, {intent:'retry',result:'stale_state'}];
  const calls: string[] = [];
  const model = (name: string, steps: unknown = timeline) => ({complete: async (_: string, text: string) => {
    const { sources, exchange } = JSON.parse(text);
    assert.deepEqual(exchange, evidence);
    calls.push(name);
    if (name === 'astra') assert.ok(sources.turnJournal);
    return JSON.stringify({ cause:'concurrency', module:Object.keys(sources)[0], checks:['retry_safe'], timeline:steps });
  }});
  const inspect = (steps?: unknown) => new DiagnosisAgent(model('sol',steps),model('astra'),async () => 'source')
    .inspect(evidence,a,'preserve the latest edit');
  const report = await inspect();
  assert.deepEqual(calls,['sol','astra']);
  assert.deepEqual(report?.timeline,timeline);
  assert.equal(report?.depth,'deep');
  assert.doesNotMatch(JSON.stringify(report),/private example/);
  for (const steps of [[],timeline.slice(1),[timeline[0],{intent:'private example',result:'other'}],
    [timeline[0],{...timeline[1], leaked:'private example'}]]) {
    await assert.rejects(inspect(steps),/Invalid diagnosis/);
  }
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

test('review inference uses strict, closed schemas on the model wire', async () => {
  const stages: string[] = [];
  const client = { chat: { completions: { create: async (request: any) => {
    const response = request.response_format;
    assert.equal(response.type, 'json_schema');
    assert.equal(response.json_schema.strict, true);
    const {name,schema} = response.json_schema;
    assert.equal(schema.additionalProperties, false);
    stages.push(name);
    if (name === 'feedback_classification') {
      assert.ok(!schema.properties.finding.enum.includes('useful'));
      assert.ok(schema.properties.symptom.enum.includes('race_condition'));
    } else {
      assert.equal(schema.properties.timeline.items.additionalProperties, false);
      assert.ok(schema.properties.module.enum.includes('turnJournal'));
    }
    const content = JSON.stringify(request.model === 'gpt-6-luna'
      ? {finding:'action', components:['mr'], symptom:'race_condition'}
      : {cause:'concurrency', module:'turnJournal', checks:['deduplicate'],timeline:[{intent:'retry',result:'duplicate'}]});
    return { choices:[{ message:{content}, finish_reason:'stop' }] };
  } } } };
  const wire = (name: string) => new AzureChatModel(client as never, name);
  const event: Evidence = { helpful:false,connected:false,scenario:'general',prompt:'Try again' };
  const assessment = await new FeedbackAgent(wire('gpt-6-luna')).assess(event);
  const agent = new DiagnosisAgent(wire('gpt-6.2-sol'),wire('gpt-6.3-astra'),async () => 'source');
  assert.equal((await agent.inspect(event,assessment,'No duplicate writes'))?.depth,'deep');
  assert.deepEqual(stages,['feedback_classification','feedback_diagnosis']);
});

test('replay slots preserve ordered filters and reject original values or mismatched turns', async () => {
  const evidence: Evidence = { scenario: 'datePlan', prompt: 'Indoors', answer: 'Forgot the city',
    prior: [{ question: 'Private city under 1731', reply: 'A cafe' }], helpful: false, connected: false };
  const assessment: Assessment = { finding:'lost_context', components:['mr'], symptom:'follow_up' };
  const inspect = (slots: unknown) => {
    const model = {complete: async () => JSON.stringify({ cause:'prompt', module:'dates', checks:['honor_filters'],
      timeline:[{intent:'start',result:'answered'},{intent:'refine',result:'lost_context'}], slots })};
    return new DiagnosisAgent(model,model,async ()=>'source').inspect(evidence,assessment,'retain filters');
  };
  const safe = [['city','budget_limit'],['indoors']];
  const result = await inspect(safe);
  assert.deepEqual(result?.slots, safe);
  assert.doesNotMatch(JSON.stringify(result), /1731|Private city/);
  for (const invalid of [[],[['city'],['1731']], [['private'],[]], [['city','city'],[]]])
    await assert.rejects(inspect(invalid), /Invalid diagnosis/);
});

test('ambiguous quality gets one independent Astra review before erasure and retains only typed evidence', async()=>{
  const input:Evidence={scenario:'checkIn',helpful:false,connected:false,prompt:'Synthetic question',answer:'Synthetic answer',detail:'sensitive marker'};
  const a:Assessment={finding:'confusing',components:['mr'],symptom:'follow_up'};
  for(const gap of ['answered','unknown','other','unknown_constraint','unavailable']){
    const calls:string[]=[];
    const model=(stage:string)=>({complete:async (_:string,body:string)=>{
      calls.push(stage);
      const {sources,exchange,first}=JSON.parse(body);
      assert.ok(sources.conversation);
      assert.deepEqual(exchange,input);
      if(stage==='astra') {
        assert.ok(first);
        if(gap==='unavailable') throw new Error('Model unavailable');
      }
      return JSON.stringify({cause:gap==='unknown'&&stage==='sol'?'unknown':'prompt',module:'conversation',checks:['clarify'],
        timeline:[{intent:'start',result:stage==='astra'?'assumed_context':gap==='other'?'other':gap==='unknown_constraint'?'ignored_constraint':'answered'}],
        slots:[[gap==='unknown_constraint'?'unknown_constraint':'check_in']]});
    }});
    const diagnosis=await new DiagnosisAgent(model('sol'),model('astra'),async()=>'source').inspect(input,a,'Ask neutrally');
    assert.deepEqual(calls,['sol','astra']);
    assert.equal(diagnosis?.cause,gap==='unavailable'?'unknown':'prompt');
    if(gap!=='unavailable') assert.equal(diagnosis?.timeline[0]?.result,'assumed_context');
    assert.doesNotMatch(JSON.stringify(diagnosis),/sensitive|Synthetic|source/);
  }
});
