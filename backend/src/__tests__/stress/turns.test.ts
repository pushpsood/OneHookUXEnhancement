import { execution, observed, withExecution } from '../../feedback/execution';
import { Receipts } from '../../feedback/receipt';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Tracer, type TraceRow } from '../../telemetry';
import { createApp } from '../../app';
import { loadContextualFeatureConfig } from '../../contextConfig';
import { OneHookAgent } from '../../agent/orchestrator';
import { parseContextualChatInput } from '../../contextTypes';

// Bound the offered load. All sockets terminate in this process.
test('480 concurrent-batch HTTP requests preserve visitor answers, isolation and per-visitor limits', { timeout: 30_000 }, async t => {
  let external = 0;
  const rows: TraceRow[] = [];
  const app = createApp({
    tracer: new Tracer('api', 'unknown', row => rows.push(row)),
    corsAllowedOrigins: [], contextualConfig: loadContextualFeatureConfig({ ONEHOOK_STAGE: 'gamma' }),
    publicChat: { client: {} as never, deployment: 'unused', productContextProvider: async () => { external++; return ''; } },
  });
  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/public/product-chat';
  const samples: number[] = [];
  await Promise.all(Array.from({ length: 40 }, async (_, visitor) => {
    for (let i = 0; i < 12; i++) {
      const start = performance.now();
      const response = await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '192.0.2.' + (visitor + 1) },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'Is matching optional?' }] }),
        signal: AbortSignal.timeout(6000),
      });
      const data = await response.json() as { reply?: string };
      assert.equal(response.status, i < 10 ? 200 : 429);
      if (i < 10) assert.match(data.reply ?? '', /just for chat/);
      samples.push(performance.now() - start);
    }
  }));
  assert.equal(external, 0);
  assert.equal(samples.length, 480);
  assert.equal(new Set(rows.map(row => row.TraceId)).size, 480);
  assert.equal(rows.filter(row => row.Status === 429 && row.Outcome === 'rejected').length, 80);
  assert.ok(!JSON.stringify(rows).includes('192.0.2.'));
  const p95 = samples.sort((a, b) => a - b)[455]!;
  console.log('Loopback HTTP at 40 concurrent clients, p95 ms', Math.round(p95));
  assert.ok(p95 < 2000, 'loopback p95 exceeded regression budget');
});

test('2,000 parallel member tool calls never mix shared profile insights or use the model', async () => {
  const traces = new Map<string, string>();
  const tracer = new Tracer('api', 'unknown', row => {
    if (row.Operation === 'agent.route') traces.set(row.TraceId, row.ParentId);
    if (row.Operation === 'agent.run' && traces.get(row.TraceId) !== row.SpanId) traces.delete(row.TraceId);
  });
  const agent = new OneHookAgent({ complete: async () => assert.fail() }, async () => assert.fail());
  await Promise.all(Array.from({ length: 2000 }, async (_, i) => {
    const matchId = randomUUID();
    const value = 'hobby' + i;
    const result = await tracer.task('agent.run', () => agent.run({
      input: parseContextualChatInput({ message: 'What do we have in common?', matchId }, 4000),
      match: { matchId, status: 'active', policyVersion: '1', profileAllowed: true, messageHistoryAllowed: false,
        requestingUser: { interests: [value, 'private'] }, matchedUser: { interests: [value] } },
      excerpts: [], history: [], attachments: [], contextLimit: 5,
    }));
    assert.deepEqual(result.answer.reply.match(/hobby\d+|private/g), [value]);
    assert.equal(result.calls, 0);
  }));
  assert.equal(traces.size, 2000);
});

test('1,000 concurrent feedback snapshots isolate the original context and stay inside the wire limit',async t=>{
  const keys=new Receipts(randomBytes(32));
  const samples:number[]=[];
  const prior=Array.from({length:25},(_,i)=>({question:'vegetarian, quiet venue '+i,reply:'Later in the day? '.repeat(8)}));
  for(let batch=0;batch<20;batch++){
    await Promise.all(Array.from({length:50},(_,i)=>withExecution('PRO',async()=>{
      const subject=randomUUID();
      execution()!.history.available=25;
      observed('matching.search','returned',i);
      await Promise.resolve();
      const start=performance.now();
      const token=keys.issue(subject,{requestId:subject,question:'When?',reply:'Friday',prior,
        privateContext:false,connected:false,execution:execution()},Date.now());
      samples.push(performance.now()-start);
      assert.ok(token && token.length<230000);
      const evidence=keys.open(subject,token);
      assert.equal(evidence.prior.length,25);
      assert.equal(evidence.execution.tools[0].count,i);
      assert.equal(evidence.execution.tools.length,1);
    })));
  }
  assert.equal(execution(),undefined);
  samples.sort((a,b)=>a-b);
  t.diagnostic('25-pair local capture p95 '+samples[949]!.toFixed(2)+' ms');
  assert.ok(samples[949]!<20);
});
