import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createApp } from '../app';
import { loadContextualFeatureConfig } from '../contextConfig';

test('release probe identifies the running revision without changing the health response contract', async t => {
  const revision = 'a'.repeat(40);
  const server = createServer(createApp({
    revision, corsAllowedOrigins: [], contextualConfig: loadContextualFeatureConfig({}),
    publicChat: { client: {} as never, deployment: '', productContextProvider: async () => '' },
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const health = await fetch(base + '/health');
  assert.equal(health.headers.get('x-onehook-revision'), revision);
  assert.deepEqual(Object.keys(await health.json() as object).sort(), ['status', 'timestamp']);
});
