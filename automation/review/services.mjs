import { requireEvidence, reportLoss, incidentMail, legacyPraise } from './integrity.mjs';
import { submitFeedbackMerge } from './feedback-merge.mjs';
import {
  historicalProof,
  runnerFor,
  retryRelease,
  candidateParams,
  proveCandidate,
  proved,
  publishRevision,
  checkCandidate,
} from './candidate-proof.mjs';
import { answerQuestion, testEvidence } from './worker-review.mjs';
import { intent, explainPatch } from './discussion.mjs';
import {
  approved,
  branchHead,
  cleanup,
  compareDelete,
  detectRevert,
  enrich,
  identity as boundPR,
  mergedTree,
  ownedBranch,
} from './lifecycle.mjs';
import { controls, classify, summary, reserveCapacity } from './investigation.mjs';
import { createHash } from 'node:crypto';
import { ManagedIdentityCredential } from '@azure/identity';
import { BlockBlobClient, ContainerClient } from '@azure/storage-blob';
import { QueueClient } from '@azure/storage-queue';
import { checksOK, deniedOperation, editable } from './policy.mjs';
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
  const more = res.headers.get('link')?.includes('rel="next"');
  const paged =
    method === 'GET' &&
    url.startsWith('https://api.github.com/repos/' + repo + '/') &&
    /\/(?:collaborators|(?:pulls|issues)\/\d+\/(?:reviews|comments))\?per_page=100(?:&page=\d+)?$/.test(url);
  if (more && paged && res.ok) {
    const next = new URL(url);
    const page = Number(next.searchParams.get('page') ?? 1);
    if (page >= 5) throw Error('Discussion limit exceeded');
    next.searchParams.set('page', String(page + 1));
    return [...(await res.json()), ...(await request(next.href, token))];
  }
  if (!res.ok || more) {
    const detail = await res.json().catch(() => ({}));
    const category = /^[a-zA-Z]{1,80}$/.test(detail?.typeKey ?? '') ? ' ' + detail.typeKey : '';
    const failure = Error(new URL(url).hostname + ' status ' + res.status + category);
    failure.statusCode = res.status;
    const retryAfter = Number(res.headers.get('retry-after'));
    if (Number.isFinite(retryAfter) && retryAfter > 0) failure.retryAfterMs = retryAfter * 1000;
    failure.operation = deniedOperation(url, method, detail);
    throw failure;
  }
  return res.status === 204 ? undefined : res.json();
}
async function azure(url, scope, ...args) {
  return request(url, (await identity.getToken(scope)).token, ...args);
}
export async function modelRequest(url, scope, method, body) {
  await reserveCapacity(state.getBlockBlobClient('maintenance/model-reservations.json'), body);
  return azure(url, scope, method, body);
}
const kv = (path, ...args) =>
  azure(vault + path + '?api-version=7.4', 'https://vault.azure.net/.default', ...args);
export async function config() {
  if (process.env.ONEHOOK_STAGE !== 'gamma' || process.env.AzureWebJobsStorage__accountName !== account)
    throw Error('Wrong host');
  return JSON.parse((await kv('/secrets/review-config')).value);
}
export const ado = (path, ...args) =>
  azure(org + '/_apis/' + path + (path.includes('?') ? '&' : '?') + 'api-version=7.1', devops, ...args);

async function appJwt(cfg) {
  const now = Math.floor(Date.now() / 1000);
  const unsigned =
    encode({ alg: 'RS256', typ: 'JWT' }) +
    '.' +
    encode({ iss: String(cfg.github.id), iat: now - 60, exp: now + 360 });
  const sign = await kv('/keys/github/sign', 'POST', { alg: 'RS256', value: sha256(unsigned) });
  return unsigned + '.' + sign.value;
}

// Public identifiers only. The app signs in using its non-exportable vault key.
export async function appIdentity(cfg) {
  const app = await request('https://api.github.com/app', await appJwt(cfg));
  if (app.slug !== 'onehook-feedback-agent' || app.owner?.id !== 48652538 || !Number.isSafeInteger(app.id))
    throw Error('Unexpected GitHub App');
  return { app: app.id, slug: app.slug, repo: cfg.binding.repo, bot: cfg.binding.bot };
}

async function github(cfg, write) {
  const auth = await request(
    'https://api.github.com/app/installations/' + cfg.github.install + '/access_tokens',
    await appJwt(cfg),
    'POST',
    {
      repository_ids: [cfg.binding.repo],
      permissions: {
        checks: 'read',
        contents: write === true ? 'write' : 'read',
        pull_requests: write ? 'write' : 'read',
      },
    },
  );
  const gh = (path, ...args) =>
    request('https://api.github.com/repos/' + repo + '/' + path, auth.token, ...args);
  if (write === true) gh.remove = (branch, head) => compareDelete(auth.token, branch, head);
  return gh;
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
async function evidenceAlert(operation, defer) {
  const slot = state.getBlockBlobClient('maintenance/incident-mail/' + operation + '.json');
  const configForMail = async () => 'https://' + (await config()).endpoint;
  const scope = 'https://communication.azure.com/.default';
  return incidentMail(
    slot,
    async () => {
      const cfg = await config();
      const base = 'https://' + cfg.endpoint;
      const receipt = await azure(
        base + '/emails:send?api-version=2023-03-31',
        'https://communication.azure.com/.default',
        'POST',
        {
          senderAddress: cfg.sender,
          recipients: { to: [{ address: 'azure@onehook.club' }] },
          content: {
            subject: 'Critical | Gamma feedback evidence unavailable',
            plainText:
              'Investigation and closure are blocked. Check the Gamma feedback desk and storage audit logs. No evidence was reconstructed.',
          },
        },
        { 'Operation-Id': operation },
      );
      return receipt.status;
    },
    async () => {
      const op = await azure(
        (await configForMail()) + '/emails/operations/' + operation + '?api-version=2023-03-31',
        scope,
      );
      return op.status;
    },
    Date.now(),
    defer,
  );
}
export async function readCase(ref, expectedOpen = false) {
  if (!isRef(ref)) throw Error('Invalid record');
  const blob = ticket({ path: ref, id: ref.slice(-48, -5) });
  let response;
  try {
    response = await blob.download();
  } catch (error) {
    if (error.statusCode !== 404) throw error;
    if (!expectedOpen) return;
    await reportLoss(ref, undefined, 'missing', evidenceAlert);
    await requireEvidence(undefined);
  }
  const data = JSON.parse(Buffer.concat(await Array.fromAsync(response.readableStreamBody)).toString('utf8'));
  const row = {
    blob,
    data,
    etag: response.etag,
    loadEvidence: async (revision, role) =>
      (
        await new BlockBlobClient(
          blob.url + '.evidence/' + revision + '/' + role,
          identity,
        ).downloadToBuffer()
      ).toString(),
    reportIncident: (code) => reportLoss(ref, row, code, evidenceAlert),
  };
  if (legacyPraise(data)) return { ...row, c: undefined };
  if (data.incident && !data.incident.notified) await row.reportIncident(data.incident.code);
  if (
    data.incident ||
    data.ticket?.status === 'open' ||
    (data.resolution && data.evidence && !data.cleanupReady && data.ticket?.status === 'resolved')
  )
    await requireEvidence(row);
  return { ...row, c: readReport(ref, data) };
}

export async function closureGithub(cfg, s) {
  if (!cfg.enable || s.binding.bot !== cfg.binding.bot || s.binding.repo !== cfg.binding.repo)
    throw Error('Binding mismatch');
  return github(cfg, 'pull_requests');
}

export async function finalizeProof(s) {
  const row = await readCase(s.report.ref);
  if (!row?.data.evidence || row.data.cleanupReady || row.data.closure || row.data.evidence.fault) return;
  const item = await ado('wit/workitems/' + s.board);
  if (
    row.data.ticket?.status !== 'resolved' ||
    row.data.resolution?.operation !== s.binding.operation ||
    item.fields['System.State'] !== 'Done' ||
    item.fields['System.AreaPath'] !== 'OneHook\\Mr OneHook Feedback' ||
    !item.fields['System.Title'].includes('MR-' + s.report.key.slice(0, 20))
  )
    throw Error('Closure verification pending');
  await row.blob.uploadData(Buffer.from(JSON.stringify({ ...row.data, cleanupReady: true })), {
    conditions: { ifMatch: row.etag },
    metadata: { status: 'resolved', dispatch: 'complete', due: '0', cleanup: 'pending' },
  });
}

export async function update(c, s, proof) {
  if (proof && (!validProof(s, proof) || !(await current(proof.revision)))) return false;
  const row = await readCase(c.ref, true);
  if (row?.data.resolution?.operation === s.binding.operation && row.data.ticket?.status === 'resolved')
    return (
      !!proof &&
      row.data.resolution.revision === proof.revision &&
      row.data.resolution.replay?.digest === proof.replay.digest
    );
  if (row?.data.closure || row?.data.evidence?.fault) throw Error('Case changed');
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
    !!s.binding.pr ||
    !!proof ||
    [
      'handoff',
      'needs evidence',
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
  if (s.mailStarted) {
    try {
      const op = await status();
      if (['Failed', 'Canceled'].includes(op.status)) throw Error('Email failed');
      return op.status === 'Succeeded';
    } catch (e) {
      if (!e.message.includes(' status 404')) throw e;
    }
  }
  {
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
      ...(a === s.reminder
        ? [
            'PR #' + b.pr + ' needs attention. Current status is ' + s.last + '.',
            'https://github.com/' + repo + '/pull/' + b.pr,
          ]
        : ['Reason ' + budget.reason + '. Cycle ' + budget.cycle + '.']),
      budget.calls +
        ' model calls, ' +
        budget.tokens +
        ' measured or reserved tokens, ' +
        budget.runs +
        ' pipeline runs.',
      ...budget.history,
      'https://dev.azure.com/onehookclub/OneHook/_workitems/edit/' + s.board,
      'https://admin.onehook.club/onehook/gamma/_feedback',
      a === s.reminder
        ? 'Review the PR and its evidence. This alert cannot grant merge approval.'
        : budget.canResume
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
  const meter = s && controls(s, save, modelRequest);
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
export function research(s, save) {
  return {
    ...replayIO(save, s),
    azure: controls(s, save, modelRequest).azure,
    async satisfied(build, name) {
      const path = 'build/builds/' + build.id;
      const { records } = await ado(path + '/timeline');
      const steps = records.filter((t) => t.type === 'Task' && t.name === name);
      if (
        steps.length !== 1 ||
        steps[0].state !== 'completed' ||
        steps[0].result !== 'failed' ||
        !Number.isSafeInteger(steps[0].log?.id)
      )
        return false;
      const log = await ado(path + '/logs/' + steps[0].log.id);
      // The pinned runner emits this only after all assertions, history,
      // cleanup and the final revision check passed.
      return log.value?.some((line) => line.endsWith('Defect not reproduced')) === true;
    },
    transient: async (run) => (await failureKind({ baselineJob: { run } }, 'baseline')) === 'infrastructure',
  };
}
export function evidence(s, save) {
  return {
    save,
    baseline: () => before(s, replayIO(save, s)),
    classify: (reason) => classify(s, reason, controls(s, save, modelRequest).azure),
    failureKind: (failed) => failureKind(s, failed),
  };
}

export async function adapters(cfg, s, save) {
  const meter = controls(s, save, modelRequest);
  const binding = s.binding;
  const c = s.report;

  const live = async () => {
    const row = await readCase(c.ref, true);
    return row?.c?.key === c.key && !row.data.closure && !row.data.evidence?.fault;
  };
  if (
    binding.repo !== cfg.binding.repo ||
    binding.bot !== cfg.binding.bot ||
    !ownedBranch(binding.branch, c.key)
  )
    throw Error('Binding mismatch');
  if (s.resolved && !(cfg.enable === false && s.done))
    return { save, notify: () => notify({ ...cfg, binding }, s, save) };
  const gh = await github({ ...cfg, binding }, cfg.enable);
  binding.reviewers = cfg.binding.reviewers;
  const snapshot = async () => enrich(gh, binding, await reviewSnapshot(gh, binding));
  const writable = async () => {
    const pr = await gh('pulls/' + binding.pr);
    return boundPR(s, pr) && pr.head.sha === s.head && !pr.merged && (await live());
  };
  const green = async (sha, build) => {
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
  };
  const prove = (head, base = binding.base) =>
    proveCandidate(s, head, base, {
      read: ado,
      save,
      launch: (runner, params) => meter.run(() => trigger(4, runner.branch, runner.sha, params)),
    });
  const repoOps = repository(gh, meter.azure, s, save, live);
  const stage = (base, request, create) =>
    publishRevision(s, base, request, create, {
      save,
      prove,
      async current(from, target) {
        const view = await snapshot();
        const { pr, ref, events } = view;
        if (
          !boundPR(s, pr) ||
          pr.state !== 'open' ||
          pr.merged ||
          pr.draft ||
          pr.head.sha !== from ||
          ref !== from ||
          pr.base.sha !== target ||
          s.hold ||
          s.abandoned ||
          s.paused
        )
          return false;
        if (events.some((e) => s.discussion?.[e.id]?.token !== e.token)) return false;
        if (s.pendingComments?.some((token) => !events.some((e) => e.token === token))) return false;
        return live();
      },
      publish: (sha) => gh('git/refs/heads/' + binding.branch, 'PATCH', { sha, force: false }),
    });
  return {
    binding,
    save,
    snapshot,
    intent: (body) => intent(meter.azure, body),
    async answer(body) {
      const diff = await gh('compare/' + binding.base + '...' + s.head);
      return explainPatch(
        meter.azure,
        body,
        (diff.files ?? []).filter((f) => editable.includes(f.filename) && f.status === 'modified'),
      );
    },
    async reply(body) {
      if (!(await live())) throw Error('Case changed');
      return gh('issues/' + binding.pr + '/comments', 'POST', { body });
    },
    async changePR(state) {
      if (!['closed', 'open'].includes(state) || !(await writable())) throw Error('Stale PR');
      return gh('pulls/' + binding.pr, 'PATCH', { state });
    },
    mergeFeedback:
      cfg.enable === true ? (view) => submitFeedbackMerge(s, view, { gh, live, save }) : undefined,
    async mergedEvidence(revision) {
      if (!s.proof || !s.validationRun || s.proving !== s.head || s.validating !== s.head) return false;
      const [proof, validation] = await Promise.all(
        [s.proof, s.validationRun].map((id) => ado('build/builds/' + id)),
      );
      const ok = (build, id, version, ref) =>
        build.repository?.id === repo &&
        build.definition?.id === id &&
        !build.deleted &&
        build.reason !== 'pullRequest' &&
        build.sourceVersion === version &&
        build.sourceBranch === ref;
      if (
        !(historicalProof(s, cfg.enable)
          ? ok(
              proof,
              4,
              s.developerDiagnosis?.remedy === 'date_constraints'
                ? '315b52b95312fc3b794100c41bc0dd4b0fff75bd'
                : pins.proof,
              s.developerDiagnosis?.remedy === 'date_constraints'
                ? 'refs/heads/codex/feedback-diagnosis'
                : pins.branch,
            ) &&
            proof.templateParameters?.before === binding.base &&
            proof.templateParameters?.after === s.head
          : proved(s, s.head) &&
            s.proof === s.proofRun &&
            (await checkCandidate(
              proof,
              s.proof,
              candidateParams(s, s.head),
              s.plan.turns.length,
              ado,
              runnerFor(s),
            ))) ||
        !ok(validation, 1, s.head, 'refs/heads/' + binding.branch) ||
        validation.templateParameters?.release !== 'validate'
      )
        return false;
      return (
        (await passed(proof, ['Prove regression before and after the proposed edit'])) &&
        (await passed(validation, [
          'Verify contracts, unit, integration and stress tests, package app',
          'Validate infrastructure without Azure credentials',
        ])) &&
        (await green(s.head, validation)) &&
        (await mergedTree(gh, s, revision))
      );
    },
    current,
    prove,
    async failedAssertion(id) {
      const path = 'build/builds/' + id;
      const { records } = await ado(path + '/timeline');
      const step = records.find(
        (r) =>
          r.name === 'Prove regression before and after the proposed edit' &&
          ['failed', 'succeeded'].includes(r.result),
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
    ...repoOps,
    refresh: (sha, base) => stage(base, 'refresh', () => repoOps.refresh(sha, base)),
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
      s.validating = sha;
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
      return green(sha, build);
    },
    revise: (sha, reviews) =>
      stage(binding.base, sha256(JSON.stringify(reviews)), () =>
        revise({ gh, azure: meter.azure, binding, sha, reviews, s, allowed: writable }),
      ),
    async released(sha) {
      delete s.releaseStatus;
      const run = (await runs(pipeline, sha)).find(
        (x) => x.sourceBranch === 'refs/heads/main' && (x.templateParameters?.release ?? 'gamma') === 'gamma',
      );
      if (run?.status === 'completed' && run.result !== 'succeeded')
        s.releaseStatus = 'gamma deployment failed';
      if (
        !(await passed(run, [
          'gamma',
          'Verify running revision, live API and bounded concurrency',
          'Publish After gamma test results',
        ]))
      )
        return false;
      if (!(await current(sha))) {
        s.releaseStatus = 'gamma revision changed';
        return false;
      }
      return run.id;
    },
    baseline: () => before(s, replayIO(save, s)),
    replay: (sha) => verify(s, sha, replayIO(save, s)),
    resolve: (proof) => update(c, s, proof),
    notify: () => notify({ ...cfg, binding }, s, save),
  };
}

// Keep the original resolution as evidence. Only reopen the record that this
// exact operation closed. A replacement rating always belongs to its own case.
export async function reopenReverted(s, revision, read = readCase) {
  const c = s.report;
  const row = await read(c.ref);
  const d = row?.data;
  if (
    !row?.etag ||
    d?.ticket?.stage !== 'gamma' ||
    d.ticket.source !== 'Mr OneHook' ||
    d.ticket.engineering?.caseKey !== c.key
  )
    return false;
  if (
    d.previousResolution?.operation === s.binding.operation &&
    d.ticket.status === 'open' &&
    d.ticket.engineering.status === 'fix reverted'
  )
    return true;
  if (
    d.ticket.status !== 'resolved' ||
    d.resolution?.operation !== s.binding.operation ||
    d.resolution.revision !== s.merge ||
    d.resolution.replay?.digest !== s.replay?.digest
  )
    return false;
  const data = ticketUpdate(d, c, { ...s, last: 'fix reverted', resolved: false });
  data.previousResolution = { ...data.resolution, revertedAt: revision };
  delete data.resolution;
  data.ticket.status = 'open';
  data.ticket.prompt =
    'The changed source files were restored to their pre-fix versions. Investigate the regression and request fresh approval for any new fix.';
  await row.blob.uploadData(Buffer.from(JSON.stringify(data)), {
    conditions: { ifMatch: row.etag },
    metadata: { status: 'open', dispatch: 'complete', due: '0' },
  });
  return true;
}

export async function maintain(cfg, s, save) {
  if (
    !s.done ||
    !s.resolved ||
    !s.merge ||
    !ownedBranch(s.binding.branch, s.report.key) ||
    s.binding.repo !== cfg.binding.repo ||
    s.binding.bot !== cfg.binding.bot
  )
    return;
  const gh = await github(cfg, cfg.enable);
  s.binding.reviewers = cfg.binding.reviewers;
  const main = await mainRevision(gh);
  if (main !== s.checkedMain) {
    if (await detectRevert(s, main, (x) => gh('git/trees/' + x + '?recursive=1'))) {
      if ((await mainRevision(gh)) !== main) return;
      if (await reopenReverted(s, main)) {
        s.last = 'fix reverted';
        s.resolved = false;
        s.done = false;
        s.reverted = main;
        await board(s.report, s, save);
        await save();
      }
      return;
    }
    s.checkedMain = main;
  }
  if (!s.related && !['deleted', 'absent'].includes(s.cleanup)) {
    const result = await cleanup(s, {
      snapshot: (binding) => reviewSnapshot(gh, binding),
      priorTree: (prior) => mergedTree(gh, prior, prior.merge),
      branch: (b) => branchHead(gh, b),
      async dependents(b) {
        const list = await Promise.all(
          ['head=pushpsood:' + b, 'base=' + b].map((q) => gh('pulls?state=open&' + q + '&per_page=100')),
        );
        return list.some((x) => x.length);
      },
      async verified() {
        if (!validProof(s, { release: s.release, replay: s.replay, revision: s.merge })) return false;
        const row = await readCase(s.report.ref);
        const d = row?.data;
        if (
          d?.ticket?.status !== 'resolved' ||
          d.resolution?.operation !== s.binding.operation ||
          d.resolution.revision !== s.merge ||
          d.resolution.replay?.digest !== s.replay.digest
        )
          return false;
        const item = await ado('wit/workitems/' + s.board);
        return (
          item.fields['System.State'] === 'Done' &&
          item.fields['System.AreaPath'] === 'OneHook\\Mr OneHook Feedback' &&
          item.fields['System.Title'].includes('MR-' + s.report.key.slice(0, 20)) &&
          (await mergedTree(gh, s, s.merge))
        );
      },
      remove: gh.remove,
    });
    if (result) s.cleanup = result;
  }
  await save();
}

// Read-only cross-check of a historical approval and the exact deployed proof.
// No case writes, model calls, PR comments or build triggers.
export async function audit(cfg, s) {
  if (
    !s?.done ||
    !s.resolved ||
    s.related ||
    s.binding.repo !== cfg.binding.repo ||
    s.binding.bot !== cfg.binding.bot ||
    !ownedBranch(s.binding.branch, s.report.key)
  )
    return;
  const gh = await github(cfg, false);
  const b = { ...s.binding, reviewers: cfg.binding.reviewers };
  const view = await enrich(gh, b, await reviewSnapshot(gh, b));

  const revision = s.merge;
  const evidence = await adapters({ ...cfg, enable: false }, { ...s, binding: b }, async () => {
    throw Error('Read only');
  });
  return {
    validation: await evidence.mergedEvidence(revision),
    pr: b.pr,
    approval: approved({ ...s, binding: b }, view) && view.pr.merge_commit_sha === revision,
    mergedBy: view.pr.merged_by?.type === 'User' ? 'human' : 'app',
    exactChange: await mergedTree(gh, s, revision),
    proof: validProof(s, { revision, release: s.release, replay: s.replay }),
    replay: await inspectReplay(s.replay.run, s.replay.digest),
    branchPresent: !!(await branchHead(gh, b.branch)),
    discussionRead: Array.isArray(view.events),
  };
}

// An operator may publish the deployed automation package for human review.
// This route can only open a draft for a verified, automation-only commit.
// It cannot choose a caller-supplied ref, edit contents, approve or merge.
async function workerPackage(cfg, manifest) {
  const { build, sha } = manifest;
  if (!Number.isSafeInteger(build) || !/^([0-9a-f]{40})$/.test(sha)) throw Error('Invalid manifest');
  const run = await ado('build/builds/' + build);
  if (
    run.definition?.id !== 4 ||
    run.sourceVersion !== sha ||
    run.repository?.id !== repo ||
    run.status !== 'completed' ||
    run.result !== 'succeeded' ||
    run.deleted ||
    !/^refs\/heads\/codex\/feedback-[a-z0-9-]+$/.test(run.sourceBranch)
  )
    throw Error('Invalid verification');
  const branch = run.sourceBranch.slice(11);
  const gh = await github(cfg, 'review');
  const base = await mainRevision(gh);
  const ref = await gh('git/ref/heads/' + branch);
  const comparison = await gh('compare/' + base + '...' + sha);
  if (
    ref.object?.sha !== sha ||
    comparison.status !== 'ahead' ||
    !comparison.files?.length ||
    comparison.files.length >= 300 ||
    !comparison.files.every((x) =>
      [x.filename, x.previous_filename ?? x.filename].every((path) => path.startsWith('automation/review/')),
    )
  )
    throw Error('Unverified scope');
  return { gh, branch, sha, build, binding: cfg.binding };
}

export async function answerWorkerReview(cfg, manifest, event) {
  const worker = await workerPackage(cfg, manifest);
  const { gh, build } = worker;
  const pull = 'pulls/' + event.pr;
  const messages = event.origin === 'line' ? pull : 'issues/' + event.pr;
  return answerQuestion(worker, event, {
    pull: () => gh(pull),
    comments: () => gh(messages + '/comments?per_page=100'),
    async read(path, ref) {
      const file = await gh('contents/' + path + '?ref=' + ref);
      if (file.type === 'file' && file.encoding === 'base64' && file.size <= 150000)
        return Buffer.from(file.content, 'base64').toString('utf8');
    },
    async evidence() {
      const path = 'build/builds/' + build;
      const { records } = await ado(path + '/timeline');
      const tasks = records.filter(
        (t) =>
          t.type === 'Task' &&
          t.name === 'Verify event handling, package the Function and compile both templates',
      );
      if (
        tasks.length !== 1 ||
        tasks[0].state !== 'completed' ||
        tasks[0].result !== 'succeeded' ||
        !Number.isSafeInteger(tasks[0].log?.id)
      )
        return;
      const log = await ado(path + '/logs/' + tasks[0].log.id);
      return testEvidence(log.value);
    },
    post: (route, body) => gh(route, 'POST', { body }),
  });
}

export async function publishReview(cfg, manifest) {
  const { gh, branch, build } = await workerPackage(cfg, manifest);
  const existing = await gh('pulls?head=pushpsood:' + branch + '&state=all&base=main&per_page=100');
  if (existing.length)
    return existing.length === 1 && existing[0].user?.id === cfg.binding.bot ? existing[0].number : null;
  const pr = await gh('pulls', 'POST', {
    title: 'Merge approved Mr OneHook feedback fixes after Azure verification',
    head: branch,
    base: 'main',
    draft: true,
    body: [
      'Allows the feedback app to merge an active ticket fix once an authorized human approves the exact commit. Drafts, unrelated PRs and other authors keep their existing workflow.',
      'Includes the replay gate from #24. The worker verifies the conversation, validation, live ticket, branch and review before requesting a merge. It verifies the deployed revision and replays the conversation again before resolving the ticket.',
      'Azure validation and package build [#' +
        build +
        '](' +
        org +
        '/_build/results?buildId=' +
        build +
        ').',
      'No member credentials are given to candidate code. A missing external dependency blocks publication.',
    ].join('\n\n'),
  });
  return pr.number;
}

// No user-supplied code or prompts here. A deployment operator can identify an
// already committed correction on an owned branch after a real release failure.
export async function recoverRelease(cfg, s, permit, save) {
  return retryRelease(s, permit, {
    async check(branch) {
      if (!cfg.enable || !(await current(s.merge))) return false;
      const io = await adapters(cfg, s, save);
      const view = await io.snapshot();
      if (!approved(s, view) || view.pr.merge_commit_sha !== s.merge || !(await io.mergedEvidence(s.merge)))
        return false;
      const run = await ado('build/builds/' + permit.release);
      if (
        run.deleted ||
        run.repository?.id !== repo ||
        run.definition?.id !== pipeline ||
        run.sourceBranch !== 'refs/heads/main' ||
        run.sourceVersion !== s.merge ||
        run.result !== 'failed' ||
        run.templateParameters?.release !== 'gamma' ||
        run.status !== 'completed'
      )
        return false;
      const timeline = await ado('build/builds/' + permit.release + '/timeline');
      if (
        !timeline.records.some(
          (t) =>
            t.name === 'Verify running revision, live API and bounded concurrency' && t.result === 'failed',
        )
      )
        return false;
      const gh = await github(cfg, false);
      if ((await mainRevision(gh)) !== s.merge || (await branchHead(gh, branch)) !== permit.head)
        return false;
      const compare = await gh('compare/' + s.merge + '...' + permit.head);
      const test = 'backend/src/__tests__/feedback_' + s.report.key.slice(0, 20) + '_followup.test.ts';
      if (
        compare.status !== 'ahead' ||
        compare.ahead_by !== 1 ||
        compare.merge_base_commit?.sha !== s.merge ||
        !compare.files?.some((f) => f.filename === test && f.status === 'added') ||
        compare.files.length < 2 ||
        compare.files.length > 6 ||
        !compare.files.every(
          (f) => f.filename === test || (f.status === 'modified' && editable.includes(f.filename)),
        )
      )
        return false;
      return !(await gh('pulls?state=all&head=pushpsood:' + branch + '&base=main')).length;
    },
  });
}
