import { isDeepStrictEqual } from 'node:util';
import type { ContainerClient } from '@azure/storage-blob';
import {
  stableReference,
  sessionScopeReference,
  parseSession,
  type ChatSessionMessage,
} from '../plaintextChatSessionStore';
import { BlobCipher, BlobCells, cellDescriptor } from './cells';
import { Documents, type Row, failure } from './database';
import { directoryId, exchangeKey, type Directory } from './sessions';

// Offline reverse copy only. Drain writes and erasure first. Never switch a
// reader on an error or erase Cosmos from this function. A retry may verify an
// identical copy but cannot replace a different one.
export async function exportEncrypted(container: ContainerClient, docs: Documents, pk: string, rows: Row[]) {
  if (!/^[\w-]{43}$/.test(pk) || rows.some((row) => row.pk !== pk)) throw failure(400);
  const blobs = new BlobCells(container, new BlobCipher(docs.keys));
  const byId = new Map(rows.map((row) => [row.id, row]));
  let count = 0;
  const write = async (path: string, value: object) => {
    const target = blobs.cell(path);
    if (!(await target.read())) await target.put(value, '*');
    if (!isDeepStrictEqual((await target.read())?.value, value)) throw failure(503);
    count++;
  };
  const directory = byId.get(directoryId);
  if (directory) {
    const value = await docs.open<Directory & { pending?: object }>(directory, pk, directoryId, 'directory');
    if (value.pending || value.removing) throw failure(409);
    const sessions: Record<string, string> = {};
    for (const { ids, fence, ...head } of value.heads) {
      if (fence && fence.until > Date.now()) throw failure(409);
      if (Date.parse(head.expiresAt) <= Date.now()) continue;
      const messages: ChatSessionMessage[] = [];
      for (const id of ids) {
        const row = byId.get(id);
        if (!row) throw failure(503);
        const pair = await docs.open<ChatSessionMessage[]>(row, pk, id, 'exchange');
        if (pair.length !== 2 || exchangeKey(head.sessionId, pair[0]!.exchangeId) !== id) throw failure(503);
        messages.push(...pair);
      }
      const session = parseSession({ ...head, messages });
      const sessionRef = stableReference(session.sessionId);
      sessions[sessionRef] = session.expiresAt;
      await write('sessions/' + pk + '/' + sessionRef + '.json', {
        schemaVersion: 1,
        userRef: pk,
        sessionRef,
        scopeRef: sessionScopeReference(session.matchId),
        revision: ids.length,
        session,
      });
    }
    // The original quota format contains hashes and expiry timestamps only.
    const blob = container.getBlockBlobClient('session-quotas/' + pk + '.json');
    const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, userRef: pk, sessions }));
    if (!(await blob.exists())) await blob.uploadData(bytes, { conditions: { ifNoneMatch: '*' } });
    if (!bytes.equals(await blob.downloadToBuffer())) throw failure(409);
  }
  for (const row of rows) {
    if (row.kind === 'directory' || row.kind === 'exchange') continue;
    const { path, value } = await docs.open<{ path: string; value: object }>(row, pk, row.id, row.kind);
    const expected = cellDescriptor(path);
    if (expected.pk !== pk || expected.id !== row.id || expected.kind !== row.kind) throw failure(503);
    await write(path, value);
  }
  return count;
}
