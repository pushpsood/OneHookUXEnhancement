import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { SealedEnvelope } from '../sealedEnvelope';
import { MemoryContainer } from './helpers/memoryContainer';
import { Documents, failure, type Change, type Database, type Row } from '../state/database';
import { CosmosSessions } from '../state/sessions';
import { CosmosCells, BlobCipher } from '../state/cells';
import { ImportMembers } from '../state/migration';
import {
  stableReference,
  PlaintextChatSessionStore,
  ChatSessionAccessError,
  ChatSessionLimitError,
} from '../plaintextChatSessionStore';
import { BlobTurnJournal } from '../agent/turnJournal';
import { MemberMemory, memoryCommand } from '../agent/memory';
import { BlobInbox } from '../feedback/inbox';
import { hybridEnabled } from '../state/runtime';

// Atomic before-image and conditional writes, matching a single logical partition.
class Fake implements Database {
  rows = new Map<string, Row>();
  broken = false;
  async read(pk: string, id: string) {
    return this.rows.get(pk + '/' + id);
  }
  async many(pk: string, ids: string[]) {
    if (this.broken) throw failure(503);
    return ids.flatMap((id) => this.rows.get(pk + '/' + id) ?? []);
  }
  async commit(pk: string, changes: Change[]) {
    assert.ok(changes.length <= 100);
    const all = new Map(this.rows);
    let first: string | undefined;
    for (const c of changes) {
      const name = pk + '/' + ('put' in c ? c.put.id : c.drop);
      const prev = all.get(name);
      if (c.expect === '*' ? prev : c.expect && prev?._etag !== c.expect) throw failure(412);
      if ('put' in c) {
        assert.equal(c.put.pk, pk);
        const _etag = randomUUID();
        first ??= _etag;
        all.set(name, { ...c.put, _etag });
      } else if (!all.delete(name)) throw failure(404);
    }
    this.rows = all;
    return first;
  }
  async erase(pk: string) {
    let n = 0;
    for (const [key, r] of this.rows)
      if (r.pk === pk) {
        this.rows.delete(key);
        n++;
      }
    return n;
  }
}
function create() {
  const db = new Fake(),
    files = new MemoryContainer(),
    container = files.asContainer(),
    key = new SealedEnvelope(randomBytes(32));
  const docs = new Documents(db, async () => key);
  const imports = new ImportMembers(container, docs);
  const a = new CosmosSessions(docs, {}, imports.prepare),
    b = new CosmosSessions(docs, {}, new ImportMembers(container, docs).prepare);
  const subject = 'member-' + randomUUID(),
    pk = stableReference(subject),
    id = randomUUID();
  const input = {
    subject,
    exchangeId: id,
    policy: { maxMessages: 50, maxSessions: 1, retentionDays: 30 },
    userMessage: 'Confidential text',
    assistantMessage: 'Confidential reply',
  };
  return { a, b, subject, pk, id, db, files, container, docs, input, imports };
}
test('Gamma hybrid refuses incorrect stage and account before any network calls', () => {
  const saved = { ...process.env };
  try {
    process.env.ONEHOOK_GAMMA_HYBRID = 'v1';
    process.env.ONEHOOK_STAGE = 'prod';
    assert.throws(() => hybridEnabled());
    process.env.ONEHOOK_STAGE = 'gamma';
    process.env.AZURE_STORAGE_ACCOUNT = 'other';
    assert.throws(() => hybridEnabled());
  } finally {
    process.env = saved;
  }
});
test('member, kind, identity and ciphertext binding fail closed', async () => {
  const { a, b, docs, input, db, pk, id, subject } = create();
  await a.appendExchange(input);
  assert.equal((await b.get(subject, id))?.messages[0]?.content, input.userMessage);
  const rows = [...db.rows.values()],
    json = JSON.stringify(rows);
  for (const text of [input.userMessage, input.assistantMessage, id, subject])
    assert.ok(!json.includes(text));
  assert.equal(await a.get('another', id), undefined);
  const r = rows.find((r) => r.kind === 'exchange')!;
  await assert.rejects(docs.open({ ...r, pk: 'other' }, 'other', r.id, r.kind));
  await assert.rejects(docs.open({ ...r, kind: 'memory' }, pk, r.id, 'memory'));
  await assert.rejects(docs.open({ ...r, id: 'elsewhere' }, pk, 'elsewhere', r.kind));
  r.body = 'AAAA' + r.body.slice(4);
  await assert.rejects(b.get(subject, id));
});
test('replay and concurrent saves preserve each complete exchange and enforce quota/scope', async () => {
  const { a, b, subject, id, input } = create();
  await a.appendExchange(input);
  const base = await b.get(subject, id);
  const next = { ...input, sessionId: id, base: base! };
  await Promise.all(
    Array.from({ length: 8 }, (_, i) => (i % 2 ? a : b).appendExchange({ ...next, exchangeId: 'turn' + i })),
  );
  assert.equal(
    (await b.appendExchange({ ...input, exchangeId: 'turn1', sessionId: id })).messages.length,
    18,
  );
  assert.equal((await a.list(subject))[0]?.messageCount, 18);
  await assert.rejects(b.appendExchange({ ...next, matchId: 'wrong' }), ChatSessionAccessError);
  await assert.rejects(b.appendExchange({ ...input, exchangeId: randomUUID() }), ChatSessionLimitError);
  await a.delete(subject, id);
  await assert.rejects(b.appendExchange({ ...next, exchangeId: 'late' }), ChatSessionAccessError);
  assert.equal(await a.get(subject, id), undefined);
});
test('expiry runs for inactive members, trim deletes old ciphertext and erasure is idempotent', async () => {
  const { a, b, subject, pk, id, input, db } = create();
  await a.appendExchange(input);
  await b.appendExchange({
    ...input,
    sessionId: id,
    exchangeId: 'second',
    policy: { ...input.policy, maxMessages: 2, retentionDays: 0 },
  });
  assert.equal(db.rows.size, 2);
  await a.sweep(pk, async () => {});
  assert.equal(db.rows.size, 1);
  assert.equal((await a.list(subject)).length, 0);
  assert.equal(await a.eraseUser(subject), 1);
  assert.equal(await a.eraseUser(subject), 0);
});
test('a failed verification preserves the source and retries the same sealed import', async () => {
  const { a, b, input, subject, id, db, container, files, docs, imports } = create();
  const old = new PlaintextChatSessionStore(container);
  await old.appendExchange(input);
  await new MemberMemory(container).control(subject, memoryCommand('Remember I like music')!);
  const initial = files.names();
  db.broken = true;
  await assert.rejects(a.get(subject, id));
  assert.deepEqual(files.names(), initial);
  const count = db.rows.size;
  assert.ok(count >= 3);
  db.broken = false;
  assert.equal((await b.get(subject, id))?.messages[0]?.content, input.userMessage);
  assert.equal(
    (await new MemberMemory(new CosmosCells(docs, imports.prepare)).read(subject))?.interests?.length,
    1,
  );
  assert.equal(db.rows.size, count);
  assert.deepEqual(files.names(), []);
  await a.delete(subject, id);
  assert.equal(await b.get(subject, id), undefined);
});
test('a key outage never writes member state in plaintext or clears the old copy', async () => {
  const { container, db, files, input, subject, id } = create();
  const docs = new Documents(db, async () => {
    throw failure(503);
  });
  await new PlaintextChatSessionStore(container).appendExchange(input);
  const gate = new ImportMembers(container, docs);
  await assert.rejects(new CosmosSessions(docs, {}, gate.prepare).get(subject, id));
  assert.equal(files.names('sessions/').length, 1);
  assert.equal(db.rows.size, 0);
});
test('immutable votes block concurrent deletion until after durable evidence save', async () => {
  const { a, b, input, subject, id, container } = create();
  await a.appendExchange(input);
  const release = await new BlobInbox(container, undefined, a.protect.bind(a)).protect(subject, id);
  assert.ok(release);
  let deleted = false;
  const removing = b.delete(subject, id).then(() => {
    deleted = true;
  });
  await wait(50);
  assert.equal(deleted, false);
  await release();
  await removing;
  assert.equal(await a.get(subject, id), undefined);
  assert.equal(await a.protect(subject, id), undefined);
});
test('encrypted rollback blobs bind the storage path and can be imported', async () => {
  const { docs, container, id, subject, input, files, a } = create();
  const cipher = new BlobCipher(docs.keys);
  const old = new PlaintextChatSessionStore(container, { cipher });
  await old.appendExchange(input);
  const path = files.names('sessions/')[0]!,
    bytes = files.blobs.get(path)!;
  assert.ok(!bytes.includes(input.userMessage));
  await assert.rejects(cipher.decode(path + '2', bytes));
  assert.deepEqual(await old.get(subject, id), await a.get(subject, id));
});
test('conditional journal claims, cancellation and expiry apply to the hybrid adapter', async () => {
  const { docs, subject, id, db } = create();
  const journal = new BlobTurnJournal(new CosmosCells(docs));
  const input = { message: 'synthetic' } as Parameters<typeof journal.begin>[2];
  const first = await journal.begin(subject, id, input);
  assert.ok('cancel' in first);
  assert.equal([...db.rows.values()][0]?.ttl, 86400);
  await assert.rejects(journal.begin(subject, id, input), /TURN_IN_PROGRESS/);
  await first.cancel();
  assert.equal(db.rows.size, 0);
});
test('offline reverse copy reopens sealed conversations and memory, without changing Cosmos', async () => {
  const { exportEncrypted } = await import('../state/export');
  const { a, db, container, docs, subject, pk, input, id, files } = create();
  const session = await a.appendExchange(input);
  await new MemberMemory(new CosmosCells(docs)).control(subject, memoryCommand('Remember I like music')!);
  for (let i = 0; i < 2; i++)
    assert.equal(await exportEncrypted(container, docs, pk, [...db.rows.values()]), 2);
  const cipher = new BlobCipher(docs.keys);
  const rollback = new PlaintextChatSessionStore(container, { cipher });
  assert.deepEqual(await rollback.get(subject, id), session);
  assert.ok(!files.blobs.get(files.names('sessions/')[0]!)?.includes(input.userMessage));
  assert.equal(db.rows.size, 3);
});
test('warm reads verify the current directory on every request, including a remote delete', async () => {
  const { a, b, subject, id, input, db } = create();
  await a.appendExchange(input);
  db.broken = true; // no exchange query needed when the current directory version matches
  assert.equal((await a.get(subject, id))?.messages[0]?.content, input.userMessage);
  db.broken = false;
  await b.appendExchange({ ...input, sessionId: id, exchangeId: randomUUID() });
  assert.equal((await a.get(subject, id))?.messages.length, 4);
  await b.delete(subject, id);
  assert.equal(await a.get(subject, id), undefined);
});
test('warm reads never cross session boundaries or serve a stale snapshot on a database outage', async () => {
  const { a, subject, id, input, db } = create();
  await a.appendExchange(input);
  const another = randomUUID();
  await a.appendExchange({
    ...input,
    policy: { ...input.policy, maxSessions: 2 },
    exchangeId: another,
    userMessage: 'different',
  });
  assert.equal((await a.get(subject, id))?.messages[0]?.content, input.userMessage);
  assert.equal((await a.get(subject, another))?.messages[0]?.content, 'different');
  db.read = async () => {
    throw failure(503);
  };
  await assert.rejects(a.get(subject, another));
});
