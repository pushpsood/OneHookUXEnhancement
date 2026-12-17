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
