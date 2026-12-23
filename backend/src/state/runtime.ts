import type { TokenCredential } from '@azure/identity';
import type { ContainerClient } from '@azure/storage-blob';
import {
  PlaintextChatSessionStore,
  stableReference,
  type ChatSessionStoreOptions,
} from '../plaintextChatSessionStore';
import { BlobCipher, BlobCells, CosmosCells, readBlob } from './cells';
import { Documents, gammaDatabase, vaultKeys } from './database';
import { ImportMembers } from './migration';
import { CosmosSessions } from './sessions';

export function hybridEnabled() {
  const mode = process.env.ONEHOOK_GAMMA_HYBRID;
  if (!mode) return false;
  if (
    !['v1', 'encrypted-blob-v1'].includes(mode) ||
    process.env.ONEHOOK_STAGE !== 'gamma' ||
    process.env.AZURE_STORAGE_ACCOUNT !== 'onehookstorageag8rob' ||
    process.env.AZURE_SESSION_CONTAINER !== 'aisessions'
  )
    throw Error('Invalid Gamma member state configuration');
  return true;
}

export const fileKeys = (credential: TokenCredential) =>
  hybridEnabled() ? vaultKeys(credential, 'member-files-v1') : undefined;

export function sessionEraser(container: ContainerClient, credential: TokenCredential) {
  const legacy = new PlaintextChatSessionStore(container);
  if (!hybridEnabled()) return legacy;
  const db = gammaDatabase(credential);
  return {
    async eraseUser(subject: string) {
      // The job needs no decrypt permission. A retry can safely repeat both phases.
      const old = await legacy.eraseUser(subject);
      return old + (await db.erase(stableReference(subject)));
    },
  };
}

export function rollbackStores(
  container: ContainerClient,
  credential: TokenCredential,
  options: ChatSessionStoreOptions,
) {
  if (!hybridEnabled() || process.env.ONEHOOK_GAMMA_HYBRID !== 'encrypted-blob-v1')
    throw Error('Gamma rollback disabled');
  const cipher = new BlobCipher(vaultKeys(credential));
  return {
    sessions: new PlaintextChatSessionStore(container, { ...options, cipher }),
    cells: new BlobCells(container, cipher),
  };
}

export function gammaStores(
  container: ContainerClient,
  credential: TokenCredential,
  options: ChatSessionStoreOptions = {},
  charge?: (n: number) => void,
) {
  const db = gammaDatabase(credential, charge);
  const docs = new Documents(db, vaultKeys(credential));
  const imports = new ImportMembers(container, docs);
  let completed = false;
  const ensure = async (pk: string) => {
    if (!completed) await imports.prepare(pk);
  };
  const sessions = new CosmosSessions(docs, options, ensure);
  const cells = new CosmosCells(docs, ensure);
  async function warm() {
    const [keys, marker] = await Promise.all([
      docs.keys(),
      readBlob(container, 'state-control/cutover-v1'),
      db.read('warmup', 'chats'),
    ]);
    if (marker && keys.open('gamma-drained-v1', marker.bytes.toString())?.drained === true) completed = true;
    return completed;
  }
  async function sweep(cleanup: (pk: string, ids: string[]) => Promise<void>) {
    for (const { pk } of await db.due()) {
      try {
        await sessions.sweep(pk, (ids) => cleanup(pk, ids));
      } catch {
        console.error('Expired Gamma session cleanup failed');
      }
    }
  }
  return { sessions, cells, imports, sweep, warm, db, protect: sessions.protect.bind(sessions) };
}
