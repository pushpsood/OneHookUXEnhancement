// Run with the API's existing managed identity. Aggregate output only.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const load = require('node:module').createRequire(process.cwd() + '/package.json');
const { ContainerClient } = load('@azure/storage-blob');
const credential = new (load('@azure/identity').DefaultAzureCredential)();
const { gammaStores, sessionEraser, hybridEnabled, fileKeys } = load('./dist/state/runtime');
const { stableReference, PlaintextChatSessionStore } = load('./dist/plaintextChatSessionStore');
const { BlobTurnJournal } = load('./dist/agent/turnJournal');
const { MemberMemory, memoryCommand } = load('./dist/agent/memory');
const { AttachmentStore } = load('./dist/attachments/attachmentStore');
const { exportEncrypted } = load('./dist/state/export');
const { BlobCipher, BlobCells } = load('./dist/state/cells');
const { BlobInbox } = load('./dist/feedback/inbox');

async function verify() {
  assert.equal(hybridEnabled(), true);
  const c = new ContainerClient('https://onehookstorageag8rob.blob.core.windows.net/aisessions', credential);
  const subject = 'isolated-state-' + randomUUID(),
    pk = stableReference(subject),
    id = randomUUID(),
    other = 'isolated-state-' + randomUUID();
  const old = new PlaintextChatSessionStore(c);
  const policy = { maxMessages: 50, maxSessions: 3, retentionDays: 1 };
  const input = {
    subject,
    exchangeId: id,
    policy,
    userMessage: 'Test-only migration text',
    assistantMessage: 'Test-only migrated response',
  };
  const a = gammaStores(c, credential),
    b = gammaStores(c, credential);
  const db = a.sessions.docs.db;
  const files = new AttachmentStore(c, undefined, fileKeys(credential));
  try {
    const action = memoryCommand('Remember I like music');
    await old.appendExchange(input);
    await new MemberMemory(c).control(subject, action);
    const claim = await new BlobTurnJournal(c).begin(subject, id, { message: input.userMessage });
    await claim.finish({ contextUsed: false, remainingMessages: 3 });
    const copies = await Promise.all([a, b].map((x) => x.sessions.get(subject, id)));
    assert.equal(copies[0].messages.length, 2);
    assert.deepEqual(copies[0], copies[1]);
    assert.equal((await new MemberMemory(b.cells).read(subject)).interests[0].toLowerCase(), 'music');
    assert.equal(
      (await new BlobTurnJournal(a.cells).begin(subject, id, { message: input.userMessage }))
        .remainingMessages,
      3,
    );
    assert.equal(await a.sessions.get(other, id), undefined);
    const directory = await db.read(pk, 'chats');
    assert.ok(!JSON.stringify(directory).includes(id));
    const rows = await db.many(pk, [
      (await a.sessions.docs.open(directory, pk, 'chats', 'directory')).heads[0].ids[0],
    ]);
    assert.equal(rows.length, 1);
    assert.ok(!JSON.stringify(rows).includes(input.userMessage));
    console.log('Verified migration, replay, ciphertext, memory and isolation');
    const raced = Array.from({ length: 8 }, (_, i) =>
      (i % 2 ? a : b).sessions.appendExchange({
        ...input,
        base: copies[i % 2],
        sessionId: id,
        exchangeId: randomUUID(),
      }),
    );
    const results = await Promise.allSettled(raced);
    for (const r of results) if (r.status === 'rejected') throw r.reason;
    const session = await a.sessions.get(subject, id);
    assert.equal(session.messages.length, 18);
    console.log('Verified eight concurrent writers');
    const cipher = new BlobCipher(a.sessions.docs.keys);
    await exportEncrypted(c, a.sessions.docs, pk, await db.partition(pk));
    const rollback = new PlaintextChatSessionStore(c, { cipher });
    assert.deepEqual(await rollback.get(subject, id), session);
    assert.equal((await new MemberMemory(new BlobCells(c, cipher)).read(subject)).interests.length, 1);
    assert.equal(
      (await new BlobTurnJournal(new BlobCells(c, cipher)).begin(subject, id, { message: input.userMessage }))
        .remainingMessages,
      3,
    );
    await rollback.eraseUser(subject);
    console.log('Verified encrypted offline rollback');
    const fileId = randomUUID(),
      file = Buffer.from('Test-only synthetic file');
    const record = {
      schemaVersion: 1,
      attachmentId: fileId,
      name: 'synthetic-only.txt',
      kind: 'document',
      mediaType: 'text/plain',
      place: 'pending',
      source: 'upload',
      status: 'ready',
      usage: {},
      sizeBytes: file.length,
      userRef: pk,
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    };
    const upload = await files.create(subject, record, file);
    await files.save(subject, upload, id, record.expiresAt);
    const saved = (await files.get(subject, fileId)).record;
    assert.deepEqual(await files.content(subject, saved), file);
    for await (const item of c.listBlobsFlat({ prefix: 'attachments/saved/' + pk + '/' })) {
      const bytes = await c.getBlockBlobClient(item.name).downloadToBuffer();
      assert.ok(!bytes.includes(file) && !bytes.includes(record.name));
    }
    console.log('Verified sealed files');
    const store = new BlobInbox(c, undefined, a.protect);
    // This test only exercises fencing. Do not publish a review job.
    const unlock = await store.protect(subject, id);
    assert.ok(unlock);
    let removed = false;
    const deleting = b.sessions.delete(subject, id).then(() => (removed = true));
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(!removed);
    await unlock();
    await deleting;
    assert.equal(await a.sessions.get(subject, id), undefined);
    assert.equal((await a.sessions.list(subject)).length, 0);
    console.log('Verified deletion ordering');
  } finally {
    await files.eraseUser(subject);
    for (const who of [subject, other]) {
      await sessionEraser(c, credential).eraseUser(who);
      assert.equal(await db.erase(stableReference(who)), 0);
      assert.equal(await old.eraseUser(who), 0);
    }
    console.log('Verified erasure');
  }
}
verify().catch((e) => {
  console.error(
    'Check failed',
    e.name,
    e.code,
    e.statusCode,
    e.stack
      ?.split('\n')
      .filter((l) => l.includes(' at '))
      .slice(0, 3)
      .join(' ')
      .slice(0, 212),
  );
  process.exitCode = 1;
});
