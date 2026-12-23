import type { ContainerClient } from '@azure/storage-blob';
import { stableReference } from '../plaintextChatSessionStore';
import { type Documents, failure } from './database';
import type { SealedEnvelope } from '../sealedEnvelope';

export type Snapshot<T> = { value: T; etag: string };
export interface Cell {
  read<T>(): Promise<Snapshot<T> | undefined>;
  put(value: object, expect?: string): Promise<string>;
  remove(expect?: string): Promise<void>;
}
export interface Cells {
  cell(path: string): Cell;
}
export type CellSource = Cells | ContainerClient;
export const cell = (source: CellSource, path: string): Cell =>
  'cell' in source ? source.cell(path) : new BlobCells(source).cell(path);

// Read the version and content from the SAME GET, including during migration.
export async function readBlob(container: ContainerClient, name: string) {
  try {
    const result = await container.getBlockBlobClient(name).download();
    if (!result.readableStreamBody || !result.etag) throw failure(503);
    const chunks: Buffer[] = [];
    for await (const chunk of result.readableStreamBody) chunks.push(Buffer.from(chunk));
    return { bytes: Buffer.concat(chunks), etag: result.etag };
  } catch (e) {
    if ((e as { statusCode?: number }).statusCode !== 404) throw e;
    return;
  }
}
export class BlobCipher {
  constructor(private keys: () => Promise<SealedEnvelope>) {}
  async encode(path: string, value: object) {
    return Buffer.from('MR1.' + (await this.keys()).seal('gamma-legacy-v1/' + path, value));
  }
  async decode<T>(path: string, bytes: Buffer): Promise<T> {
    const text = bytes.toString();
    // Legacy JSON exists during online backfill. A sealed object never falls
    // back to JSON if its tag, identity binding or version is invalid.
    if (text.startsWith('MR1.')) return (await this.keys()).open('gamma-legacy-v1/' + path, text.slice(4));
    if (!text.startsWith('{')) throw failure(503);
    return JSON.parse(text);
  }
}
export class BlobCells implements Cells {
  constructor(
    private container: ContainerClient,
    private cipher?: BlobCipher,
  ) {}
  cell(path: string): Cell {
    const { container, cipher } = this,
      blob = container.getBlockBlobClient(path);
    return {
      async read<T>() {
        const row = await readBlob(container, path);
        if (!row) return;
        const value: T = cipher ? await cipher.decode<T>(path, row.bytes) : JSON.parse(row.bytes.toString());
        return { value, etag: row.etag };
      },
      async put(value, expect) {
        const data = cipher ? await cipher.encode(path, value) : Buffer.from(JSON.stringify(value));
        const result = await blob.uploadData(data, {
          ...(cipher && { metadata: { kind: 'member-encrypted' } }),
          ...(expect && { conditions: expect === '*' ? { ifNoneMatch: '*' } : { ifMatch: expect } }),
        });
        if (!result.etag) throw failure(503);
        return result.etag;
      },
      async remove(expect) {
        await blob.deleteIfExists(expect ? { conditions: { ifMatch: expect } } : {});
      },
    };
  }
}
export function cellDescriptor(path: string) {
  const [prefix, pk, file] = path.split('/');
  if (!pk || !file || !['turns', 'memory'].includes(prefix!)) throw failure(400);
  const kind =
    prefix === 'memory'
      ? 'memory'
      : file.startsWith('pending-rating-')
        ? 'rating'
        : file.startsWith('pending-')
          ? 'action'
          : 'turn';
  const id = kind + '-' + stableReference(path);
  return { pk, kind, id } as const;
}
export const cellTtl = (kind: string, value: object) => {
  const expires = (value as { expires?: number }).expires;
  return expires ? Math.max(1, Math.ceil((expires - Date.now()) / 1000)) : kind === 'action' ? 300 : 86400;
};
export class CosmosCells implements Cells {
  constructor(
    private docs: Documents,
    private ensure: (pk: string) => Promise<void> = async () => {},
  ) {}
  cell(path: string): Cell {
    const { docs, ensure } = this;
    const { pk, kind, id } = cellDescriptor(path);
    return {
      async read<T>() {
        await ensure(pk);
        const row = await docs.db.read(pk, id);
        if (!row) return;
        const saved = await docs.open<{ path: string; value: T }>(row, pk, id, kind);
        if (saved.path !== path) throw failure(503);
        return { value: saved.value, etag: row._etag };
      },
      async put(value, expect) {
        await ensure(pk);
        const ttl = cellTtl(kind, value);
        const put = await docs.pack(pk, id, kind, { path, value }, ttl);
        const etag = await docs.db.commit(pk, [{ put, ...(expect && { expect }) }]);
        if (!etag) throw failure(503);
        return etag;
      },
      async remove(expect) {
        await ensure(pk);
        try {
          await docs.db.commit(pk, [{ drop: id, ...(expect && { expect }) }]);
        } catch (e) {
          if ((e as { statusCode?: number }).statusCode !== 404) throw e;
        }
      },
    };
  }
}
