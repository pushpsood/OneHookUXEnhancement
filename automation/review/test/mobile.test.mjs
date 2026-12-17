import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseMac, available } from '../mobile-route.mjs';

const mac = {
  id: 25, name: 'OneHook-Mac-Gamma', status:'online', enabled: true,
  systemCapabilities: { OH_GAMMA_MOBILE: '1', 'Agent.OS':'Darwin', 'Agent.OSArchitecture':'ARM64' },
};
test('only the idle enabled gamma Mac can take trusted mobile work', () => {
  assert.equal(available(mac), true);
  for (const other of [{status:'offline'}, {enabled:false}, {assignedRequest:{}}, {name:'other'}, {id: 99}, {systemCapabilities:{}}])
    assert.equal(available({...mac,...other}),false);
});
test('fall back when Azure cannot verify availability or when explicitly hosted', async () => {
  const online = async () => ({ok:true,json: async () => ({value:[mac]})});
  assert.equal(await chooseMac('auto','token',online),true);
  assert.equal(await chooseMac('hosted','token',online),false);
  assert.equal(await chooseMac('auto','',online),false);
  assert.equal(await chooseMac('auto','token',async()=>{throw Error('offline');}),false);
  assert.equal(await chooseMac('auto','token',async()=>({ok:false,status:403})),false);
});

import { readFileSync } from 'node:fs';
const read = (name) => readFileSync(new URL('../' + name,import.meta.url),'utf8');

test('cache hits never count as test evidence or persist member credentials', () => {
  const s = read('mac-cache.sh');
  assert.match(s,/outputs.upToDateWhen .*false/);
  assert.match(s,/outputs.cacheIf .*false/);
  assert.match(s,/testDebugUnitTest/);
  assert.match(s,/xcodebuild -version/);
  assert.match(s,/exercise.py/);
  assert.doesNotMatch(s,/GAMMA_LOGIN|qa\.json/);
  assert.match(read('test-ios.py'),/test-without-building/);
});

test('the cloud path remains available before local work starts but cannot rescue a failed assertion', () => {
  const s = read('client.yml');
  assert.match(s,/dependencies.Route.outputs\['selectPool.local'\]/);
  assert.match(s,/dependencies.MacMobile.outputs\['capacity.fallback'\]/);
  assert.doesNotMatch(s,/failed\(.*MacMobile|succeededOrFailed|continueOnError/);
  assert.match(s,/OneHook-Gamma-Mobile/);
  assert.match(s,/vmImage: macOS-26/);
  assert.match(s,/vmImage: ubuntu-24.04/);
});
