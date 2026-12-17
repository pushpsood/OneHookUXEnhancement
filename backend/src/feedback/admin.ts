import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { ContainerClient } from '@azure/storage-blob';
import type { FeedbackTicket, ReviewChatFeedbackResponseContent } from '../generated/mrOneHookModels';
import type { Receipts } from './receipt';
import type { InboxStore } from './inbox';
import { stableReference } from '../plaintextChatSessionStore';

// These are public identifiers from OneHook Admin's config.json. Member pool
// credentials are never accepted, even if the member has a similarly named role.
const issuer = 'https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_uuMBMzaxp';
const keys = createRemoteJWKSet(new URL(issuer + '/.well-known/jwks.json'));
export async function portalAdmin(authorization: string) {
  if (!authorization.startsWith('Bearer ')) return;
  const { payload } = await jwtVerify(authorization.slice(7), keys, {
    issuer, audience: '3nq2nom7s4o5lcnd2ldp3urmmi', algorithms: ['RS256'], requiredClaims: ['sub', 'exp'],
  });
  const groups = payload['cognito:groups'];
  if (payload.token_use === 'id' && payload.sub && Array.isArray(groups) && groups.includes('portal-superadmins')) {
    return stableReference(payload.sub);
  }
}

export class ReviewProblem extends Error {
  constructor(readonly status: 400 | 409) { super('Review request rejected'); }
}
export interface AdminInbox {
  review(body: unknown, actor: string): Promise<ReviewChatFeedbackResponseContent>;
}

export class TicketDesk implements AdminInbox {
  constructor(private readonly container: ContainerClient, private readonly store: InboxStore, private readonly keys: Receipts) {}
  private decode(kind: string, input: unknown) {
    if (typeof input !== 'string' || input.length > 4096) throw new ReviewProblem(400);
    try { return this.keys.open('admin:' + kind, input); } catch { throw new ReviewProblem(400); }
  }
  async review(body: unknown, actor: string): Promise<ReviewChatFeedbackResponseContent> {
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(key => !['cursor', 'resolve'].includes(key))) throw new ReviewProblem(400);
    const { cursor, resolve } = body as { cursor?: unknown; resolve?: unknown };
    if (resolve !== undefined) {
      if (cursor !== undefined) throw new ReviewProblem(400);
      const { path, etag } = this.decode('resolve', resolve);
      const row = await this.store.read(path);
      if (!row?.data.ticket || row.etag !== etag || row.data.ticket.status !== 'open') throw new ReviewProblem(409);
      const ticket = { ...row.data.ticket, status: 'resolved' };
      if (!await this.store.write(path, { ...row.data, ticket }, etag)) throw new ReviewProblem(409);
      console.info('Admin resolved feedback', { actor, ticket: ticket.id });
      return { tickets: [] };
    }
    const continuationToken = cursor === undefined ? undefined : this.decode('cursor', cursor).value;
    const pages = this.container.listBlobsFlat({ prefix: 'feedback/', includeMetadata: true })
      .byPage({ maxPageSize: 50, ...(continuationToken && { continuationToken }) });
    const tickets: FeedbackTicket[] = [];
    const { value } = await pages.next();
    if (!value) return { tickets };
    const open = value.segment.blobItems.filter((entry: { metadata?: {status?: string} }) => entry.metadata?.status === 'open');
    for (let i = 0; i < open.length; i += 6) {
      const batch = await Promise.all(open.slice(i, i + 6).map(async ({ name }: { name: string }) => {
        const record = await this.store.read(name);
        const ticket = record?.data.ticket;
        if (ticket?.status !== 'open' || !record) return;
        const { id, at, scenario, scope, finding, review, priority, reproduce, prompt, helpful, hasDetail } = ticket;
        return { id, at, scenario, scope, finding, review, priority, reproduce, prompt, helpful, hasDetail,
          handle: this.keys.seal('admin:resolve', { path: name, etag: record.etag }) };
      }));
      for (const item of batch) if (item) tickets.push(item);
    }
    console.info('Admin reviewed feedback', { actor, count: tickets.length });
    return { tickets, ...(value.continuationToken && { cursor: this.keys.seal('admin:cursor', { value: value.continuationToken }) }) };
  }
}
