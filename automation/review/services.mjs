import { createHash } from 'node:crypto';
import { ManagedIdentityCredential } from '@azure/identity';
import { BlockBlobClient, ContainerClient } from '@azure/storage-blob';
import { QueueClient } from '@azure/storage-queue';
import { checksOK, deniedOperation } from './policy.mjs';
import { revise } from './revision.mjs';

const account = 'ohreviewgammaag8rob';
const repo = 'pushpsood/OneHookUXEnhancement';
const org = 'https://dev.azure.com/onehookclub/OneHook';
const pipeline = 1;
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
    signal: AbortSignal.timeout(45000),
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
const kv = (path, ...args) =>
  azure(vault + path + '?api-version=7.4', 'https://vault.azure.net/.default', ...args);
export async function config() {
  if (process.env.ONEHOOK_STAGE !== 'gamma' || process.env.AzureWebJobsStorage__accountName !== account)
    throw Error('Wrong host');
  return JSON.parse((await kv('/secrets/review-config')).value);
}
const ado = (path, ...args) =>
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
        pull_requests: 'read',
      },
    },
  );
  return (path, ...args) => request('https://api.github.com/repos/' + repo + '/' + path, auth.token, ...args);
}

async function current(sha) {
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

function ticket(b) {
  if (!/^feedback\/[\w-]{43}\/[\w-]{43}\.json$/.test(b.path) || !b.path.endsWith('/' + b.id + '.json'))
    throw Error('Invalid binding');
  return new BlockBlobClient(
    'https://onehookstorageag8rob.blob.core.windows.net/aisessions/' + b.path,
    identity,
  );
}
async function readCase(b) {
  const blob = ticket(b);
  const response = await blob.download();
  const data = JSON.parse(Buffer.concat(await Array.fromAsync(response.readableStreamBody)).toString('utf8'));
  if (data.ticket?.stage !== 'gamma' || data.ticket?.id !== b.id || data.pending || data.helpful !== false)
    throw Error('Binding mismatch');
  return { blob, data, etag: response.etag };
}
async function resolve(b, proof) {
  const { blob, data, etag } = await readCase(b);
  if (data.ticket.status === 'open' && etag === b.etag) {
    const resolution = {
      ...proof,
      pr: b.pr,
      actor: 'onehook-feedback-agent',
      operation: b.operation,
      at: new Date().toISOString(),
    };
    await blob.uploadData(
      Buffer.from(JSON.stringify({ ...data, ticket: { ...data.ticket, status: 'resolved' }, resolution })),
      { conditions: { ifMatch: b.etag }, metadata: { status: 'resolved', due: '0' } },
    );
  }
  const saved = (await readCase(b)).data;
  return (
    saved.ticket.status === 'resolved' &&
    saved.resolution?.operation === b.operation &&
    saved.resolution?.revision === proof.revision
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
      'Web, Android and iOS verification ' + org + '/_build/results?buildId=' + s.clients,
      'Discover kept both interests without saving preferences. Production was untouched.',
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

export async function adapters(cfg, s, save) {
  const binding = cfg.binding;
  const gh = await github(cfg, cfg.enable);
  const pull = 'pulls/' + binding.pr;
  const snapshot = async () => {
    const [pr, reviews] = await Promise.all([gh(pull), gh(pull + '/reviews?per_page=100')]);
    return { pr, reviews };
  };
  return {
    binding,
    save,
    snapshot,
    current,
    async probe() {
      const { pr } = await snapshot();
      const item = await readCase(binding);
      const build = (await runs(pipeline, s.head)).find(
        (b) =>
          b.sourceBranch === 'refs/heads/' + binding.branch && b.templateParameters?.release === 'validate',
      );
      const checks = await gh('commits/' + s.head + '/check-runs?per_page=100');
      const auth = await identity.getToken('https://communication.azure.com/.default');
      // The service long-polls a well-formed but unknown ID. Request an invalid
      // ID to check authentication without ever submitting an email.
      const mail = await fetch(
        'https://' + cfg.endpoint + '/emails/operations/probe?api-version=2023-03-31',
        {
          headers: { Authorization: 'Bearer ' + auth.token },
          redirect: 'error',
          signal: AbortSignal.timeout(8000),
        },
      );
      const mailAuth = mail.status === 400 && (await mail.json()).error?.code === 'InvalidOperationId';
      return {
        pr: pr.number,
        caseReady: item.data.ticket.status === 'open' && item.etag === binding.etag,
        azure: build?.result,
        checks: checks.total_count,
        enabled: cfg.enable,
        mailAuth,
      };
    },
    async validated(sha) {
      const candidates = await runs(pipeline, sha);
      const build = candidates.find(
        (x) =>
          x.sourceBranch === 'refs/heads/' + binding.branch && x.templateParameters?.release === 'validate',
      );
      if (!build) {
        if (s.validating !== sha) {
          await trigger(pipeline, 'refs/heads/' + binding.branch, sha, { release: 'validate' });
          s.validating = sha;
          await save();
        }
        return false;
      }
      if (
        !(await passed(build, [
          'Verify contracts, unit, integration and stress tests, package app',
          'Validate infrastructure without Azure credentials',
        ]))
      )
        return false;
      const { check_runs } = await gh('commits/' + sha + '/check-runs?filter=latest&per_page=100');
      const trusted = check_runs.some(
        (c) =>
          c.name === 'Mr OneHook' &&
          c.app?.id === 9426 &&
          c.details_url?.endsWith('buildId=' + build.id) &&
          c.conclusion === 'success',
      );
      return checksOK(check_runs, sha, trusted, (id) => gh('check-runs/' + id + '/annotations?per_page=100'));
    },
    async merge(sha) {
      const result = await gh(pull + '/merge', 'PUT', { sha, merge_method: 'merge' });
      if (!result.merged) throw Error('Merge refused');
      return result.sha;
    },
    revise: (sha, reviews) => revise({ gh, azure, binding, sha, reviews, save, s }),
    async released(sha) {
      const run = (await runs(pipeline, sha)).find(
        (x) => x.sourceBranch === 'refs/heads/main' && (x.templateParameters?.release ?? 'gamma') === 'gamma',
      );
      if (
        !(await passed(run, [
          'gamma',
          'Verify running revision, live API and bounded concurrency',
          'Re-run unit, integration, stress and browser suites against the release',
        ]))
      )
        return false;
      return (await current(sha)) && run.id;
    },
    async clients(sha) {
      const c = cfg.clients;
      if (!c) return false;
      const build = (await runs(c.id, c.sha)).find(
        (x) => x.sourceBranch === c.branch && x.templateParameters?.revision === sha,
      );
      if (!build) {
        if (s.testing !== sha) {
          await trigger(c.id, c.branch, c.sha, { revision: sha });
          s.testing = sha;
          await save();
        }
        return false;
      }
      return (
        (await passed(
          build,
          ['Web', 'Android', 'iOS'].map((x) => 'Verify ' + x + ' Discover refinement'),
        )) && build.id
      );
    },
    resolve: (proof) => resolve(binding, proof),
    notify: () => notify(cfg, s, save),
  };
}
