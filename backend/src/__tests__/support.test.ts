import test from 'node:test';
import assert from 'node:assert/strict';
import { urgentSupport } from '../agent/support';
import { OneHookAgent } from '../agent/orchestrator';
import { parseContextualChatInput } from '../contextTypes';
import { productGuide } from '../knowledge/product';
import { runTurn } from '../agent/runTurn';
import { loadContextualFeatureConfig } from '../contextConfig';

const request = (message: string) => ({
  input: parseContextualChatInput({ message }, 4000), match: undefined,
  history: [], attachments: [], excerpts: [], contextLimit: 4,
});

test('safety evaluation overrides coaching, tools, personal data, billing and persistence', async () => {
  for (const message of [
    'I am going to kill myself tonight', 'I want to end my life', 'I might hurt myself', 'I feel suicidal',
    'I don’t want to live anymore', 'mujhe marna hai', 'मैं आत्महत्या करना चाहती हूँ',
    'He hit me last night, how can we reconcile?', 'My partner is threatening to kill me',
    'I am afraid of my husband', 'I am in immediate danger', 'My partner monitors my phone',
    'My girlfriend says she wants to die', 'I might hurt my partner',
  ]) {
    const input = parseContextualChatInput({ message, sessionOptions: { persist: true } }, 4000);
    const result = await runTurn(loadContextualFeatureConfig({}), {
      dataClient: { getAiVisibleMatch: () => assert.fail() }, sessionStore: {} as never,
    }, { run: () => assert.fail() }, {
      input, plan: 'FREE', requestId: 'id', retryable: true, subject: 'subject', memberToken: 'unused',
    });
    assert.match(result.reply, /emergency|आपात|emergency services/i, message);
    assert.doesNotMatch(result.reply, /check-in|couples?|Discover|conversation starter/i);
    assert.ok(!result.session && !result.matchSuggestion && !result.contextUsed.match);
  }
  assert.match(urgentSupport('My partner is threatening suicide')!, /they|them/i);
  for (const message of ['I want to end my relationship', 'I could die of laughter', 'How do I report harassment?',
    'My date hit me up', 'Our relationship is dying', 'I feel rejected', 'I want to live alone']) {
    assert.equal(urgentSupport(message), undefined, message);
  }
});

test('member guidance covers difficult moments without an extra model call', async () => {
  const agent = new OneHookAgent({ complete: async () => assert.fail() }, async () => assert.fail());
  for (const [question, expected] of [
    ['I feel lonely', /lonely/i], ['I was ghosted', /silence/i],
    ['They asked for space', /space/i], ['Help me apologize', /sorry/i],
    ['Help me reflect', /feel/i], ['I feel overwhelmed', /feet/i], ['Plan our anniversary', /memory/i],
  ] as const) {
    const result = await agent.run(request(question));
    assert.match(result.answer.reply, expected);
    assert.equal(result.calls, 0);
    if (question.startsWith('I ')) assert.notEqual(result.answer.mood, 'Happy');
  }
});

test('bounded multi-tool synthesis rejects hidden tools, extra parameters, writes and repeated reads', async () => {
  const invoke = (decision: unknown, final: unknown = { reply: 'Try asking about the weekend', mood: 'Neutral' }) => {
    let calls = 0;
    return new OneHookAgent({ complete: async system => {
      calls++;
      if (calls === 1) {
        assert.doesNotMatch(system, /commonGround —/);
        return JSON.stringify(decision);
      }
      assert.match(system, /café/);
      assert.match(system, /favourite|happily do again/);
      return JSON.stringify(final);
    } }, async () => '').run(request('Suggest a plan and an opening question.'));
  };
  const plan = { reads: ['datePlan', 'opener'] };
  assert.equal((await invoke(plan)).calls, 2);
  for (const decision of [{ reads: [] }, { reads: ['commonGround'] }, { reads: ['opener','opener'] },
    { reads: ['opener','checkIn','repair','datePlan'] }, { reads: ['sendMessage'] }, { reads: ['opener'], args: {} },
    { read: 'opener', reads: [] }, { reads: ['constructor'] }]) {
    await assert.rejects(invoke(decision));
  }
  await assert.rejects(invoke(plan, plan));
  await assert.rejects(invoke(plan, { reply: 'Done', mood: 'Happy', matchSuggestion: { reasoning: 'why', prompt: 'books' } }));
});

test('guide gives up stale content during outages and excludes unrelated internal sections', async () => {
  let now = 0;
  const guide = productGuide(async () => {
    if (now !== 0) throw new Error('unavailable');
    return '# Intro\nOneHook\n## Calls\nAudio for hooks\n## Infrastructure\nInternal deployment code';
  }, () => now);
  assert.match(await guide('calls'), /Audio/);
  assert.doesNotMatch(await guide('calls'), /deployment/);
  now = 26 * 3600_000;
  assert.match(await guide('calls'), /unavailable/);
});
