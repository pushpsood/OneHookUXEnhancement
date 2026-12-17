import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const file = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8');

test('host accepts signed events and queue deliveries without a scheduled poller', () => {
  const events = file('functions.mjs');
  assert.doesNotMatch(events, /app\.timer\(/);
  assert.match(events, /validSignature\(raw,/);
  assert.match(events, /app\.storageQueue\(/);
  assert.match(events, /authLevel: 'function'/);
});

test('client evidence requires every hosted client and the release revision', () => {
  const yaml = file('client.yml');
  assert.match(yaml, /Web,Android,iOS/);
  assert.match(yaml, /condition: always\(\)/);
  assert.doesNotMatch(yaml, /continueOnError|prod\b/);
  assert.match(file('login.mjs'), /get\('x-onehook-revision'\)===EXPECT_REVISION/);
});
