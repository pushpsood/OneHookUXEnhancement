// Deliberately no generic attributes, free-form messages or automatic HTTP/SDK instrumentation.
// This module also ships in the isolated queue worker.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import type { RequestHandler } from 'express';
import { LogsIngestionClient } from '@azure/monitor-ingestion';
import type { TokenCredential } from '@azure/core-auth';

const operations = [
  'api.heartbeat', 'api.other', 'api.health', 'api.preflight', 'api.public', 'api.member',
  'api.feedback', 'api.admin', 'session.list', 'session.get', 'session.delete',
  'attachment.upload', 'attachment.read', 'attachment.download', 'attachment.process',
  'attachment.vision', 'attachment.audio', 'attachment.document', 'attachment.frames',
  'pro.read', 'pro.subscribe', 'pro.renewal', 'pro.continuation', 'pro.notice',
  'pro.handover', 'pro.poll', 'pro.renew', 'erasure.poll', 'erasure.process',
  'feedback.submit', 'feedback.enqueue', 'feedback.deliver', 'feedback.ci', 'feedback.recover', 'feedback.review',
  'feedback.evidence', 'feedback.initialize', 'feedback.admin', 'auth.verify', 'auth.plan', 'member.turn', 'member.context',
  'match.read', 'session.load', 'journal.begin', 'member.control', 'memory.read', 'quota.consume',
  'matching.review', 'matching.apply', 'agent.run', 'agent.route', 'agent.validate', 'agent.repair',
  'product.search', 'product.refresh', 'forecast.fetch', 'model.call', 'model.sol', 'model.luna', 'model.astra', 'feedback.diagnose', 'feedback.dispatch', 'model.decode', 'model.retry',
  'model.fallback', 'session.save', 'onehook.sign', 'onehook.request', 'telemetry.loss',
  'storage.quota', 'storage.pro', 'storage.usage', 'storage.cleanup', 'matching.check', 'matching.write',
  'auth.keys', 'pro.notice.write', 'action.resume', 'action.consume', 'action.propose', 'action.pause', 'journal.finish', 'quota.release',
] as const;
type Operation = typeof operations[number];
const faults = [
  'exception', 'http', 'timeout', 'abort', 'rejected', 'malformed', 'retry', 'fallback', 'unavailable',
  'output.json', 'output.context', 'output.tool', 'output.reply', 'output.mood', 'throttle',
  'type', 'range', 'syntax', 'network', 'dns', 'reset', 'refused', 'access', 'conflict', 'storage',
  'evidence.missing','evidence.corrupt','quota', 'certificate', 'entitlement', 'match.context', 'attachment', 'export', 'filter', 'deployment', 'invalid.schema', 'provider.auth',
] as const;
type Fault = typeof faults[number];
type Outcome = 'ok' | 'failed' | 'rejected' | 'degraded' | 'aborted';
export interface TraceRow {
  TimeGenerated: string; Service: 'api' | 'feedback' | 'erasure' | 'handover' | 'renewals' | 'media'; Revision: string;
  TraceId: string; SpanId: string; ParentId: string;
  Operation: Operation; Outcome: Outcome; Fault: Fault | ''; Source: string;
  DurationMs: number; Status: number;
}
type Writer = (row: TraceRow) => void;
interface Context { row: TraceRow; write: Writer; start: number }
const local = new AsyncLocalStorage<Context>();
const id = (size: number) => randomBytes(size).toString('hex');
const statusOf = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n >= 100 && n <= 599 ? n : 0;
const sources = new Set(('app index auth contextRoutes contextPrompt memberRouting model channel runTurn orchestrator ' +
  'memberOutput memberControls actions memory turnJournal turnStorage turnContext guardrails router product forecast feedback ' +
  'worker functions reviewer diagnosis chatRouting queue inbox receipt admin attachmentProcessor attachmentRoutes attachmentAi attachmentUsage ' +
  'attachmentStore oneHookApiClient oneHookDataClient matchingStatusClient matchingSuggestionClient stateMembershipClient ' +
  'plaintextChatSessionStore chatQuota messageCertificates proStore proSubscriptionService proRoutes proHandoverWorker ' +
  'uxErasureWorker sigv4Signer azureAwsCredentials').split(' '));

// Never serialize an Error. Select a known application frame, without message, function, directory or stack.
function frame(error: unknown) {
  if (!(error instanceof Error) || typeof error.stack !== 'string') return '';
  for (const line of error.stack.split('\n').slice(1, 18)) {
    if (!line.startsWith('    at ') || !line.includes(__dirname + '/') || line.includes('/node_modules/')) continue;
    const m = /\/([a-zA-Z]+)\.js:(\d{1,6}):\d+\)?$/.exec(line);
    if (m && sources.has(m[1]!)) return m[1] + ':' + m[2];
  }
  return '';
}
function classify(error: unknown, status: number): Fault {
  const e = error as { code?: string; reason?: string; name?: string; cause?: { code?: string } } | undefined;
  const reason = e?.reason;
  switch (reason) {
    case 'json': case 'reply': case 'context': case 'tool': return ('output.' + reason) as Fault;
  }
  switch (e?.cause?.code ?? e?.code) {
    case 'ETIMEDOUT': case 'UND_ERR_CONNECT_TIMEOUT': return 'timeout';
    case 'ECONNRESET': return 'reset';
    case 'ECONNREFUSED': return 'refused';
    case 'ENOTFOUND': case 'EAI_AGAIN': return 'dns';
    case 'EPIPE': case 'UND_ERR_SOCKET': return 'network';
    case 'AuthorizationPermissionMismatch': case 'AccessDenied': return 'access';
    case 'ConditionNotMet': case 'PreconditionFailed': return 'conflict';
    case 'BlobNotFound': case 'ContainerNotFound': case 'TableNotFound': return 'storage';
    case 'DeploymentNotFound': case 'model_not_found': return 'deployment';
    case 'invalid_json_schema': case 'invalid_function_parameters': return 'invalid.schema';
    case 'InvalidAuthenticationToken': case 'AuthenticationFailed': return 'provider.auth';
    case 'content_filter': case 'content_policy_violation': case 'ResponsibleAIPolicyViolation': return 'filter';
  }
  if (e?.name === 'TimeoutError' || e?.name === 'APIConnectionTimeoutError' || status === 408 || status === 504) return 'timeout';
  if (e?.name === 'AbortError') return 'abort';
  if (status === 429) return 'throttle';
  if (status >= 400) return 'http';
  return error instanceof SyntaxError ? 'syntax' : error instanceof TypeError ? 'type'
    : error instanceof RangeError ? 'range' : 'exception';
}

function begin(write: Writer, service: TraceRow['Service'], revision: string, operation: Operation, parent?: string): Context {
  const linked = /^00-([a-f0-9]{32})-([a-f0-9]{16})-01$/.exec(parent ?? '');
  return { write, start: performance.now(), row: {
    TimeGenerated: '', Service: service, Revision: /^[a-f0-9]{40}$/.test(revision) ? revision : 'unknown',
    TraceId: linked?.[1] ?? id(16), SpanId: id(8), ParentId: linked?.[2] ?? '',
    Operation: operations.includes(operation) ? operation : 'api.other', Outcome: 'ok', Fault: '', Source: '',
    DurationMs: 0, Status: 0,
  } };
}
function finish(ctx: Context) {
  if (ctx.row.TimeGenerated) return;
  ctx.row.TimeGenerated = new Date().toISOString();
  ctx.row.DurationMs = Math.min(2147483647, Math.round(performance.now() - ctx.start));
  try { ctx.write({ ...ctx.row }); } catch { /* logging must not break a request */ }
}
export function traceparent() {
  const row = local.getStore()?.row;
  if (row) return '00-' + row.TraceId + '-' + row.SpanId + '-01';
}
export function recordError(error: unknown, fault?: Fault, outcome: Outcome = 'failed') {
  const row = local.getStore()?.row;
  if (!row || row.TimeGenerated) return;
  try {
    const e = error as { status?: unknown; statusCode?: unknown; $metadata?: { httpStatusCode?: unknown } } | undefined;
    const status = statusOf(e?.status ?? e?.statusCode ?? e?.$metadata?.httpStatusCode);
    row.Outcome = outcome;
    row.Status = status || row.Status;
    row.Fault = fault && faults.includes(fault) ? fault : classify(error, status);
    row.Source = frame(error);
  } catch { row.Outcome = outcome; row.Fault = 'exception'; }
}
// Emit the original cause before a caller wraps it or returns a fallback. The
// enclosing span records elapsed time, the instantaneous event carries the upstream status.
export function dependencyFault(operation: Operation, error: unknown, outcome: 'failed' | 'degraded' = 'failed') {
  const parent = local.getStore();
  if (!parent) return;
  const ctx = begin(parent.write, parent.row.Service, parent.row.Revision, operation, traceparent());
  local.run(ctx, () => recordError(error, undefined, outcome));
  finish(ctx);
}
function setStatus(row: TraceRow, status: number) {
  row.Status = statusOf(status);
  if (row.Status >= 400) {
    row.Outcome = row.Status >= 500 ? 'failed' : 'rejected';
    row.Fault ||= row.Status === 429 ? 'throttle' : 'http';
  }
}
export function recordStatus(status: number) {
  const row = local.getStore()?.row;
  if (row) setStatus(row, status);
}
async function run<T>(ctx: Context, fn: () => Promise<T>): Promise<T> {
  return local.run(ctx, async () => {
    try { return await fn(); }
    catch (error) { recordError(error); throw error; }
    finally { finish(ctx); }
  });
}
export function span<T>(operation: Operation, fn: () => Promise<T>): Promise<T> {
  const ctx = local.getStore();
  return ctx ? run(begin(ctx.write, ctx.row.Service, ctx.row.Revision, operation, traceparent()), fn) : fn();
}

function route(method: string, path: string): Operation {
  if (method === 'OPTIONS') return 'api.preflight';
  if (path === '/health') return 'api.health';
  if (path === '/api/public/product-chat') return 'api.public';
  if (path === '/api/admin/mr-onehook/feedback') return 'api.admin';
  if (path.startsWith('/api/member/mr-onehook-pro')) {
    if (path.endsWith('/auto-renew')) return 'pro.renewal';
    if (path.endsWith('/subscription')) return 'pro.subscribe';
    if (path.endsWith('/continuation')) return 'pro.continuation';
    return path.includes('/notices/') ? 'pro.notice' : 'pro.read';
  }
  if (!path.startsWith('/api/member/product-connection-chat')) return 'api.other';
  if (path.includes('/sessions/')) return method === 'DELETE' ? 'session.delete' : 'session.get';
  if (path.endsWith('/sessions')) return 'session.list';
  if (path.endsWith('/feedback')) return 'api.feedback';
  if (path.includes('/attachments/')) return path.endsWith('/content') ? 'attachment.download' : 'attachment.read';
  return path.endsWith('/attachments') ? 'attachment.upload' : 'api.member';
}

export class Tracer {
  constructor(private service: TraceRow['Service'], private revision: string, private write: Writer) {}
  task<T>(operation: Operation, fn: () => Promise<T>, parent?: string) {
    return run(begin(this.write, this.service, this.revision, operation, parent), fn);
  }
  readonly http: RequestHandler = (req, res, next) => {
    // Ignore all client-supplied correlation IDs, including traceparent, session and idempotency keys.
    const ctx = begin(this.write, this.service, this.revision, route(req.method, req.path));
    res.set('X-OneHook-Trace-Id', ctx.row.TraceId);
    res.once('finish', () => {
      // A streamed failure can have transport status 200 and logical status 503.
      if (res.statusCode >= 400 || !ctx.row.Status) setStatus(ctx.row, res.statusCode);
      finish(ctx);
    });
    res.once('close', () => {
      if (!res.writableFinished) { ctx.row.Outcome = 'aborted'; ctx.row.Fault = 'abort'; finish(ctx); }
    });
    local.run(ctx, next);
  };
}
let background: Tracer | undefined;
export function job<T>(operation: Operation, fn: () => Promise<T>, parent?: string) {
  return background ? background.task(operation, fn, parent) : fn();
}

// Single bounded in-memory buffer per process. No disk spool, redirect, indefinite retry or request-path I/O.
export class BatchWriter {
  private queue: TraceRow[] = [];
  private pending: Promise<void> | undefined;
  private dropped = false;
  private retryAfter = 0;
  constructor(private send: (batch: TraceRow[], signal: AbortSignal) => Promise<void>, private now = Date.now) {}
  readonly add = (row: TraceRow) => {
    if (this.queue.length >= 2048) { this.dropped = true; return; }
    this.queue.push(row);
  };
  flush() {
    return this.pending ??= this.drain().finally(() => { this.pending = undefined; });
  }
  private async drain() {
    if (this.now() < this.retryAfter) return;
    const signal = AbortSignal.timeout(4000);
    while (this.queue.length && !signal.aborted) {
      const batch = this.queue.splice(0, 200);
      if (this.dropped) {
        const { Service, Revision } = batch[0]!;
        const loss = begin(() => {}, Service, Revision, 'telemetry.loss');
        loss.row.Outcome = 'failed'; loss.row.Fault = 'export'; finish(loss);
        batch.push(loss.row);
        this.dropped = false;
      }
      let sent = false;
      for (let i = 0; i < 2 && !signal.aborted; i++) {
        try { await this.send(batch, signal); sent = true; break; }
        catch { if (!signal.aborted && !i) await new Promise(resolve => setTimeout(resolve, 250)); }
      }
      if (!sent) {
        console.warn('Telemetry export unavailable');
        // Keep the failed batch for transient outages. Bound memory and avoid a tight retry loop.
        this.retryAfter = this.now() + 5000;
        const keep = batch.filter(row => row.Operation !== 'telemetry.loss');
        this.dropped = keep.length !== batch.length || keep.length + this.queue.length > 2048;
        this.queue = keep.concat(this.queue).slice(0, 2048);
        break;
      }
    }
  }
}
export function monitor(service: TraceRow['Service'], revision: string, credential: TokenCredential, env = process.env) {
  const endpoint = env.ONEHOOK_TRACE_ENDPOINT;
  const rule = env.ONEHOOK_TRACE_RULE;
  if (env.ONEHOOK_STAGE !== 'gamma' || !endpoint || !rule ||
      !/^https:\/\/mr-onehook-trace-gamma-[a-z0-9]+-southindia\.logs\.z\d+\.ingest\.monitor\.azure\.com$/.test(endpoint) ||
      !/^dcr-[0-9a-f]{32}$/.test(rule)) return;
  const client = new LogsIngestionClient(endpoint, credential, {
    audience: 'https://monitor.azure.com', retryOptions: { maxRetries: 0 },
  });
  client.pipeline.removePolicy({ name: 'redirectPolicy' });
  const writer = new BatchWriter((batch, signal) => client.upload(
    rule, 'Custom-MrOneHookTrace_CL', batch.map(row => ({ ...row })), { abortSignal: signal, maxConcurrency: 1 },
  ));
  const tracer = background = new Tracer(service, revision, writer.add);
  if (service === 'api') {
    const heartbeat = () => void tracer.task('api.heartbeat', async () => {});
    heartbeat();
    setInterval(heartbeat, 60000).unref();
    setInterval(() => void writer.flush(), 2000).unref();
  }
  return { tracer, flush: () => writer.flush() };
}
