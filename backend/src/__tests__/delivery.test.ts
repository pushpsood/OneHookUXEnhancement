import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createApp } from '../app';
import { loadContextualFeatureConfig } from '../contextConfig';
import { ModelRouter, type ChatModel } from '../agent/model';

test('model routing has a per-turn fallback budget and never retries refusals, bad input or aborts', async () => {
  const requests: string[] = [];
  const model = (name: string, status?: number): ChatModel => ({ complete: async () => {
    requests.push(name);
    if (status) throw Object.assign(new Error('failure'), { status });
    return name;
  } });
  const signal = AbortSignal.timeout(2000);
  const router = new ModelRouter(model('primary'), model('fast', 503), model('backup'));
  const budget = { simple: true, fallbackUsed: false };
  assert.equal(await router.complete('s', 'q', signal, budget), 'backup');
  assert.deepEqual(requests, ['fast','backup']);
  await assert.rejects(router.complete('s', 'q', signal, budget));
  assert.equal(await router.complete('s', 'q', signal, { simple: false, fallbackUsed: false }), 'primary');
  assert.deepEqual(requests, ['fast','backup','fast','primary']);
  for (const status of [400,401,403,404]) {
    const refusal = new ModelRouter(model('blocked', status), undefined, model('backup'));
    await assert.rejects(refusal.complete('s', 'q', signal, { simple: false, fallbackUsed: false }));
  }
  await assert.rejects(router.complete('s', 'q', AbortSignal.abort(), { simple: true, fallbackUsed: false }));
  assert.equal(requests.length, 8);
});

test('opt-in streaming gives progress before model completion, only validated results and structured failures', async t => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let fail = false;
  const model = { chat: { completions: { create: async () => {
    await gate;
    if (fail) throw Object.assign(new Error('secret error details'), { status: 429 });
    return { choices: [{ message: { content: '{"reply":"hello","mood":"Neutral","private":"secret"}' } }] };
  } } } };
  const server = createApp({ corsAllowedOrigins: [], contextualConfig: loadContextualFeatureConfig({}),
    publicChat: { client: model as never, deployment: 'fake', productContextProvider: async () => 'not for output' },
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { release(); server.closeAllConnections(); server.close(); });
  const send = () => fetch('http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/public/product-chat', {
    method: 'POST', headers: { Accept: 'text/event-stream', 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'Explain your features please' }] }),
    signal: AbortSignal.timeout(2000),
  });
  const res = await send();
  assert.match(res.headers.get('content-type')!, /text\/event-stream/);
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let text = (await reader.read()).value!;
  assert.match(text, /event: progress/);
  release();
  for (;;) {
    const data = await reader.read();
    if (data.done) break;
    text += data.value;
  }
  assert.match(text, /event: result\ndata: {"reply":"hello","mood":"Neutral"}/);
  assert.doesNotMatch(text, /secret|not for output/);
  fail = true;
  const failure = await (await send()).text();
  assert.match(failure, /event: failure\ndata: .*"status":429/);
  assert.doesNotMatch(failure, /secret|event: result/);
});
test('the public browser guide is only served on gamma with no third-party scripts', async t => {
  for (const stage of ['gamma', 'prod']) {
    const app = createApp({ corsAllowedOrigins: [], contextualConfig: loadContextualFeatureConfig({ ONEHOOK_STAGE: stage }),
      publicChat: { client: {} as never, deployment: 'fake', productContextProvider: async () => '' } });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.close(); });
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/guide/';
    const page = await fetch(url);
    assert.equal(page.status, stage === 'gamma' ? 200 : 404);
    if (stage === 'gamma') {
      assert.match(page.headers.get('content-security-policy')!, /default-src 'self'/);
      assert.match(await page.text(), /Mr OneHook/);
      for (const path of ['guide.css', 'guide.mjs', 'stream.mjs', 'mark.png']) {
        assert.equal((await fetch(url + path)).status, 200);
      }
    }
  }
});
