import { pathToFileURL } from 'node:url';

export function available(agent) {
  const caps = agent?.systemCapabilities;
  return agent?.id === 25 && agent.name === 'OneHook-Mac-Gamma' && agent.status === 'online' &&
    agent.enabled === true && !agent.assignedRequest && caps?.OH_GAMMA_MOBILE === '1' &&
    caps['Agent.OS'] === 'Darwin' && caps['Agent.OSArchitecture'] === 'ARM64';
}

export async function chooseMac(mode, token, request = fetch) {
  if (mode !== 'auto' || !token) return false;
  try {
    const response = await request(
      'https://dev.azure.com/onehookclub/_apis/distributedtask/pools/11/agents?includeAssignedRequest=true&includeCapabilities=true&api-version=7.1',
      {headers: {Authorization:'Bearer '+token}, redirect:'error',signal:AbortSignal.timeout(8000)},
    );
    if (!response.ok) {
      console.log('Agent availability unavailable (HTTP ' + response.status + ')');
      return false;
    }
    return (await response.json()).value.some(available);
  } catch {
    return false;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const local = await chooseMac(process.env.MOBILE_MODE, process.env.SYSTEM_ACCESSTOKEN);
  console.log('Mobile test pool is ' + (local ? 'OneHook-Gamma-Mobile' : 'Microsoft-hosted'));
  console.log('##vso[task.setvariable variable=local;isOutput=true]' + local);
}
