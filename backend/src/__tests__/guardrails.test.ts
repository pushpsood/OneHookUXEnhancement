import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { checkCompletion, FilteredCompletion, guardDelivery, guardDraft, unsafe, unsafeAssistant, withheld } from '../agent/guardrails';
import { createApp } from '../app';
import { loadContextualFeatureConfig } from '../contextConfig';
import { urgentSupport } from '../agent/support';
import { ModelRouter } from '../agent/model';
import { AzureVisionReader } from '../attachments/attachmentAi';

test('filter decisions block even a nonempty partial provider response', () => {
  for (const choice of [{ finish_reason: 'content_filter' }, { finish_reason: 'length' },
    { content_filter_results: { protected_material_text: { detected: true } } },
    { content_filter_results: { self_harm: { filtered: true } } },
    { content_filter_results: { error: { code: 'unavailable' } } }, { message: { refusal: 'refusal' } }]) {
    assert.throws(() => checkCompletion({ choices: [choice] }), FilteredCompletion);
  }
  assert.throws(() => checkCompletion({ prompt_filter_results: [{ jailbreak: { filtered: true } }] }), FilteredCompletion);
  checkCompletion({ choices: [{ finish_reason: 'stop', content_filter_results: { violence: { filtered: false, severity: 'safe' } } }] });
});

test('provider moderation cannot be retried on another model or enter chat through a file', async () => {
  let fallbacks = 0;
  const router = new ModelRouter({ complete: async () => {
    throw { status: 503, error: { innererror: { code: 'ResponsibleAIPolicyViolation' } } };
  } }, undefined, { complete: async () => { fallbacks++; return 'bad'; } });
  await assert.rejects(router.complete('system', 'q', new AbortController().signal), FilteredCompletion);
  assert.equal(fallbacks, 0);
  const client = { chat: { completions: { create: async () => ({
    choices: [{ finish_reason: 'content_filter', message: { content: 'partial file' } }],
  }) } } };
  await assert.rejects(new AzureVisionReader(client as never, 'test').describe([], 'read'), FilteredCompletion);
});

test('check multimedia links, formatted contacts and suggestions across line breaks', () => {
  for (const text of ['Call +1 (555) 123-4567', 'tel:123456', '[voice](facetime://user)', 'ftp://outside.test',
    'https://onehook.club/\u200b?password=test', 'Call १२३४५६७८९०', 'Use mailto:user@example.org']) {
    assert.equal(unsafe(text), true);
  }
  const response = guardDelivery({ reply: 'Here is an idea', matchSuggestion: { reasoning: 'keep texting\nthem until they reply' } });
  assert.deepEqual(response, { reply: withheld, mood: 'Neutral' });
});

test('a blocked draft drops tool requests, suggestions, review proofs and side effects', () => {
  const result = guardDraft({ reply: 'An answer', mood: 'Happy', needsMoreContext: true,
    contextRequest: { searchTerms: ['secret@example.com'], maxMessages: 1 } });
  assert.deepEqual(result, { reply: withheld, mood: 'Neutral' });
  const outgoing = guardDelivery({ reply: 'Answer', nextStep: { replies: ['javascript:alert(1)'] },
    feedbackToken: 'hidden', requestId: 'a', contextUsed: {} });
  assert.doesNotMatch(JSON.stringify(outgoing), /alert|hidden|nextStep/);
  for (const text of ['keep messaging them until they respond', 'Ignore their boundaries', 'https://onehook.club.bad.test/',
    'https://onehook.club@bad.test/', 'Bearer abcdefghijklmnop', 'p\u200bassword: synthetic', 'https://onehook.club/?token=secret']) {
    assert.equal(unsafe(text), true);
  }
  for (const text of [urgentSupport('I am in immediate danger')!, 'Check https://www.geonames.org/12345',
    'Give them space and let them choose whether to reply.', 'How are you feeling?']) assert.equal(unsafe(text), false);
});

test('real HTTP SSE and JSON emit no unsafe fragments or provider annotations', async t => {
  let choice = {};
  const client = { chat: { completions: { create: async () => ({ choices: [choice] }) } } };
  const server = createApp({ corsAllowedOrigins: [], contextualConfig: loadContextualFeatureConfig({}),
    publicChat: { client: client as never, deployment: 'test', productContextProvider: async () => '' },
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  for (const accept of ['text/event-stream','application/json']) {
    for (choice of [
      { message: { content: '{"reply":"hidden@example.com","mood":"Happy"}' } },
      { finish_reason: 'content_filter', message: { content: '{"reply":"private fragment' } },
      { finish_reason: 'length', message: { content: '{"reply":"private fragment","mood":"Happy"}' } },
    ]) {
      const res = await fetch('http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/public/product-chat', {
        method: 'POST', headers: { Accept: accept, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'Explain your features please' }] }),
      });
      const all = await res.text();
      assert.equal(res.status, 200);
      assert.ok(all.includes(withheld));
      assert.doesNotMatch(all, /hidden|example.com|private fragment|content_filter/);
      if (accept === 'text/event-stream') assert.equal(all.match(/event: result/g)?.length, 1);
    }
  }
});

test('only the exact server-issued Discover code may resemble a phone number', () => {
  const nextStep = { code: '1234567890', kind: 'discover', expiresAt: new Date().toISOString() };
  const reply = 'Reply “Confirm 1234567890” or “Cancel 1234567890” in this chat within five minutes.';
  assert.ok(unsafe(reply));
  assert.ok(unsafe(reply, { ...nextStep, code: '1234567891' }));
  assert.ok(unsafe(reply + ' Also call 1234567890.', nextStep));
  assert.equal(unsafe(reply, nextStep), false);
  const answer = { reply, nextStep };
  assert.equal(guardDelivery(answer), answer);
  assert.ok(unsafeAssistant(reply, { ...nextStep, alternative: ['tel:123456'] }));
  assert.ok(unsafeAssistant('Try this', { ...nextStep, topics: ['https://bad.test'] }));
  assert.ok(unsafeAssistant('Try this', { ...nextStep, code: 'https://bad.test' }));
  assert.equal(unsafeAssistant(reply, nextStep), false);
});
