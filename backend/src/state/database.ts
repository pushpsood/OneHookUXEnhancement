import { CosmosClient, type Container, type OperationInput } from '@azure/cosmos';
import { SecretClient } from '@azure/keyvault-secrets';
import type { TokenCredential } from '@azure/identity';
import { SealedEnvelope } from '../sealedEnvelope';

export type Kind = 'directory' | 'exchange' | 'memory' | 'turn' | 'action' | 'rating';
export type Doc = {
  pk: string;
  id: string;
  kind: Kind;
  v: 1;
  body: string;
  ttl?: number;
  dueHour?: number;
  importing?: boolean;
};
export type Row = Doc & { _etag: string };
export type Change = { put: Doc; expect?: string } | { drop: string; expect?: string };
export interface Database {
  read(pk: string, id: string): Promise<Row | undefined>;
  many(pk: string, ids: string[]): Promise<Row[]>;
  commit(pk: string, changes: Change[]): Promise<string | undefined>;
  erase(pk: string): Promise<number>;
}
export function conflict(error: unknown) {
  const e = error as { statusCode?: number; code?: number };
  return [409, 412].includes(e.statusCode ?? e.code ?? 0);
}
export function failure(statusCode: number) {
  return Object.assign(new Error('Member state operation failed'), { statusCode });
}
export class CosmosDatabase implements Database {
  constructor(
    private readonly container: Container,
    private readonly charge: (n: number) => void = () => {},
  ) {}
  async read(pk: string, id: string) {
    const r = await this.container.item(id, pk).read<Row>();
    this.charge(r.requestCharge);
    if (r.statusCode === 404) return;
    if (!r.resource || r.resource.pk !== pk || r.resource.id !== id) throw failure(503);
    return r.resource;
  }
  async many(pk: string, ids: string[]) {
    if (!ids.length) return [];
    const parameters = ids.map((value, i) => ({ name: '@id' + i, value }));
    const query = 'SELECT * FROM c WHERE c.id IN (' + parameters.map((p) => p.name).join(',') + ')';
    const result = await this.container.items
      .query<Row>({ query, parameters }, { partitionKey: pk })
      .fetchAll();
    this.charge(result.requestCharge);
    return result.resources;
  }
  async commit(pk: string, changes: Change[]) {
    if (!changes.length || changes.length > 100) throw failure(400);
    const ops: OperationInput[] = changes.map((change) => {
      if ('drop' in change)
        return { operationType: 'Delete', id: change.drop, ...(change.expect && { ifMatch: change.expect }) };
      if (change.put.pk !== pk) throw failure(400);
      if (change.expect === '*') return { operationType: 'Create', resourceBody: change.put };
      if (change.expect)
        return {
          operationType: 'Replace',
          resourceBody: change.put,
          id: change.put.id,
          ifMatch: change.expect,
        };
      return { operationType: 'Upsert', resourceBody: change.put };
    });
    const r = await this.container.items.batch(ops, pk).catch((e: unknown) => {
      const status = Number((e as { cause?: { code?: number } }).cause?.code);
      throw failure(status || Number((e as { code?: number }).code) || 503);
    });
    this.charge(Number(r.headers['x-ms-request-charge'] ?? 0));
    const failed = r.result?.find((x) => x.statusCode >= 400 && x.statusCode !== 424);
    const status = failed?.statusCode ?? r.code ?? 503;
    if (status >= 400 || r.result?.length !== changes.length || r.result.some((x) => x.statusCode >= 400))
      throw failure(status >= 400 ? status : 503);
    return r.result[0]?.eTag;
  }
  async partition(pk: string) {
    if (!/^[\w-]{43}$/.test(pk)) throw failure(400);
    const page = await this.container.items.query<Row>('SELECT * FROM c', { partitionKey: pk }).fetchAll();
    this.charge(page.requestCharge);
    return page.resources;
  }
  async pendingImports() {
    const rows = await this.container.items
      .query<{ pk: string; importing?: boolean }>("SELECT c.pk,c.importing FROM c WHERE c.kind = 'directory'")
      .fetchAll();
    return rows.resources.filter((r) => r.importing).map((r) => r.pk);
  }
  async due() {
    const query = {
      query: 'SELECT TOP 100 c.pk FROM c WHERE c.dueHour <= @hour',
      parameters: [{ name: '@hour', value: Math.floor(Date.now() / 3600000) }],
    };
    const page = await this.container.items.query<{ pk: string }>(query).fetchAll();
    this.charge(page.requestCharge);
    return page.resources;
  }
  async erase(pk: string) {
    let count = 0;
    for (let i = 0; i < 1000; i++) {
      const page = await this.container.items
        .query<{ id: string }>('SELECT TOP 90 c.id FROM c', { partitionKey: pk })
        .fetchAll();
      this.charge(page.requestCharge);
      if (!page.resources.length) return count;
      try {
        await this.commit(
          pk,
          page.resources.map((x) => ({ drop: x.id })),
        );
        count += page.resources.length;
      } catch (e) {
        if ((e as { statusCode?: number }).statusCode !== 404) throw e;
      }
    }
    throw failure(503);
  }
}
const host = 'mr-gamma-chat-ag8rob';
export function gammaDatabase(credential: TokenCredential, charge?: (n: number) => void) {
  if (process.env.ONEHOOK_STAGE !== 'gamma' || process.env.AZURE_STORAGE_ACCOUNT !== 'onehookstorageag8rob')
    throw Error('Expected Gamma storage');
  const client = new CosmosClient({
    endpoint: 'https://' + host + '.documents.azure.com:443/',
    aadCredentials: credential,
    connectionPolicy: {
      enableEndpointDiscovery: false,
      requestTimeout: 6500,
      retryOptions: { maxRetryAttemptCount: 3, maxWaitTimeInSeconds: 4 },
    },
  });
  return new CosmosDatabase(client.database('mr').container('state'), charge);
}
export function vaultKeys(
  credential: TokenCredential,
  secret: 'member-state-v1' | 'member-files-v1' = 'member-state-v1',
) {
  const vault = new SecretClient('https://' + host + '.vault.azure.net', credential);
  let cache: Promise<SealedEnvelope> | undefined;
  return () =>
    (cache ??= vault
      .getSecret(secret)
      .then(({ value }) => {
        if (!value || Buffer.from(value, 'base64').length !== 32) throw failure(503);
        return new SealedEnvelope(Buffer.from(value, 'base64'));
      })
      .catch(() => {
        cache = undefined;
        throw failure(503);
      }));
}
export class Documents {
  constructor(
    readonly db: Database,
    readonly keys: () => Promise<SealedEnvelope>,
  ) {}
  async pack(pk: string, id: string, kind: Kind, value: object, ttl?: number): Promise<Doc> {
    const body = (await this.keys()).seal(JSON.stringify(['member', 1, pk, id, kind]), value);
    const heads = kind === 'directory' ? (value as { heads: { expiresAt: string }[] }).heads : undefined;
    // Only an hour bucket is indexed. Session timestamps and file IDs stay sealed.
    const dueHour = heads?.length
      ? Math.ceil(Math.min(...heads.map((h) => Date.parse(h.expiresAt))) / 3600000)
      : undefined;
    return {
      pk,
      id,
      kind,
      v: 1,
      body,
      ...(ttl && { ttl }),
      ...(dueHour && { dueHour }),
      ...(kind === 'directory' && 'pending' in value && { importing: true }),
    };
  }
  async open<T>(row: Row | Doc, pk: string, id: string, kind: Kind): Promise<T> {
    if (row.v !== 1 || row.pk !== pk || row.id !== id || row.kind !== kind) throw failure(503);
    return (await this.keys()).open(JSON.stringify(['member', 1, pk, id, kind]), row.body);
  }
}
