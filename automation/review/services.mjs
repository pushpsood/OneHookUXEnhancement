import { controls, classify, summary } from './investigation.mjs';
import { createHash } from 'node:crypto';
import { ManagedIdentityCredential } from '@azure/identity';
import { BlockBlobClient, ContainerClient } from '@azure/storage-blob';
import { QueueClient } from '@azure/storage-queue';
import { checksOK, deniedOperation } from './policy.mjs';
import { boards } from './board.mjs';
import { mainRevision, repository, reviewSnapshot } from './repository.mjs';
import { readReport, ticketUpdate, isRef } from './cases.mjs';
import { revise } from './revision.mjs';
import { decode } from './api-replay.mjs';
import { planFor } from './replay-plan.mjs';
import { before, verify, linked, validProof, replayTask } from './replay-gate.mjs';

const account = 'ohreviewgammaag8rob';
const repo = 'pushpsood/OneHookUXEnhancement';
const org = 'https://dev.azure.com/onehookclub/OneHook';
const pipeline = 1;
export const pins = {
  branch: 'refs/heads/codex/mr-feedback-tests',
  proof: '3cafb63d3ef8d15ad391ede7ca033e38c22d8dcd',
  replay: '5921776c0e8f3c5e1446d0d02f2e1c3155934970',
};
const vault = 'https://' + account + '.vault.azure.net';
const devops = '499b84ac-1321-427f-aa17-267ca6975798/.default';
const identity = new ManagedIdentityCredential(process.env.AzureWebJobsStorage__clientId);
export const state = new ContainerClient('https://' + account + '.blob.core.windows.net/state', identity);
export const queue = new QueueClient(
  'https://' + account + '.queue.core.windows.net/review-events',
  identity,
);
const encode = (x) => Buffer.from(JSON.stringify(x)).toString('base64url');
const sha256 = (s) => createHash('sha256').update(s).digest('base64url');

async function request(url, token, method = 'GET', body, headers = {}) {
  const res = await fetch(url, {
    method,
    redirect: 'error',
    // A deep code proposal can spend more than 45 seconds reasoning. Only
    // this offline task gets the longer deadline within the four minute function timeout.
    signal: AbortSignal.timeout(
      body?.model === 'gpt-6.3-astra' && body?.max_completion_tokens === 7200 ? 150000 : 45000,
    ),
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok || res.headers.get('link')?.includes('rel="next"')) {
    const detail = await res.json().catch(() => ({}));
    const category = /^[a-zA-Z]{1,80}$/.test(detail?.typeKey ?? '') ? ' ' + detail.typeKey : '';
    const failure = Error(new URL(url).hostname + ' status ' + res.status + category);
    failure.operation = deniedOperation(url, method, detail);
    throw failure;
  }
  return res.status === 204 ? undefined : res.json();
}
async function azure(url, scope, ...args) {
  return request(url, (await identity.getToken(scope)).token, ...args);
}
export const modelRequest = azure;
const kv = (path, ...args) =>
  azure(vault + path + '?api-version=7.4', 'https://vault.azure.net/.default', ...args);
export async function config() {
  if (process.env.ONEHOOK_STAGE !== 'gamma' || process.env.AzureWebJobsStorage__accountName !== account)
    throw Error('Wrong host');
  return JSON.parse((await kv('/secrets/review-config')).value);
}
export const ado = (path, ...args) =>
  azure(org + '/_apis/' + path + (path.includes('?') ? '&' : '?') + 'api-version=7.1', devops, ...args);

async function github(cfg, write) {
  const now = Math.floor(Date.now() / 1000);
  const unsigned =
    encode({ alg: 'RS256', typ: 'JWT' }) +
    '.' +
    encode({ iss: String(cfg.github.id), iat: now - 60, exp: now + 360 });
  const sign = await kv('/keys/github/sign', 'POST', { alg: 'RS256', value: sha256(unsigned) });
  const auth = await request(
    'https://api.github.com/app/installations/' + cfg.github.install + '/access_tokens',
    unsigned + '.' + sign.value,
    'POST',
    {
      repository_ids: [cfg.binding.repo],
      permissions: {
        checks: 'read',
        contents: write ? 'write' : 'read',
        pull_requests: write ? 'write' : 'read',
      },
    },
  );
  return (path, ...args) => request('https://api.github.com/repos/' + repo + '/' + path, auth.token, ...args);
}

export async function current(sha) {
  const r = await fetch('https://chatbot.gamma.onehook.club/health', {
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  });
  return r.ok && r.headers.get('x-onehook-revision') === sha && (await r.json()).status === 'ok';
}

async function runs(id, sha) {
  const list = await ado('build/builds?definitions=' + id + '&$top=100&queryOrder=queueTimeDescending');
  return list.value.filter(
    (x) =>
      x.sourceVersion === sha &&
      x.repository?.id === repo &&
      x.definition?.id === id &&
      !x.deleted &&
      x.reason !== 'pullRequest',
  );
}
async function passed(build, required) {
  if (!build || build.status !== 'completed' || build.result !== 'succeeded') return false;
  const { records } = await ado('build/builds/' + build.id + '/timeline');
  return required.every((name) =>
    records.some((v) => v.name === name && v.state === 'completed' && v.result === 'succeeded'),
  );
}
const trigger = (id, refName, version, templateParameters) =>
  ado('pipelines/' + id + '/runs', 'POST', {
    resources: { repositories: { self: { refName, version } } },
    templateParameters,
  });

export function ticket(b) {
  if (!/^feedback\/[\w-]{43}\/[\w-]{43}\.json$/.test(b.path) || !b.path.endsWith('/' + b.id + '.json'))
    throw Error('Invalid binding');
  return new BlockBlobClient(
    'https://onehookstorageag8rob.blob.core.windows.net/aisessions/' + b.path,
    identity,
  );
}
export const board = boards(ado);
export async function readCase(ref) {
  if (!isRef(ref)) throw Error('Invalid record');
  const blob = ticket({ path: ref, id: ref.slice(-48, -5) });
  let response;
  try {
    response = await blob.download();
  } catch (error) {
    if (error.statusCode === 404) return;
    throw error;
  }
  const data = JSON.parse(Buffer.concat(await Array.fromAsync(response.readableStreamBody)).toString('utf8'));
  const c = readReport(ref, data);
  return { blob, data, c, etag: response.etag };
}

export async function update(c, s, proof) {
  if (proof && (!validProof(s, proof) || !(await current(proof.revision)))) return false;
  const row = await readCase(c.ref);
  if (row?.data.resolution?.operation === s.binding.operation && row.data.ticket?.status === 'resolved')
    return (
      !!proof &&
      row.data.resolution.revision === proof.revision &&
      row.data.resolution.replay?.digest === proof.replay.digest
    );
  if (!row?.c || row.c.key !== c.key || !row.etag) return false;
  // An admin submitted guidance after this delivery took its snapshot.
  if (row.data.guidance?.cycle >= (s.investigation?.cycle ?? 1)) throw Error('Guidance changed');
  const data = ticketUpdate(row.data, c, s);
  delete data.guidance;
  if (proof) {
    data.ticket.status = 'resolved';
    data.ticket.review = 'Verified in gamma · Azure Boards #' + s.board;
    data.ticket.engineering.status = 'verified';
    data.resolution = {
      ...proof,
      before: s.baseline.run,
      pr: s.binding.pr,
      operation: s.binding.operation,
      actor: 'onehook-feedback-agent',
      at: new Date().toISOString(),
    };
  }
  const terminal =
    !!proof ||
    [
      'handoff',
      'investigate',
      'unconfirmed',
      'paused',
      'gamma replay failed',
      'closed',
      'blocked',
      'manual revision needed',
    ].includes(s.last);
  const due = terminal ? 0 : Date.now() + (s.last === 'waiting' ? 3600_000 : 600_000);
  await row.blob.uploadData(Buffer.from(JSON.stringify(data)), {
    conditions: { ifMatch: row.etag },
    metadata: { status: data.ticket.status, dispatch: terminal ? 'complete' : 'active', due: String(due) },
  });
  if (!proof) return true;
  const saved = (await readCase(c.ref))?.data;
  return (
    saved?.ticket.status === 'resolved' &&
    saved.resolution?.operation === s.binding.operation &&
    saved.resolution.replay?.digest === proof.replay.digest &&
    saved.resolution.revision === proof.revision
  );
}

async function notify(cfg, s, save) {
  const b = cfg.binding;
  const base = 'https://' + cfg.endpoint;
  const scope = 'https://communication.azure.com/.default';
  const status = () => azure(base + '/emails/operations/' + b.operation + '?api-version=2023-03-31', scope);
  if (!/^[a-z0-9-]+@onehook[.]club$/.test(cfg.recipient)) throw Error('Invalid alert recipient');
  if (!s.mailStarted) {
    s.mailStarted = true;
    await save();
    const text = [
      'OneHook gamma feedback #' + b.id.slice(0, 10) + ' was resolved after verification.',
      'https://github.com/' + repo + '/pull/' + b.pr,
      'Merge ' + s.merge,
      'Gamma release ' + org + '/_build/results?buildId=' + s.release,
      ...(s.replay ? ['Gamma conversation replay ' + org + '/_build/results?buildId=' + s.replay.run] : []),
      'Azure Boards #' + s.board + ' · ' + b.scenario + '. Production was untouched.',
    ].join('\n');
    await azure(
      base + '/emails:send?api-version=2023-03-31',
      scope,
      'POST',
      {
        senderAddress: cfg.sender,
        recipients: { to: [{ address: cfg.recipient }] },
        content: { subject: 'OneHook gamma feedback resolved · PR #' + b.pr, plainText: text },
      },
      { 'Operation-Id': b.operation },
    );
  }
  const op = await status();
  if (op.status === 'Failed' || op.status === 'Canceled') throw Error('Email failed');
  return op.status === 'Succeeded';
}

export async function sendIntervention(cfg, s, save, send = azure) {
  const a = s.alert;
  if (!a || a.sent || a.tries >= 8 || !s.paused) return;
  const budget = summary(s);
  const b = s.binding;
  const base = 'https://' + cfg.endpoint;
  const scope = 'https://communication.azure.com/.default';
  if (!/^[a-z0-9-]+@onehook[.]club$/.test(cfg.recipient)) throw Error('Invalid alert recipient');
  a.tries++;
  const existing = a.started;
  a.started = true;
  await save();
  const status = () => send(base + '/emails/operations/' + a.operation + '?api-version=2023-03-31', scope);
  let op;
  if (existing) {
    try {
      op = await status();
    } catch (err) {
      if (!err.message.includes(' status 404')) throw err;
    }
  }
  if (!op) {
    const plainText = [
      'OneHook gamma feedback #' + b.id.slice(0, 10) + ' needs developer investigation.',
      'Observed symptom ' + s.report.symptom + '. Expected behavior follows.',
      s.report.expected,
      'Reason ' + budget.reason + '. Cycle ' + budget.cycle + '.',
      budget.calls +
        ' model calls, ' +
        budget.tokens +
        ' measured or reserved tokens, ' +
        budget.runs +
        ' pipeline runs.',
      ...budget.history,
      'https://dev.azure.com/onehookclub/OneHook/_workitems/edit/' + s.board,
      'https://admin.onehook.club/onehook/gamma/_feedback',
      budget.canResume
        ? 'Review the evidence and submit guidance in OneHook Admin.'
        : budget.reason === 'confirmed'
          ? 'The failure reproduced in gamma. A developer must diagnose it before making a change.'
          : 'Automatic attempts are exhausted. Review the case manually.',
    ].join('\n');
    await send(
      base + '/emails:send?api-version=2023-03-31',
      scope,
      'POST',
      {
        senderAddress: cfg.sender,
        recipients: { to: [{ address: cfg.recipient }] },
        content: { subject: 'OneHook gamma · developer review needed · #' + s.board, plainText },
      },
      { 'Operation-Id': a.operation },
    );
    op = await status();
  }
  if (op.status === 'Succeeded') a.sent = true;
  if (['Failed', 'Canceled'].includes(op.status)) a.failed = true;
  await save();
}

export function replayIO(save, s) {
  const meter = s && controls(s, save, azure);
  return {
    pins,
    save,
    plan: (c) => planFor(c, meter?.azure ?? azure, s?.investigation),
    async currentRevision() {
      const r = await fetch('https://chatbot.gamma.onehook.club/health', {
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      const sha = r.headers.get('x-onehook-revision');
      if (!r.ok || !/^[a-f0-9]{40}$/.test(sha) || (await r.json()).status !== 'ok')
        throw Error('Gamma not ready');
      return sha;
    },
    launch: (params) => meter.run(() => trigger(3, pins.branch, pins.replay, params)),
    get: (id) => ado('build/builds/' + id),
    async confirmed(build, name, digest) {
      const path = 'build/builds/' + build.id;
      const { records } = await ado(path + '/timeline');
      const steps = records.filter((t) => t.type === 'Task' && t.name === name);
      if (
        steps.length !== 1 ||
        steps[0].state !== 'completed' ||
        steps[0].result !== 'succeeded' ||
        !Number.isSafeInteger(steps[0].log?.id)
      )
        return false;
      const logs = await ado(path + '/logs/' + steps[0].log.id);
      return logs.value?.some((line) => line.endsWith('Verified gamma replay ' + digest)) === true;
    },
  };
}
// Read-only diagnostics use the managed identity. A probe cannot enqueue
// a build, attach a run to a case, write a ticket or return the script.
export async function inspectReplay(id, expectedDigest) {
  const reader = replayIO();
  const b = await reader.get(id);
  if (
    b?.id !== id ||
    b.definition?.id !== 3 ||
    b.repository?.id !== repo ||
    b.sourceBranch !== pins.branch ||
    b.sourceVersion !== pins.replay ||
    b.deleted ||
    b.status !== 'completed' ||
    b.result !== 'succeeded'
  )
    return false;
  const params = b.templateParameters;
  if (expectedDigest && params?.digest !== expectedDigest) return false;
  decode(params);
  return reader.confirmed(b, replayTask, params.digest);
}
export const replayDuplicate = (s, parent, save) => linked(s, parent, replayIO(save, s));

async function failureKind(s, failed) {
  const id =
    failed === 'baseline'
      ? s.baselineJob?.run
      : failed === 'verification'
        ? s.replayJob?.run
        : failed === 'validation'
          ? s.validationRun
          : failed === 'reproduction' || failed === 'candidate'
            ? s.proofRun
            : undefined;
  if (!id) return failed;
  const path = 'build/builds/' + id;
  const records = (await ado(path + '/timeline')).records;
  const task = records.find((r) => r.type === 'Task' && r.result === 'failed');
  if (!task) return failed;
  if (/^(Checkout |Initialize job|Use Node)/.test(task.name)) return 'infrastructure';
  if (!Number.isSafeInteger(task.log?.id)) return failed;
  const log = await ado(path + '/logs/' + task.log.id);
  const transient =
    /Unexpected gamma HTTP status (?:408|429|5\d\d)$|Unhealthy gamma$|Synthetic sign-in failed$|Unable to complete authenticated gamma API replay$|npm error code (?:ECONNRESET|ETIMEDOUT|EAI_AGAIN)$/;
  return log.value?.some((line) => transient.test(line)) ? 'infrastructure' : failed;
}

// Keep the credential-bearing GitHub adapter unreachable from evidence-only runs.
export function evidence(s, save) {
  return {
    save,
    baseline: () => before(s, replayIO(save, s)),
    classify: (reason) => classify(s, reason, controls(s, save, azure).azure),
    failureKind: (failed) => failureKind(s, failed),
  };
}

export async function adapters(cfg, s, save) {
  const meter = controls(s, save, azure);
  const binding = s.binding;
  const c = s.report;
  const gh = await github({ ...cfg, binding }, cfg.enable);
  const live = async () => (await readCase(c.ref))?.c?.key === c.key;
  const snapshot = () => reviewSnapshot(gh, binding);
  const proofRunner =
    s.developerDiagnosis?.remedy === 'date_constraints'
      ? { branch: 'refs/heads/codex/feedback-diagnosis', proof: '315b52b95312fc3b794100c41bc0dd4b0fff75bd' }
      : pins;
  const prove = async (sha) => {
    const list = await runs(4, proofRunner.proof);
    const run = list.find(
      (x) =>
        !s.investigation.retryProof &&
        (!s.proofRun || s.proving !== sha || x.id === s.proofRun) &&
        x.sourceBranch === proofRunner.branch &&
        x.templateParameters?.before === binding.base &&
        x.templateParameters?.after === sha,
    );
    if (!run) {
      if (s.proving !== sha) {
        const next = await meter.run(() =>
          trigger(4, proofRunner.branch, proofRunner.proof, { before: binding.base, after: sha }),
        );
        delete s.investigation.retryProof;
        s.proving = sha;
        s.proofRun = next.id;
        await save();
      }
      return null;
    }
    if (run.status !== 'completed') return null;
    return (await passed(run, ['Prove regression before and after the proposed edit'])) && run.id;
  };
  return {
    binding,
    save,
    snapshot,
    current,
    prove,
    async failedAssertion(id) {
      const path = 'build/builds/' + id;
      const { records } = await ado(path + '/timeline');
      const step = records.find(
        (r) => r.name === 'Prove regression before and after the proposed edit' && r.result === 'failed',
      );
      if (!Number.isSafeInteger(step?.log?.id)) return false;
      const log = await ado(path + '/logs/' + step.log.id);
      // Only the fixed runner's checkpoint matters. Build text never enters the model.
      return (
        log.value?.some((line) => line.endsWith('Confirmed the failing assertion on the base commit')) ===
        true
      );
    },
    classify: (reason) => classify(s, reason, meter.azure),
    failureKind: (failed) => failureKind(s, failed),
    ...repository(gh, meter.azure, s, save, live),
    async validated(sha) {
      s.validationStatus = 'validation pending';
      const repro = await prove(sha);
      if (!repro) {
        if (repro === false) s.validationStatus = 'regression verification failed';
        return false;
      }
      s.proof = repro;
      const candidates = await runs(pipeline, sha);
      const build = candidates.find(
        (x) =>
          !s.investigation.revalidate &&
          (!s.validationRun || s.validating !== sha || x.id === s.validationRun) &&
          x.sourceBranch === 'refs/heads/' + binding.branch &&
          x.templateParameters?.release === 'validate',
      );
      if (!build) {
        if (s.validating !== sha) {
          s.validationRun = (
            await meter.run(() =>
              trigger(pipeline, 'refs/heads/' + binding.branch, sha, { release: 'validate' }),
            )
          ).id;
          delete s.investigation.revalidate;
          s.validating = sha;
          await save();
        }
        return false;
      }
      s.validationRun = build.id;
      if (
        !(await passed(build, [
          'Verify contracts, unit, integration and stress tests, package app',
          'Validate infrastructure without Azure credentials',
        ]))
      ) {
        if (build.status === 'completed') s.validationStatus = 'validation failed';
        return false;
      }
      const { check_runs } = await gh('commits/' + sha + '/check-runs?filter=latest&per_page=100');
      const trusted = check_runs.some(
        (c) =>
          c.name === 'Mr OneHook' &&
          c.app?.id === 9426 &&
          c.details_url?.endsWith('buildId=' + build.id) &&
          c.conclusion === 'success',
      );
      const ok = await checksOK(check_runs, sha, trusted, (id) =>
        gh('check-runs/' + id + '/annotations?per_page=100'),
      );
      if (!ok && check_runs.some((c) => c.status === 'completed' && c.conclusion !== 'success'))
        s.validationStatus = 'repository checks blocked';
      return ok;
    },
    async merge(sha) {
      if (!(await live()) || (await mainRevision(gh)) !== binding.base) throw Error('Stale merge');
      const result = await gh('pulls/' + binding.pr + '/merge', 'PUT', { sha, merge_method: 'merge' });
      if (!result.merged) throw Error('Merge refused');
      return result.sha;
    },
    revise: (sha, reviews) => revise({ gh, azure: meter.azure, binding, sha, reviews, save, s }),
    async released(sha) {
      const run = (await runs(pipeline, sha)).find(
        (x) => x.sourceBranch === 'refs/heads/main' && (x.templateParameters?.release ?? 'gamma') === 'gamma',
      );
      if (
        !(await passed(run, [
          'gamma',
          'Verify running revision, live API and bounded concurrency',
          'Publish After gamma test results',
        ]))
      )
        return false;
      return (await current(sha)) && run.id;
    },
    baseline: () => before(s, replayIO(save, s)),
    replay: (sha) => verify(s, sha, replayIO(save, s)),
    resolve: (proof) => update(c, s, proof),
    notify: () => notify({ ...cfg, binding }, s, save),
  };
}
