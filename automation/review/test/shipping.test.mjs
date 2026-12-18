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
  assert.match(file('synthetic-login.mjs'), /get\('x-onehook-revision'\)\s*===\s*EXPECT_REVISION/);
});

test('simulator boot precedes login and compiled products are separate from client test evidence', () => {
  const yaml = file('client.yml');
  assert.match(yaml, /dependsOn: BuildSimulator/);
  assert.match(yaml, /path: \$\(Agent.TempDirectory\)\/xcode\/Build\/Products/);
  assert.ok(yaml.indexOf('test-ios.py boot') < yaml.indexOf('login.mjs'));
  assert.match(yaml, /default: all/);
  const runner = file('test-ios.py');
  assert.match(runner, /"bootstatus"/);
  assert.match(runner, /Executed 1 test, with 0 failures/);
  assert.match(runner, /testNoSaveRefinement/);
  assert.match(file('services.mjs'), /\['Web', 'Android', 'iOS'\].*Verify/);
});
