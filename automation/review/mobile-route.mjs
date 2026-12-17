import { pathToFileURL } from 'node:url';

export function available(agent) {
  const caps = agent?.systemCapabilities;
  return (
    agent?.id === 25 &&
    agent.name === 'OneHook-Mac-Gamma' &&
    agent.status === 'online' &&
    agent.enabled === true &&
    !agent.assignedRequest &&
    caps?.OH_GAMMA_MOBILE === '1' &&
    caps['Agent.OS'] === 'Darwin' &&
    caps['Agent.OSArchitecture'] === 'ARM64'
  );
}

export async function chooseMac(mode, token, request = fetch) {
  if (mode !== 'auto' || !token) return false;
  try {
    const response = await request(
      'https://dev.azure.com/onehookclub/_apis/distributedtask/pools/11/agents?includeAssignedRequest=true&includeCapabilities=true&api-version=7.1',
      { headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(8000) },
    );
    if (!response.ok) {
      console.log('Agent availability unavailable (HTTP ' + response.status + ')');
      return false;
    }
    const agents = (await response.json()).value;
    const mac = agents.find((a) => a.id === 25);
    console.log(
      'Agent availability',
      mac?.status ?? 'not visible',
      mac?.enabled === true ? 'enabled' : 'disabled',
      mac?.assignedRequest ? 'busy' : 'idle',
      mac?.systemCapabilities?.OH_GAMMA_MOBILE === '1' ? 'verified' : 'capabilities unavailable',
    );
    return agents.some(available);
  } catch (error) {
    console.log('Agent availability lookup failed', error.name);
    return false;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const local = await chooseMac(process.env.MOBILE_MODE, process.env.SYSTEM_ACCESSTOKEN);
  console.log('Mobile test pool is ' + (local ? 'OneHook-Gamma-Mobile' : 'Microsoft-hosted'));
  console.log('##vso[task.setvariable variable=local;isOutput=true]' + local);
}

// A Mac can sleep after the hosted lookup. Only retry non-writing release
// checks. Cancellations, application failures and hosted failures stay red.
export function stranded(build, records, now = Date.now()) {
  if (build.templateParameters?.mobile === 'hosted' || build.templateParameters?.suite !== 'all')
    return false;
  const jobs = records.filter((r) => r.type === 'Job');
  const mac = jobs.find((r) => r.name === 'MacMobile');
  const route = jobs.find((r) => r.name === 'Route');
  if (
    !mac ||
    route?.result !== 'succeeded' ||
    jobs.some((r) => r !== mac && ['failed', 'canceled'].includes(r.result))
  )
    return false;
  if (build.status === 'inProgress') {
    return (
      mac.state === 'pending' && !mac.startTime && !mac.result && now - Date.parse(route.finishTime) >= 180000
    );
  }
  if (build.status !== 'completed' || build.result !== 'failed' || mac.result !== 'failed') return false;
  if (records.some((r) => r.parentId === mac.id && r.type === 'Task' && r.result === 'failed')) return false;
  return !!mac.issues?.some((x) =>
    /stopped hearing from agent|lost communication with (?:the )?agent/i.test(x.message),
  );
}
