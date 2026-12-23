// Run on a single Gamma API replica after the old revision has drained.
// No raw identifiers, prompts, keys or partition names in output.
const assert = require('node:assert/strict');
const load = require('node:module').createRequire(process.cwd() + '/package.json');
const { ContainerClient } = load('@azure/storage-blob');
const { DefaultAzureCredential } = load('@azure/identity');
const { gammaStores, hybridEnabled } = load('./dist/state/runtime');
async function run() {
  assert.ok(hybridEnabled() && process.env.ONEHOOK_GAMMA_HYBRID === 'v1');
  const credential = new DefaultAzureCredential();
  const container = new ContainerClient(
    'https://onehookstorageag8rob.blob.core.windows.net/aisessions',
    credential,
  );
  const { imports, sessions, db } = gammaStores(container, credential);
  const inventory = async () => {
    const members = new Set();
    let count = 0;
    for (const prefix of ['sessions/', 'memory/', 'turns/']) {
      for await (const { name } of container.listBlobsFlat({ prefix })) {
        const pk = name.split('/')[1];
        assert.ok(/^[\w-]{43}$/.test(pk));
        members.add(pk);
        count++;
      }
    }
    return { members, count };
  };
  const { members, count } = await inventory();
  console.log({ members: members.size, count });
  if (process.argv[1] !== 'migrate') return;
  let checked = 0;
  for (const pk of members) {
    await imports.prepare(pk);
    for (const row of await db.partition(pk)) {
      await sessions.docs.open(row, pk, row.id, row.kind);
      checked++;
    }
  }
  const remaining = (await inventory()).count;
  console.log({ checked, remaining });
  assert.equal(remaining, 0);
  // Offline verification also includes partitions interrupted between the
  // last conditional delete and clearing their import manifest.
  const pending = await db.pendingImports();
  for (const pk of pending) {
    imports.forget(pk);
    await imports.prepare(pk);
  }
  assert.equal((await db.pendingImports()).length, 0);
  const marker = container.getBlockBlobClient('state-control/cutover-v1');
  const keys = await sessions.docs.keys();
  if (!(await marker.exists()))
    await marker.uploadData(Buffer.from(keys.seal('gamma-drained-v1', { drained: true })), {
      conditions: { ifNoneMatch: '*' },
    });
  assert.equal(keys.open('gamma-drained-v1', (await marker.downloadToBuffer()).toString()).drained, true);
  console.log('Verified migration completion');
}
run().catch((e) => {
  console.error('Gamma import failed', e.name, e.statusCode);
  process.exitCode = 1;
});
