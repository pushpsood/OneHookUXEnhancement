import type { ContainerClient } from '@azure/storage-blob';
import { parseSessionRecord, sessionScopeReference, stableReference } from '../plaintextChatSessionStore';
import { cellDescriptor, cellTtl, readBlob, BlobCipher } from './cells';
import { type Doc, Documents, conflict, failure } from './database';
import { type Directory, directoryId, pages } from './sessions';

type Source = { path: string; etag: string };
type Importing = Directory & {
  pending?: {
    sources: Source[];
    checks: { id: string; kind: Doc['kind']; hash: string; expires?: number }[];
  };
};

// Only enter after routing writers off the old storage adapter. One conditional
// batch publishes all of a member's records plus a restartable verification
// manifest. No reads or writes pass the gate while verification is pending.
export class ImportMembers {
  private active = new Map<string, Promise<void>>();
  private cipher: BlobCipher;
  constructor(
    private container: ContainerClient,
    private docs: Documents,
  ) {
    this.cipher = new BlobCipher(docs.keys);
  }
  prepare = (pk: string) => {
    if (!/^[\w-]{43}$/.test(pk)) throw failure(400);
    let inFlight = this.active.get(pk);
    if (!inFlight) {
      inFlight = this.run(pk).catch((e) => {
        this.active.delete(pk);
        throw e;
      });
      if (this.active.size >= 4096) this.active.delete(this.active.keys().next().value!);
      this.active.set(pk, inFlight);
    }
    return inFlight;
  };
  forget(pk: string) {
    this.active.delete(pk);
  }
  private async snapshot(pk: string) {
    const sources: Source[] = [],
      heads: Directory['heads'] = [],
      records: Doc[] = [];
    const capture = async (path: string) => {
      const raw = await readBlob(this.container, path);
      if (!raw) return;
      const value = await this.cipher.decode<object>(path, raw.bytes);
      sources.push({ path, etag: raw.etag });
      if (path.startsWith('sessions/')) {
        const { session, userRef, scopeRef, sessionRef } = parseSessionRecord(value);
        if (
          userRef !== pk ||
          sessionScopeReference(session.matchId) !== scopeRef ||
          sessionRef !== stableReference(session.sessionId) ||
          path !== 'sessions/' + pk + '/' + sessionRef + '.json'
        )
          throw failure(503);
        const head = pages(session);
        heads.push(head);
        for (const [i, id] of head.ids.entries()) {
          records.push(await this.docs.pack(pk, id, 'exchange', session.messages.slice(i * 2, i * 2 + 2)));
        }
      } else {
        const { id, kind } = cellDescriptor(path);
        const ttl = cellTtl(kind, value);
        if (ttl > 1) records.push(await this.docs.pack(pk, id, kind, { path, value }, ttl));
      }
    };
    await Promise.all(
      ['sessions', 'turns', 'memory'].map(async (kind) => {
        const prefix = kind + '/' + pk + '/';
        const names: string[] = [];
        for await (const item of this.container.listBlobsFlat({ prefix })) {
          if (!item.name.startsWith(prefix) || names.length >= 100) throw failure(503);
          names.push(item.name);
        }
        for (let i = 0; i < names.length; i += 6) await Promise.all(names.slice(i, i + 6).map(capture));
      }),
    );
    if (!sources.length) return;
    const checks = records.map(({ id, kind, body, ttl }) => ({
      id,
      kind,
      hash: stableReference(body),
      ...(ttl && { expires: Date.now() + ttl * 1000 }),
    }));
    const directory = await this.docs.pack(pk, directoryId, 'directory', {
      heads,
      pending: { sources, checks },
    });
    const batch = [directory, ...records].map((put) => ({ put, expect: '*' }));
    // Fail closed without changing the source if a partition needs offline import.
    if (batch.length > 100 || Buffer.byteLength(JSON.stringify(batch)) > 1900000) throw failure(503);
    await this.docs.db.commit(pk, batch);
    return true;
  }
  private async run(pk: string) {
    const db = this.docs.db;
    let row = await db.read(pk, directoryId);
    if (!row) {
      try {
        if (!(await this.snapshot(pk))) return;
      } catch (e) {
        if (!conflict(e)) throw e;
      }
      row = await db.read(pk, directoryId);
      if (!row) throw failure(503);
    }
    const { heads, pending } = await this.docs.open<Importing>(row, pk, directoryId, 'directory');
    if (!pending) return;
    try {
      const loaded = await db.many(
        pk,
        pending.checks.map((c) => c.id),
      );
      const byId = new Map(loaded.map((r) => [r.id, r]));
      for (const { id, kind, hash } of pending.checks) {
        const current = byId.get(id);
        if (
          !current &&
          kind !== 'exchange' &&
          pending.sources.some((s) => !s.path.startsWith('sessions/') && cellDescriptor(s.path).id === id)
        ) {
          // A cell's TTL can elapse during an interrupted import. Only discard it
          // when the sealed manifest proves its original lifetime is over.
          const expires = pending.checks.find((c) => c.id === id)?.expires;
          if (expires && expires <= Date.now()) continue;
        }
        if (!current || stableReference(current.body) !== hash) throw failure(503);
        await this.docs.open(current, pk, id, kind);
      }
      for (const { path, etag } of pending.sources) {
        if (!['sessions', 'turns', 'memory'].some((k) => path.startsWith(k + '/' + pk + '/')))
          throw failure(503);
        await this.container.getBlockBlobClient(path).deleteIfExists({ conditions: { ifMatch: etag } });
      }
      await this.container.getBlockBlobClient('session-quotas/' + pk + '.json').deleteIfExists();
      const put = await this.docs.pack(pk, directoryId, 'directory', { heads });
      await db.commit(pk, [{ put, expect: row._etag }]);
    } catch (e) {
      const latest = await db.read(pk, directoryId);
      if (!latest || (await this.docs.open<Importing>(latest, pk, directoryId, 'directory')).pending) throw e;
    }
  }
}
