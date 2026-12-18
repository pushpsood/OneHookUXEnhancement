import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const file = (name) => readFileSync(new URL('../' + name, import.meta.url), 'utf8');

test('host accepts signed events and queue deliveries with bounded recovery', () => {
  const events = file('functions.mjs');
  assert.match(events, /app\.timer\('reviewSweep'/);
  assert.match(events, /includeMetadata: ?true/);
  assert.match(events, /maxPageSize: ?500/);
  assert.match(events, /validSignature\(raw,/);
  assert.match(events, /app\.storageQueue\(/);
  assert.match(events, /authLevel: 'function'/);
});

test('manual client checks stay isolated from gamma feedback', () => {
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
  assert.doesNotMatch(file('services.mjs'), /stranded|mobile-route|Verify .*Discover refinement/);
});

test('the privileged replay uses only Linux, the fixed API interpreter and the existing synthetic login', () => {
  const yaml = file('replay.yml');
  assert.match(yaml, /ubuntu-24.04/);
  assert.match(yaml, /node automation\/review\/run-api.mjs/);
  assert.doesNotMatch(
    yaml,
    /client.yml|Android|macOS|client.sh|Chrome|Safari|npm |DownloadSecureFile|AzureCLI|continueOnError|production/i,
  );
  assert.doesNotMatch(file('run-api.mjs'), /writeFile|exec\(|spawn\(/);
  assert.doesNotMatch(file('package.sh'), /mobile-route|test-ios|mac-steps|client.yml/);
});
