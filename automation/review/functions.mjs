import { settle } from './closure.mjs';
import { candidateStatus } from './candidate-proof.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { acceptDiagnosis, resumeInterrupted } from './diagnosis.mjs';
import { app } from '@azure/functions';
import { timingSafeEqual, createHash } from 'node:crypto';
import { controls, classify } from './investigation.mjs';
import {
  closureGithub,
  finalizeProof,
  research,
  modelRequest,
  evidence,
  sendIntervention,
  config,
  queue,
  state,
  adapters,
  board,
  readCase,
  update,
  ado,
  current,
  replayDuplicate,
  inspectReplay,
  replayIO,
  appIdentity,
} from './services.mjs';
import { eventLink, reviewDue, schedule, watched } from './lifecycle.mjs';
import { exercise } from './exercise.mjs';
import { workerQuestion } from './worker-review.mjs';
import { recoverRelease, audit, publishReview, maintain, answerWorkerReview } from './services.mjs';
import { validSignature } from './policy.mjs';
import { envelope } from './api-replay.mjs';
import { eligibleRelease, researchView } from './research.mjs';
import { triage, segregate, fixtureOf } from './triage.mjs';
import { isRef } from './cases.mjs';
import { initial, links, advance, revisit, refreshEvidence, reopenEvidence } from './engine.mjs';

// The optional data file is added only by a gamma deployment operator.
const instruction = new URL('./operator.json', import.meta.url);
const permit = existsSync(instruction) ? JSON.parse(readFileSync(instruction, 'utf8')) : undefined;
const response = (status) => ({ status });
const same = (a, b) =>
  !!a && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const enqueue = (event, visibilityTimeout = 0) =>
  queue.sendMessage(JSON.stringify(event), { visibilityTimeout });
const digest = (raw) => createHash('sha256').update(raw).digest('hex');
const keyOk = (k) => typeof k === 'string' && /^[a-f0-9]{64}$/.test(k);
const blob = (name) => state.getBlockBlobClient(name + '.json');
const put = (client, value, conditions, metadata) =>
  client.uploadData(Buffer.from(JSON.stringify(value)), { conditions, metadata });
async function read(client) {
  try {
    return JSON.parse((await client.downloadToBuffer()).toString());
  } catch (e) {
    if (e.statusCode === 404) return;
    throw e;
  }
}
function diagnostic(error) {
  const message = error?.message ?? '';
  return /^[a-z.\d-]+ status \d+( [A-Za-z]{1,80})?$/.test(message)
    ? message
    : String(error?.code ?? error?.name ?? 'failure').slice(0, 50);
}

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
    if (payload.repository?.id !== cfg.binding.repo) return response(403);
    const kind = req.headers.get('x-github-event');
    if (kind === 'ping') return response(200);
    if (kind === 'push' && payload.ref === 'refs/heads/main' && /^[a-f0-9]{40}$/.test(payload.after)) {
      await enqueue({ kind: 'main', digest: digest(raw) });
      return response(202);
    }
    const link = eventLink(kind, payload);
    if (!link) return response(204);
    const pointer = await read(blob('links/' + link));
    if (!keyOk(pointer?.key)) {
      const question = existsSync(manifest) && workerQuestion(kind, payload, cfg.binding);
      if (!question || !cfg.enable) return response(204);
      await enqueue({ kind: 'workerQuestion', ...question });
      return response(202);
    }
    await enqueue({ kind, key: pointer.key, digest: digest(raw) });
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
    if (
      !same(
        req.headers.get('authorization'),
        'Basic ' + Buffer.from('onehook:' + cfg.azure).toString('base64'),
      )
    )
      return response(403);
    const event = await req.json();
    const build = event.resource;
    if (
      event.eventType !== 'build.complete' ||
      ![1, 3, 4].includes(build?.definition?.id) ||
      !Number.isSafeInteger(build?.id)
    )
      return response(204);
    await enqueue({ kind: 'build', build: build.id });
    if (build.definition.id === 1) await enqueue({ kind: 'diagnosticRelease', build: build.id });
    return response(202);
  },
});

// Internal operator diagnostics only. No member, transcript, ticket contents or credentials.
const manifest = new URL('./BUILD', import.meta.url);
if (existsSync(manifest))
  app.http('publishReviewDraft', {
    route: 'review/draft',
    authLevel: 'admin',
    methods: ['POST'],
    handler: async () => {
      const cfg = await config();
      if (!cfg.enable) return response(403);
      const pr = await publishReview(cfg, JSON.parse(readFileSync(manifest, 'utf8')));
      return pr ? { jsonBody: { pr } } : response(409);
    },
  });
// Archival is operator-only. Never accept account references, labels or evidence
// from the request. A reproduced defect needs its exact passing Gamma replay.
app.http('segregateFixture', {
  route: 'review/fixture',
  methods: ['POST'],
  authLevel: 'admin',
  handler: async (req) => {
    const key = req.query.get('key');
    if (!keyOk(key) || process.env.ONEHOOK_STAGE !== 'gamma') return response(400);
    const client = blob('cases/' + key);
    const lease = client.getBlobLeaseClient();
    try {
      await lease.acquireLease(60);
      try {
        const s = await read(client);
        if (!s || s.report.key !== key) return response(409);
        const run = Number(req.query.get('run'));
        const proof =
          Number.isSafeInteger(run) && run > 0
            ? {
                run,
                current: replayIO().currentRevision,
                verify: (ticket, revision, plan) =>
                  inspectReplay(run, envelope(ticket, revision, 'verify', plan).digest),
              }
            : undefined;
        return response((await segregate(s, await readCase(s.report.ref), undefined, proof)) ? 204 : 409);
      } finally {
        await lease.releaseLease();
      }
    } catch (error) {
      return response([409, 412].includes(error.statusCode) ? 409 : 503);
    }
  },
});

app.http('inspectReview', {
  route: 'review/status',
  methods: ['GET', 'POST'],
  authLevel: 'function',
  handler: async (req) => {
    try {
      const cases = [];
      if (req.query.get('probe') === 'exercise') {
        if (req.method === 'POST') {
          const run = digest(String(Date.now()));
          await enqueue({ kind: 'exercise', run });
          return { status: 202, jsonBody: { run } };
        }
        const run = req.query.get('run');
        if (!keyOk(run)) return response(400);
        const result = await read(blob('drills/latest'));
        return result?.run === run ? { jsonBody: result } : response(404);
      }
      if (req.method === 'GET' && req.query.get('probe') === 'app') {
        return { jsonBody: await appIdentity(await config()) };
      }
      if (req.method === 'GET' && req.query.get('probe') === 'audit') {
        const key = req.query.get('key');
        if (!keyOk(key)) return response(400);
        const result = await audit(await config(), await read(blob('cases/' + key)));
        return result ? { jsonBody: result } : response(404);
      }
      if (req.method === 'GET' && req.query.get('probe') === 'replay') {
        const id = Number(req.query.get('run'));
        if (!Number.isSafeInteger(id) || id <= 0) return response(400);
        return { jsonBody: { replay: (await inspectReplay(id)) ? 'validated' : 'rejected' } };
      }
      if (req.method === 'GET' && req.query.get('probe') === 'board') {
        // Check the isolated identity on the actual private area, without creating a work item.
        const area = 'OneHook\\Mr OneHook Feedback';
        await ado('wit/wiql', 'POST', {
          query:
            "SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.AreaPath] = '" +
            area +
            "'",
        });
        await ado(
          'wit/workitems/$Issue?validateOnly=true',
          'POST',
          Object.entries({
            'System.AreaPath': area,
            'System.Title': 'Mr OneHook status probe',
            'System.State': 'To Do',
          }).map(([k, value]) => ({ op: 'add', path: '/fields/' + k, value })),
          { 'Content-Type': 'application/json-patch+json' },
        );
        return { jsonBody: { board: 'validated' } };
      }
      if (req.method === 'GET' && req.query.get('probe') === 'sweep') {
        const cursor = await read(blob('maintenance/cursor'));
        return { jsonBody: { at: cursor?.at, more: !!cursor?.next } };
      }
      const key = req.query.get('key');
      if (key && !keyOk(key)) return response(400);
      const add = async (token) => {
        const s = await read(blob('cases/' + token));
        if (!s) return;
        if (req.method === 'GET' && req.query.get('probe') === 'triage') {
          cases.push({ board: s.board, ...triage(s, await readCase(s.report.ref)) });
          return;
        }
        cases.push({
          key: token,
          board: s.board,
          pr: s.binding?.pr,
          at: s.at,
          last: s.last,
          done: !!s.done,
          finished: !!s.finished,
          scope: s.report?.scope,
          scenario: s.report?.scenario,
          action: s.report?.action,
          related: s.related,
          proof: s.proofRun,
          ...candidateStatus(s),
          validation: s.validationRun,
          baseline: s.baselineJob?.run,
          replay: s.replayJob?.run,
          release: s.release,
          head: s.head,
          merge: s.merge,
          event: s.event,
          cleanup: s.cleanup,
          mergeKind: s.mergeKind,
          reverted: s.reverted,
          checkedMain: s.checkedMain,
          nextReview: s.nextReview,
          reminder: s.reminder?.sent ? 'sent' : s.reminder?.failed ? 'failed' : undefined,
          comments: Object.keys(s.discussion ?? {}).length,
          cycle: s.investigation?.cycle,
          research: researchView(s),
          runs: s.investigation?.runs,
          attempts: s.investigation?.calls,
          tokens: s.investigation?.tokens,
          interventionEmail: s.alert?.sent
            ? 'sent'
            : s.alert?.failed
              ? 'failed'
              : s.alert
                ? 'pending'
                : undefined,
          failure: s.failure,
          denied: s.denied,
        });
      };
      if (key) {
        await add(key);
        if (req.method === 'POST' && cases.length) await enqueue({ kind: 'reconcile', key });
      } else {
        if (req.method !== 'GET') return response(400);
        const pages = state
          .listBlobsFlat({ prefix: 'cases/' })
          .byPage({ maxPageSize: 50, continuationToken: req.query.get('cursor') ?? undefined });
        const { value } = await pages.next();
        const items = value?.segment?.blobItems ?? [];
        for (let i = 0; i < items.length; i += 6)
          await Promise.all(items.slice(i, i + 6).map((x) => add(x.name.slice(6, -5))));
        return { jsonBody: { cases, cursor: value?.continuationToken } };
      }
      return { jsonBody: { cases } };
    } catch (error) {
      return { status: 503, jsonBody: { error: diagnostic(error) } };
    }
  },
});

async function locate(event, cfg) {
  if (event.kind === 'intake') {
    if (!isRef(event.ref)) throw Error('Invalid ticket');
    const c = (await readCase(event.ref))?.c;
    if (!c) return;
    const client = blob('cases/' + c.key);
    // Store only a case reference. A later occurrence always gets its own case.
    const latest = blob('occurrences/' + c.group);
    const prev = await read(latest);
    if (!prev || Date.parse(prev.at) < Date.parse(c.at)) await put(latest, { key: c.key, at: c.at });
    try {
      await put(client, initial(c, cfg), { ifNoneMatch: '*' });
    } catch (e) {
      if (![409, 412].includes(e.statusCode)) throw e;
    }
    return c.key;
  }
  if (event.kind === 'build' && Number.isSafeInteger(event.build)) {
    const direct = await read(blob('links/run-' + event.build));
    if (direct) return direct.key;
    const build = await ado('build/builds/' + event.build);
    if (build.definition.id !== 1 || !/^[a-f0-9]{40}$/.test(build.sourceVersion)) return;
    return (await read(blob('links/sha-' + build.sourceVersion)))?.key;
  }
  return event.key;
}

async function related(s) {
  if (s.head || s.resolved) return;
  const { key, group } = s.report;
  const link = blob('groups/' + group);
  try {
    await put(link, { key }, { ifNoneMatch: '*' });
    return;
  } catch (e) {
    if (![409, 412].includes(e.statusCode)) throw e;
  }
  const owner = await read(link);
  if (owner.key === key) return;
  const parent = await read(blob('cases/' + owner.key));
  if (!parent || !parent.board) throw Error('Unsettled duplicate');
  if (!parent.finished || (s.related === parent.board && parent.resolved)) return parent;
  // A fresh report after a completed fix is a potential regression, not a duplicate.
  const response = await link.download();
  const latest = JSON.parse(Buffer.concat(await Array.fromAsync(response.readableStreamBody)).toString());
  if (latest.key !== owner.key) throw Error('Owner changed');
  await put(link, { key }, { ifMatch: response.etag });
}

// A bounded metadata scan repairs missed hooks, including closed PRs. Older
// case blobs have no metadata. Read those once and migrate under the case lease.
app.timer('reviewSweep', {
  schedule: '0 */5 * * * *',
  useMonitor: true,
  handler: async () => {
    if (!(await config()).enable) return;
    const checkpoint = blob('maintenance/cursor');
    const cursor = await read(checkpoint);
    const pages = state
      .listBlobsFlat({ prefix: 'cases/', includeMetadata: true })
      .byPage({ maxPageSize: 500, continuationToken: cursor?.next || undefined });
    const { value } = await pages.next();
    const items = value?.segment?.blobItems ?? [];
    const now = Date.now();
    for (let i = 0; i < items.length; i += 8)
      await Promise.all(
        items.slice(i, i + 8).map(async (item) => {
          const key = item.name.slice(6, -5);
          if (!keyOk(key) || item.metadata?.watch === 'off' || Number(item.metadata?.due) > now) return;
          if (!item.metadata?.watch) {
            const client = blob('cases/' + key);
            const legacy = await read(client);
            if (!watched(legacy)) {
              try {
                await client.setMetadata(
                  { ...item.metadata, watch: 'off' },
                  { conditions: { ifMatch: item.properties.etag } },
                );
              } catch (e) {
                if (![409, 412].includes(e.statusCode)) throw e;
              }
              return;
            }
          }
          await enqueue({ kind: 'sweep', key });
        }),
      );
    await put(checkpoint, { next: value?.continuationToken ?? null, at: now });
  },
});

// One lease per comment. The bot marker repairs a lost reply acknowledgement.
// No comment text, case keys or credentials are stored in the receipt.
async function processWorkerQuestion(cfg, event) {
  if (
    !existsSync(manifest) ||
    !['issue', 'line'].includes(event.origin) ||
    ![event.pr, event.id].every((n) => Number.isSafeInteger(n) && n > 0)
  )
    return;
  const receipt = blob('worker-discussions/' + event.pr + '-' + event.origin + '-' + event.id);
  try {
    await put(receipt, {}, { ifNoneMatch: '*' });
  } catch (e) {
    if (![409, 412].includes(e.statusCode)) throw e;
  }
  const lease = receipt.getBlobLeaseClient();
  try {
    await lease.acquireLease(60);
  } catch (e) {
    if (e.statusCode !== 409) throw e;
    await enqueue(event, 20);
    return;
  }
  const keep = setInterval(() => lease.renewLease().catch(() => {}), 20000);
  try {
    if ((await read(receipt))?.answered) return;
    const deployed = JSON.parse(readFileSync(manifest, 'utf8'));
    if (await answerWorkerReview(cfg, deployed, event)) {
      await put(receipt, { answered: true, build: deployed.build }, { leaseId: lease.leaseId });
    }
  } finally {
    clearInterval(keep);
    await lease.releaseLease();
  }
}

app.storageQueue('processReview', {
  queueName: 'review-events',
  connection: 'Events',
  handler: async (event, context) => {
    try {
      // Delivery of an evidence alert is never authority to start an investigation.
      // Even a delayed event with a now-healthy record must stop here.
      if (event.kind === 'evidenceIncident') {
        if (!isRef(event.ref)) throw Error('Invalid ticket');
        await readCase(event.ref);
        return;
      }
      const cfg = await config();
      if (!cfg.enable) throw Error('Disabled');
      if (event.kind === 'workerQuestion') {
        await processWorkerQuestion(cfg, event);
        return;
      }
      if (event.kind === 'exercise') {
        if (keyOk(event.run)) await put(blob('drills/latest'), { run: event.run, ...(await exercise()) });
        return;
      }
      if (event.kind === 'diagnosticRelease') {
        // Notifications are wake-ups only. Check the trusted release, live
        // revision and a successful Gamma stage before scheduling a retest.
        if (!Number.isSafeInteger(event.build)) return;
        const path = 'build/builds/' + event.build;
        const build = await ado(path);
        if (
          !eligibleRelease(build, event.build) ||
          !(await ado(path + '/timeline')).records.some(
            (r) => r.type === 'Stage' && r.name === 'gamma' && r.result === 'succeeded',
          ) ||
          !(await current(build.sourceVersion))
        )
          return;
        const page = state
          .listBlobsFlat({ prefix: 'cases/', includeMetadata: true })
          .byPage({ maxPageSize: 500, continuationToken: event.cursor });
        const { value } = await page.next();
        for (const item of value?.segment?.blobItems ?? []) {
          const key = item.name.slice(6, -5);
          if (item.metadata?.recheck === 'on' && keyOk(key))
            await enqueue({ kind: 'recheck', key, revision: build.sourceVersion });
        }
        if (value?.continuationToken) await enqueue({ ...event, cursor: value.continuationToken });
        return;
      }
      if (event.kind === 'main') {
        const page = state
          .listBlobsFlat({ prefix: 'cases/', includeMetadata: true })
          .byPage({ maxPageSize: 500, continuationToken: event.cursor });
        const { value } = await page.next();
        const keys = (value?.segment?.blobItems ?? [])
          .filter((x) => x.metadata?.watch === 'on')
          .map((x) => x.name.slice(6, -5))
          .filter(keyOk);
        for (let i = 0; i < keys.length; i += 8)
          await Promise.all(
            keys.slice(i, i + 8).map((key) => enqueue({ kind: 'mainChanged', key, digest: event.digest })),
          );
        if (value?.continuationToken) await enqueue({ ...event, cursor: value.continuationToken });
        return;
      }
      const key = await locate(event, cfg);
      if (!keyOk(key)) return;
      const client = blob('cases/' + key);
      const lease = client.getBlobLeaseClient();
      try {
        await lease.acquireLease(60);
      } catch (e) {
        if (e.statusCode !== 409) throw e;
        await enqueue(event, 20);
        return;
      }
      const keep = setInterval(() => lease.renewLease().catch(() => {}), 20000);
      try {
        const s = await read(client);
        if (!s) return;
        const incoming = await readCase(s.report.ref, !s.resolved && !s.finished);
        if (incoming?.data?.closure && incoming.data.ticket?.status === 'open') {
          let gh;
          let step = 'binding';
          const persist = () =>
            put(client, s, { leaseId: lease.leaseId }, { watch: 'off', due: '0', recheck: 'off' });
          try {
            delete s.failure;
            await settle(s, incoming, {
              recheck: async (row) => {
                const latest = await readCase(s.report.ref, true);
                if (latest.etag !== row.etag) throw Error('Case changed');
              },
              github: async (...args) => {
                step = 'github';
                return (gh ??= await closureGithub(cfg, s))(...args);
              },
              board: async (next) => {
                step = 'board';
                await board(s.report, next, async () => {});
              },
              save: async () => {
                step = 'commit';
                await persist();
              },
            });
          } catch (error) {
            s.failure = 'closure ' + step + ' ' + diagnostic(error);
            await persist();
            throw error;
          }
          return;
        }
        if (s.adminClosure || incoming?.data?.evidence?.fault) return;
        if (s.resolved && s.done && incoming?.data?.evidence && !incoming.data.cleanupReady) {
          await board(s.report, s, async () => {});
          await finalizeProof(s);
        }
        if (event.kind === 'sweep' && !reviewDue(s)) return;
        if (
          event.kind === 'recheck' &&
          (!s?.finished || s.research?.outcome !== 'reproduced' || !(await current(event.revision)))
        )
          return;
        if (
          ['reconcile', 'recheck'].includes(event.kind) &&
          s?.finished &&
          (s.last === 'needs evidence' || s.research?.outcome === 'reproduced')
        )
          await revisit(s, await readCase(s.report.ref), {
            fixture: fixtureOf(s.report.ref),
            currentRevision: replayIO().currentRevision,
          });
        if (event.kind === 'reconcile' && s?.finished && ['unconfirmed', 'paused'].includes(s.last))
          refreshEvidence(s, await readCase(s.report.ref));
        if (event.kind === 'reconcile' && s?.last === 'investigate')
          reopenEvidence(s, (await readCase(s.report.ref))?.c);
        if (
          !s ||
          (s.finished &&
            !watched(s) &&
            !s.paused &&
            !['unconfirmed', 'gamma replay failed', 'manual revision needed'].includes(s.last))
        )
          return;
        const receipt = event.digest ?? (event.build && 'build-' + event.build);
        if (receipt && s.received?.includes(receipt)) return;
        const save = async () => {
          s.at = new Date().toISOString();
          await put(
            client,
            s,
            { leaseId: lease.leaseId },
            {
              watch: watched(s) ? 'on' : 'off',
              due: String(s.nextReview ?? 0),
              recheck: s.finished && s.research?.outcome === 'reproduced' && s.paused ? 'on' : 'off',
            },
          );
          for (const link of links(s)) {
            if (!s.indexed?.includes(link)) {
              await put(blob('links/' + link), { key });
              s.indexed = [...(s.indexed ?? []), link].slice(-24);
            }
          }
        };
        const c = s.report;
        const valid = async () => {
          const row = await readCase(c.ref, !s.resolved);
          return (
            (row?.c?.key === key && !row.data.closure && !row.data.evidence?.fault) ||
            !!(
              row?.data?.resolution?.operation === s.binding.operation &&
              row?.data?.ticket?.status === 'resolved'
            )
          );
        };
        try {
          s.event = event.kind;
          delete s.failure;
          delete s.denied;
          if (
            event.kind === 'reconcile' &&
            permit?.key === key &&
            (await (s.developerDiagnosis ? resumeInterrupted : acceptDiagnosis)(s, permit, {
              latest: async (ref) => (await readCase(ref))?.c,
              confirm: inspectReplay,
              live: current,
            }))
          )
            await save();
          if (
            event.kind === 'reconcile' &&
            permit?.remedy === 'release_regression' &&
            permit.key === key &&
            (await valid()) &&
            (await recoverRelease(cfg, s, permit, save))
          )
            await save();
          const previouslyDone = s.done;
          if (s.done && watched(s)) {
            await board(c, s, save);
            await maintain(cfg, s, save);
          } else
            await advance(s, {
              save,
              valid,
              evidence: () => evidence(s, save),
              ...(!fixtureOf(c.ref) && { research: () => research(s, save) }),
              guidance: async () => (await readCase(c.ref))?.data?.guidance,
              classify: (reason) => classify(s, reason, controls(s, save, modelRequest).azure),
              board: () => board(c, s, save),
              reflect: () => update(c, s),
              recurred: async () => {
                const latest = await read(blob('occurrences/' + c.group));
                return latest && latest.key !== c.key && Date.parse(latest.at) > Date.parse(c.at);
              },
              related: () => related(s),
              adapters: () => adapters(cfg, s, save),
              replayDuplicate: (parent) => replayDuplicate(s, parent, save),
              resolveDuplicate: async (proof) =>
                (await current(proof.revision)) && (await update(c, s, proof)),
            });
          if (
            s.last === 'paused' &&
            s.alert &&
            !s.alert.sent &&
            !s.alert.failed &&
            s.alert.tries < 8 &&
            (await valid())
          ) {
            try {
              await sendIntervention(cfg, s, save);
            } catch {
              context.warn('Intervention email pending');
            }
            if (!s.alert.sent && !s.alert.failed && s.alert.tries < 8)
              await enqueue({ kind: 'intervention', key }, Math.min(600, 15 * 2 ** s.alert.tries));
            else if (!s.alert.sent) context.error('Intervention notification failed');
          }
          if (s.reminder && !s.reminder.sent && !s.reminder.failed && !s.done && (await valid())) {
            const notice = { ...s, alert: s.reminder, paused: true };
            await sendIntervention(cfg, notice, save);
          }
          if (s.done && s.resolved && !previouslyDone) await finalizeProof(s);
          if (!previouslyDone && s.done && watched(s) && !s.related)
            await enqueue({ kind: 'cleanup', key }, 5);
          // Webhooks normally advance the jobs. Bound the backup poll chain
          // by job and revision so duplicate deliveries cannot fan out.
          if (s.last === 'testing hypothesis' && s.research) {
            const r = s.research;
            const pending = r.verification?.run ?? r.probe?.run ?? r.control?.run ?? 0;
            if (r.pollJob !== pending) {
              r.pollJob = pending;
              r.polls = 0;
              r.nextPoll = 0;
            }
            if (
              r.polls < 30 &&
              (Date.now() >= r.nextPoll || (event.kind === 'diagnosticPoll' && event.index === r.polls))
            ) {
              r.nextPoll = Date.now() + 60000;
              await enqueue({ kind: 'diagnosticPoll', key, index: ++r.polls }, 60);
            }
          }
          if (s.last === 'retrying')
            await enqueue(
              { kind: 'retry', key },
              s.investigation.reason === 'infrastructure' ? 15 * 2 ** s.investigation.infra : 5,
            );
          if (['PR opened', 'revision posted'].includes(s.last)) await enqueue({ kind: 'validate', key }, 5);
          if (s.last === 'email pending' && (event.retry ?? 0) < 12)
            await enqueue({ kind: 'mail', key, retry: (event.retry ?? 0) + 1 }, 20);
          schedule(s);
          if (receipt) s.received = [...(s.received ?? []), receipt].slice(-64);
          await save();
          context.log('Gamma review', s.last);
        } catch (error) {
          s.failure = diagnostic(error);
          s.denied = error.operation;
          schedule(s);
          await save();
          if (s.failure.endsWith(' status 429') && (event.throttles ?? 0) < 5) {
            const throttles = (event.throttles ?? 0) + 1;
            await enqueue({ ...event, throttles }, 30 * 2 ** throttles);
            return;
          }
          throw error;
        }
      } finally {
        clearInterval(keep);
        await lease.releaseLease();
      }
    } catch (error) {
      if (error.name === 'EvidenceIncident') return;
      context.error('Review event failed', diagnostic(error));
      throw Error('Review event failed');
    }
  },
});
