import test from 'node:test';
import assert from 'node:assert/strict';
import { TableChatQuota } from '../chatQuota';
import { AzureProTable } from '../pro/proStore';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import { BatchWriter, monitor, recordError, span, traceparent, Tracer, type TraceRow } from '../telemetry';
import { turnChannel } from '../agent/channel';
import { memberOutput, validateMemberAnswer } from '../agent/memberOutput';
import { deliveryContext, parseReview } from '../feedback/queue';

const secret = 'DO_NOT_RECORD_member@example.test';
const revision = 'b'.repeat(40);
function setup() {
  const rows: TraceRow[] = [];
  return { rows, tracer: new Tracer('api', revision, row => rows.push(row)) };
}

test('simultaneous requests isolate server IDs, keep logical SSE failures and exclude all untrusted fields', async t => {
  const { rows, tracer } = setup();
  const app = express();
  app.use(tracer.http, express.json());
  app.post('/api/member/product-connection-chat', async (req, res) => {
    const channel = turnChannel(req, res);
    try {
      await span('member.turn', () => span('model.decode', async () => {
        await delay(Math.random() * 12);
        return memberOutput.decode(req.body.message);
      }));
    } catch (error) {
      recordError(error);
      channel.failure(503, { error: 'UNAVAILABLE' });
    }
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const ids = await Promise.all(Array.from({ length: 12 }, async (_, i) => {
    const r = await fetch('http://127.0.0.1:' + address.port + '/api/member/product-connection-chat?user=' + secret, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + secret,
        'Idempotency-Key': secret, traceparent: '00-' + 'd'.repeat(32) + '-1234567890abcdef-01',
        Accept: i % 2 ? 'text/event-stream' : 'application/json' },
      body: JSON.stringify({ message: secret }),
    });
    assert.equal(r.status, i % 2 ? 200 : 503);
    await r.text();
    return r.headers.get('x-onehook-trace-id');
  }));
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(rows.length, 36);
  for (const id of ids) {
    assert.ok(id && /^[0-9a-f]{32}$/.test(id) && id !== 'd'.repeat(32));
    const [model, turn, request] = rows.filter(row => row.TraceId === id);
    assert.equal(request?.Operation, 'api.member');
    assert.equal(request.Status, 503);
    assert.equal(request.Outcome, 'failed');
    assert.equal(request.Fault, 'output.json');
    assert.match(request.Source, /^memberOutput:\d+$/);
    assert.equal(request.ParentId, '');
    assert.equal(turn?.ParentId, request.SpanId);
    assert.equal(model?.ParentId, turn?.SpanId);
  }
  assert.ok(!JSON.stringify(rows).includes(secret));
  assert.equal(traceparent(), undefined);
});

test('retains specific recovery and upstream failure without an exception dump', async () => {
  const { rows, tracer } = setup();
  await tracer.task('agent.validate', async () => validateMemberAnswer({ reply: 'Hi', mood: secret }, 5));
  const error = Object.assign(new Error(secret), { name: secret, code: secret, status: 429, headers: { secret } });
  await assert.rejects(tracer.task('model.call', async () => { throw error; }));
  await tracer.task(secret as never, async () => recordError(error, secret as never));
  assert.deepEqual(rows.map(row => [row.Operation, row.Fault, row.Outcome, row.Status]), [
    ['agent.validate', 'output.mood', 'degraded', 0], ['model.call', 'throttle', 'failed', 429],
    ['api.other', 'throttle', 'failed', 429],
  ]);
  assert.ok(!JSON.stringify(rows).includes(secret));
  assert.deepEqual(Object.keys(rows[0]!).sort(), [
    'DurationMs', 'Fault', 'Operation', 'Outcome', 'ParentId', 'Revision', 'Service', 'Source', 'SpanId', 'Status', 'TimeGenerated', 'TraceId',
  ]);
});

test('feedback continues internal traces across queue boundaries and still accepts older events', async () => {
  const { rows, tracer } = setup();
  const worker = new Tracer('feedback', revision, row => rows.push(row));
  const part = 'a'.repeat(43);
  const event = { v: 1, ref: 'feedback/' + part + '/' + part + '.json', rev: part };
  const raw = await tracer.task('feedback.enqueue', async () => JSON.stringify({ ...event, traceparent: traceparent() }));
  const parsed = deliveryContext(raw);
  await worker.task('feedback.deliver', async () => assert.deepEqual(parseReview(parsed.event), event), parsed.parent);
  assert.equal(rows[1]?.TraceId, rows[0]?.TraceId);
  assert.equal(rows[1]?.ParentId, rows[0]?.SpanId);
  assert.deepEqual(parseReview(deliveryContext(event).event), event);
  assert.throws(() => parseReview(deliveryContext({ ...event, traceparent: secret }).event));
  assert.throws(() => parseReview(deliveryContext({ ...JSON.parse(raw), extra: secret }).event));
});

test('gamma only, pinned ingestion host, no synchronous exports, bounded batches and recovery after drops', async () => {
  const env = { ONEHOOK_STAGE: 'prod', ONEHOOK_TRACE_ENDPOINT: 'https://mr-onehook-trace-gamma-a1-southindia.logs.z1.ingest.monitor.azure.com',
    ONEHOOK_TRACE_RULE: 'dcr-' + 'd'.repeat(32) };
  const credential = { getToken: async () => { throw Error('must not authenticate'); } };
  assert.equal(monitor('api', revision, credential, env), undefined);
  assert.equal(monitor('api', revision, credential, { ...env, ONEHOOK_STAGE: 'gamma',
    ONEHOOK_TRACE_ENDPOINT: env.ONEHOOK_TRACE_ENDPOINT + '.example.test' }), undefined);
  const sent: TraceRow[] = [];
  let attempts = 0, now = 0;
  const writer = new BatchWriter(async batch => {
    attempts++;
    if (attempts < 3) throw Error(secret);
    assert.ok(batch.length <= 201);
    sent.push(...batch);
  }, () => now);
  const tracer = new Tracer('api', secret, writer.add);
  for (let i = 0; i < 2200; i++) await tracer.task('api.health', async () => {});
  assert.equal(attempts, 0);
  await Promise.all([writer.flush(), writer.flush()]);
  assert.equal(attempts, 2);
  await writer.flush();
  assert.equal(attempts, 2);
  now += 5000;
  await writer.flush();
  assert.equal(sent.filter(row => row.Operation === 'api.health').length, 2048);
  assert.ok(sent.some(row => row.Operation === 'telemetry.loss'));
  assert.ok(!JSON.stringify(sent).includes(secret));
});

test('original storage failures survive error mapping without exposing provider messages or keys', async () => {
  const { tracer, rows } = setup();
  const table = { getEntity: async () => {
    throw Object.assign(new Error(secret), { code: 'AuthorizationPermissionMismatch', statusCode: 403 });
  } };
  const quota = new TableChatQuota(table as never);
  const pro = new AzureProTable(table as never);
  await assert.rejects(tracer.task('quota.consume', () => quota.consume(secret)), /Quota store failed/);
  await assert.rejects(tracer.task('auth.plan', () => pro.get(secret, secret)), /Pro table failure/);
  assert.deepEqual(rows.map(row => row.Operation), ['storage.quota', 'quota.consume', 'storage.pro', 'auth.plan']);
  for (const i of [0, 2]) {
    assert.equal(rows[i]?.Status, 403);
    assert.equal(rows[i]?.Fault, 'access');
    assert.equal(rows[i]?.ParentId, rows[i + 1]?.SpanId);
  }
  assert.ok(!JSON.stringify(rows).includes(secret));
});
