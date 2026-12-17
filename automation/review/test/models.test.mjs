import test from 'node:test';
import assert from 'node:assert/strict';
import { approvedDiagnosis } from '../cases.mjs';
import { suggest, buildCandidate } from '../proposal.mjs';

test('Sol drafts routine fixes, Astra handles deep diagnosis, including revisions', async () => {
  const calls = [];
  const azure = async (url, audience, method, body) => {
    assert.ok(url.endsWith('/openai/v1/chat/completions'));
    assert.equal(method, 'POST');
    assert.equal(body.max_tokens, undefined);
    assert.ok(body.max_completion_tokens > 0);
    calls.push(body.model);
    return { choices: [{finish_reason:'stop', message:{content:'{"edits":[]}'}}] };
  };
  await suggest(azure, {});
  await suggest(azure, {}, false, true);
  await suggest(azure, {}, true, true);
  assert.deepEqual(calls, ['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6.3-astra']);
});
test('controlled diagnosis never copies private text and deep fixes require multiple checks', () => {
  const plan = { cause:'concurrency', module:'runTurn', depth:'deep', checks:['retry_safe'] };
  assert.deepEqual(approvedDiagnosis({...plan, transcript:'private detail'}), plan);
  assert.equal(approvedDiagnosis({...plan, checks:['private detail']}), undefined);
  const path = 'backend/src/agent/runTurn.ts';
  const docs = { [path]:'const stable = false;' };
  const proposal = { edits:[{path,before:'const stable = false;',after:'const stable = true;'}],
    test:"test('retry', () => { assert.ok(true); });" };
  assert.throws(() => buildCandidate({deep:true,scenario:'memory'},docs, proposal), /Invalid regression/);
});
