export const workers = ['media', 'erasure', 'handover', 'renewals'] as const;
export type WorkerRole = typeof workers[number];

function requireGamma(env: NodeJS.ProcessEnv) {
  if (env.ONEHOOK_STAGE !== 'gamma' || env.AZURE_STORAGE_ACCOUNT !== 'onehookstorageag8rob' ||
      env.AZURE_SESSION_CONTAINER !== 'aisessions') throw Error('Isolated compute requires gamma storage');
  if (env.MR_ONEHOOK_PRO_PAYMENT_PROVIDER && env.MR_ONEHOOK_PRO_PAYMENT_PROVIDER !== 'fake')
    throw Error('Isolated compute cannot process real payments');
}

export function httpMode(env: NodeJS.ProcessEnv) {
  // Existing App Service containers have no role. Leave their behavior unchanged.
  if (env.ONEHOOK_COMPUTE_ROLE === undefined) return 'combined';
  requireGamma(env);
  if (env.ONEHOOK_COMPUTE_ROLE !== 'api') throw Error('A job cannot start the HTTP listener');
  return 'api';
}

export function workerRole(env: NodeJS.ProcessEnv): WorkerRole {
  requireGamma(env);
  const role = workers.find(name => name === env.ONEHOOK_COMPUTE_ROLE);
  if (!role) throw Error('Expected an isolated job');
  if (role !== 'media' && (!env.ONEHOOK_DATA_API_AWS_ROLE_ARN?.match(/^arn:aws:iam::\d{12}:role\/OneHook-MrOneHook-gamma-Role$/) ||
      !env.ONEHOOK_DATA_API_AWS_WEB_IDENTITY_AUDIENCE)) throw Error('Gamma federation required');
  return role;
}

// Each scheduled execution drains a bounded number of batches then exits. SQS owns retries and DLQ.
export async function drainBatches(poll: () => Promise<readonly string[]>, stopped: () => boolean) {
  let handled = 0;
  for (let i = 0; i < 8 && !stopped(); i++) {
    const results = await poll();
    if (!results.length) break;
    if (results.includes('failed') || results.includes('malformed')) throw Error('Unsettled queue delivery');
    handled += results.length;
  }
  return handled;
}
