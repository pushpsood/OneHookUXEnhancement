import { app } from '@azure/functions';
import { timingSafeEqual, createHash } from 'node:crypto';
import { config, queue, state, adapters } from './services.mjs';
import { validSignature } from './policy.mjs';
import { reconcile } from './workflow.mjs';

const response = (status) => ({ status });
const same = (a, b) =>
  !!a && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const enqueue = (event, visibilityTimeout = 0) =>
  queue.sendMessage(JSON.stringify(event), { visibilityTimeout });

app.http('githubReview', {
  route: 'events/github',
  methods: ['POST'],
  authLevel: 'anonymous',
  handler: async (req) => {
    const raw = Buffer.from(await req.arrayBuffer());
    if (raw.length > 2_000_000) return response(413);
    if (!req.headers.has('x-hub-signature-256')) return response(403);
    const cfg = await config();
    if (!validSignature(raw, req.headers.get('x-hub-signature-256'), cfg.hook)) return response(403);
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      return response(400);
    }
    const b = cfg.binding;
    if (payload.repository?.id !== b.repo) return response(403);
    const name = req.headers.get('x-github-event');
    if (name === 'ping') return response(200);
    const review =
      ['pull_request_review', 'pull_request_review_comment', 'pull_request'].includes(name) &&
      payload.pull_request?.number === b.pr;
    const check =
      name === 'check_run' &&
      payload.action === 'completed' &&
      [15368, 9426].includes(payload.check_run?.app?.id);
    if (!review && !check) return response(204);
    await enqueue({ kind: name, digest: createHash('sha256').update(raw).digest('hex') });
    return response(202);
  },
});

app.http('azureBuild', {
  route: 'events/azure',
  methods: ['POST'],
  authLevel: 'anonymous',
  handler: async (req) => {
    if (!req.headers.has('authorization')) return response(403);
    const cfg = await config();
    const header = 'Basic ' + Buffer.from('onehook:' + cfg.azure).toString('base64');
    if (!same(req.headers.get('authorization'), header)) return response(403);
    const event = await req.json();
    const build = event.resource;
    if (
      event.eventType !== 'build.complete' ||
      ![1, cfg.clients?.id].includes(build?.definition?.id) ||
      !Number.isSafeInteger(build?.id)
    )
      return response(204);
    await enqueue({ kind: 'build', build: build.id });
    return response(202);
  },
});

// Private operator diagnostics. Never return signed payloads, keys or test identities.
app.http('inspectReview', {
  route: 'review/status',
  methods: ['GET', 'POST'],
  authLevel: 'function',
  handler: async (req) => {
    try {
      const cfg = await config();
      const blob = state.getBlockBlobClient('reviews/' + cfg.binding.pr + '.json');
      const status = (await blob.exists())
        ? JSON.parse((await blob.downloadToBuffer()).toString())
        : { head: cfg.binding.head };
      const io = await adapters(cfg, status, async () => {});
      const probe = await io.probe();
      if (req.method === 'POST') await enqueue({ kind: 'reconcile' });
      return {
        jsonBody: {
          ...probe,
          head: status.head,
          merge: status.merge,
          last: status.last,
          failure: status.failure,
          denied: status.denied,
          event: status.event,
          at: status.at,
          done: !!status.done,
        },
      };
    } catch (error) {
      return { status: 503, jsonBody: { error: diagnostic(error) } };
    }
  },
});

function diagnostic(error) {
  const msg = error?.message ?? '';
  return /^[a-z.\d-]+ status \d+( [A-Za-z]{1,80})?$/.test(msg)
    ? msg
    : String(error?.code ?? error?.name ?? 'failure').slice(0, 50);
}
app.storageQueue('processReview', {
  queueName: 'review-events',
  connection: 'Events',
  handler: async (event, context) => {
    const cfg = await config();
    const blob = state.getBlockBlobClient('reviews/' + cfg.binding.pr + '.json');
    const lease = blob.getBlobLeaseClient();
    try {
      if (!(await blob.exists())) {
        try {
          await blob.uploadData(Buffer.from(JSON.stringify({ head: cfg.binding.head })), {
            conditions: { ifNoneMatch: '*' },
          });
        } catch (e) {
          if (![409, 412].includes(e.statusCode)) throw e;
        }
      }
      try {
        await lease.acquireLease(60);
      } catch (e) {
        if (e.statusCode !== 409) throw e;
        // A busy consumer will fetch the latest reviews. Redeliver to avoid
        // dropping a change that arrived after its last read.
        await enqueue(event, 30);
        return;
      }
      const keep = setInterval(() => lease.renewLease().catch(() => {}), 20000);
      try {
        const s = JSON.parse((await blob.downloadToBuffer()).toString());
        if (s.done) return;
        const key = event.digest ?? (event.build && 'build-' + event.build);
        if (key && s.received?.includes(key)) return;
        const save = async () => {
          await blob.uploadData(Buffer.from(JSON.stringify(s)), { conditions: { leaseId: lease.leaseId } });
        };
        const io = await adapters(cfg, s, save);
        if (s.prepared && s.head === s.prepared.from && (await io.snapshot()).pr.head.sha === s.prepared.to)
          s.head = s.prepared.to;
        try {
          s.last = cfg.enable ? await reconcile(io, s) : 'disabled';
          delete s.failure;
          delete s.denied;
        } catch (error) {
          s.failure = diagnostic(error);
          s.denied = error.operation;
          s.last = 'delivery failed';
          s.at = new Date().toISOString();
          await save();
          throw error;
        }
        s.at = new Date().toISOString();
        s.event = event.kind;
        if (key && cfg.enable) s.received = [...(s.received ?? []), key].slice(-64);
        if (s.last === 'email pending' && (event.retry ?? 0) < 6)
          await enqueue({ kind: 'mail', retry: (event.retry ?? 0) + 1 }, 20);
        if (s.last === 'revision posted') await enqueue({ kind: 'validate' }, 10);
        await save();
        context.log('Gamma review', s.last);
      } finally {
        clearInterval(keep);
        await lease.releaseLease();
      }
    } catch (error) {
      context.error('Review event failed', diagnostic(error));
      throw Error('Review event failed');
    }
  },
});
