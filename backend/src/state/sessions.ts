import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import {
  type Append,
  type ChatSession,
  type ChatSessionMessage,
  type ChatSessionStoreOptions,
  type SessionStore,
  ChatSessionAccessError,
  ChatSessionLimitError,
  sessionBlobName,
  sessionAttachmentIds,
  parseSession,
  stableReference,
} from '../plaintextChatSessionStore';
import { type Change, Documents, conflict, failure } from './database';

export interface Head extends Omit<ChatSession, 'messages'> {
  ids: string[];
  fence?: { owner: string; until: number };
}
export interface Directory {
  heads: Head[];
  removing?: string[];
}
export const directoryId = 'chats';
type Version = { value: Directory; etag: string };
type Snapshot = { version: Version; session: ChatSession };
export const exchangeKey = (session: string, id: string) =>
  'e-' + stableReference(JSON.stringify([session, id]));
export const pages = (session: ChatSession): Head => {
  const { messages, ...summary } = session;
  if (
    messages.length % 2 ||
    messages.some((m, i) =>
      i % 2 ? m.role !== 'assistant' || m.exchangeId !== messages[i - 1]!.exchangeId : m.role !== 'user',
    )
  )
    throw failure(503);
  return {
    ...summary,
    ids: messages.flatMap((m, i) => (i % 2 ? [exchangeKey(session.sessionId, m.exchangeId)] : [])),
  };
};
const locked = (head: Head) => !!head.fence && head.fence.until > Date.now();
const summary = ({ ids, fence, ...s }: Head) => s;

// A single encrypted directory is the per-member quota and ordering boundary.
// Exchange documents never change. Version conflicts reload a coherent view.
export class CosmosSessions implements SessionStore {
  readonly atomicQuota = true;
  // Cache ciphertext only after a successful conditional write. Every GET
  // validates the current authoritative directory and the exact ETag first.
  private recent = new Map<string, { etag: string; ref: string; data: string; expire: NodeJS.Timeout }>();
  private bytes = 0;
  private forget(pk: string) {
    const previous = this.recent.get(pk);
    if (!previous) return;
    this.bytes -= previous.data.length;
    clearTimeout(previous.expire);
    this.recent.delete(pk);
  }
  private remember(pk: string, etag: string, data: string, sessionId: string) {
    this.forget(pk);
    if (data.length > 512 * 1024) return;
    while (this.bytes + data.length > 8 * 1024 * 1024) this.forget(this.recent.keys().next().value!);
    this.bytes += data.length;
    const expire = setTimeout(() => this.forget(pk), 45000);
    expire.unref();
    this.recent.set(pk, { etag, data, ref: stableReference(sessionId), expire });
  }
  private snapshots = new WeakMap<ChatSession, { pk: string; snapshot: Snapshot }>();
  constructor(
    readonly docs: Documents,
    private options: ChatSessionStoreOptions = {},
    private ensure: (pk: string) => Promise<void> = async () => {},
  ) {}
  private async directory(pk: string): Promise<Version> {
    await this.ensure(pk);
    const row = await this.docs.db.read(pk, directoryId);
    if (!row) return { value: { heads: [] }, etag: '*' };
    const value = await this.docs.open<Directory>(row, pk, directoryId, 'directory');
    if (value.removing?.length) {
      // A 200-message policy can need 101 operations. Resume the final batch
      // before allowing any subsequent write, even after a process restart.
      const { removing, ...next } = value;
      try {
        await this.save(
          pk,
          { value: next, etag: row._etag },
          removing.map((drop) => ({ drop })),
        );
      } catch (e) {
        if (!conflict(e)) throw e;
      }
      return this.directory(pk);
    }
    return { value, etag: row._etag };
  }
  private async save(pk: string, version: Version, extra: Change[] = []) {
    const put = await this.docs.pack(pk, directoryId, 'directory', version.value);
    const etag = await this.docs.db.commit(pk, [{ put, expect: version.etag }, ...extra]);
    this.forget(pk);
    return etag;
  }
  private async hydrate(pk: string, head: Head): Promise<ChatSession> {
    const rows = await this.docs.db.many(pk, head.ids);
    const map = new Map(rows.map((row) => [row.id, row]));
    const pairs = await Promise.all(
      head.ids.map(async (id) => {
        const row = map.get(id);
        if (!row) throw failure(412); // A concurrent trim or delete may have won.
        const pair = await this.docs.open<ChatSessionMessage[]>(row, pk, id, 'exchange');
        if (
          pair.length !== 2 ||
          pair[0]?.role !== 'user' ||
          pair[1]?.role !== 'assistant' ||
          pair[0].exchangeId !== pair[1].exchangeId ||
          exchangeKey(head.sessionId, pair[0].exchangeId) !== id
        )
          throw failure(503);
        return pair;
      }),
    );
    return parseSession({ ...summary(head), messages: pairs.flat() });
  }
  private async files(subject: string, session: ChatSession) {
    const ids = sessionAttachmentIds(session);
    if (ids.length)
      await this.options.onSessionDeleted?.(subject, ids).catch(() => console.warn('Session cleanup failed'));
  }
  async list(subject: string) {
    const { value } = await this.directory(stableReference(subject));
    for (const head of value.heads)
      if (Date.parse(head.expiresAt) <= Date.now()) await this.remove(subject, head.sessionId, true);
    return value.heads
      .filter((h) => Date.parse(h.expiresAt) > Date.now())
      .map((h) => ({
        sessionId: h.sessionId,
        createdAt: h.createdAt,
        updatedAt: h.updatedAt,
        expiresAt: h.expiresAt,
        scope: h.matchId ? ('connection' as const) : ('product' as const),
        messageCount: h.ids.length * 2,
      }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  async get(subject: string, sessionId: string) {
    sessionBlobName(subject, sessionId);
    const pk = stableReference(subject);
    for (let attempt = 0; attempt < 5; attempt++) {
      const version = await this.directory(pk);
      const head = version.value.heads.find((x) => x.sessionId === sessionId);
      if (!head) return;
      if (Date.parse(head.expiresAt) <= Date.now()) {
        await this.remove(subject, sessionId, true);
        return;
      }
      try {
        const hit = this.recent.get(pk);
        const session =
          hit?.etag === version.etag && hit.ref === stableReference(sessionId)
            ? parseSession((await this.docs.keys()).open('hot-v1/' + pk + '/' + version.etag, hit.data))
            : await this.hydrate(pk, head);
        if (session.sessionId !== head.sessionId || session.matchId !== head.matchId) throw failure(503);
        this.snapshots.set(session, { pk, snapshot: { version, session: structuredClone(session) } });
        return session;
      } catch (e) {
        if (!conflict(e)) throw e;
      }
    }
    throw failure(503);
  }
  async appendExchange(input: Append): Promise<ChatSession> {
    const sessionId = input.sessionId ?? input.exchangeId,
      pk = stableReference(input.subject);
    sessionBlobName(input.subject, sessionId);
    const prior = input.base && this.snapshots.get(input.base);
    const key = exchangeKey(sessionId, input.exchangeId);
    for (let attempt = 0; attempt < 12; attempt++) {
      try {
        const cached =
          attempt === 0 && prior?.pk === pk && prior.snapshot.session.sessionId === sessionId
            ? prior.snapshot
            : undefined;
        // A new, empty partition needs no quota or directory pre-read. A
        // concurrent winner or an existing chat forces a normal reload.
        const create = attempt === 0 && !input.sessionId;
        if (create) await this.ensure(pk);
        const version: Version = cached
          ? structuredClone(cached.version)
          : create
            ? { value: { heads: [] }, etag: '*' }
            : await this.directory(pk);
        const heads = version.value.heads,
          head = heads.find((h) => h.sessionId === sessionId);
        if ((input.sessionId && !head) || (head && head.matchId !== input.matchId))
          throw new ChatSessionAccessError('Session unavailable');
        if (head && Date.parse(head.expiresAt) <= Date.now())
          throw new ChatSessionAccessError('Session expired');
        if (!head && heads.length >= input.policy.maxSessions)
          throw new ChatSessionLimitError('Tier session limit reached');
        const base = cached?.session ?? (head ? await this.hydrate(pk, head) : undefined);
        if (base && head?.ids.includes(key)) return base;
        const now = new Date().toISOString();
        const pair: ChatSessionMessage[] = [
          {
            role: 'user',
            content: input.userMessage,
            createdAt: now,
            exchangeId: input.exchangeId,
            ...(input.userAttachments?.length && { attachments: input.userAttachments }),
          },
          {
            role: 'assistant',
            content: input.assistantMessage,
            createdAt: now,
            exchangeId: input.exchangeId,
            ...(input.nextStep && { nextStep: input.nextStep }),
            ...(input.feedbackProof && { feedbackProof: input.feedbackProof }),
            ...(input.restricted && { restricted: true }),
            ...(input.assistantMood && { mood: input.assistantMood }),
          },
        ];
        const messages = [...(base?.messages ?? []), ...pair];
        const dropped = messages.splice(
          0,
          Math.max(0, messages.length - 2 * Math.floor(input.policy.maxMessages / 2)),
        );
        const session: ChatSession = {
          sessionId,
          ...(input.matchId && { matchId: input.matchId }),
          createdAt: base?.createdAt ?? now,
          updatedAt: now,
          expiresAt: new Date(Date.now() + input.policy.retentionDays * 86400000).toISOString(),
          messages,
        };
        if (head) Object.assign(head, pages(session));
        else heads.push(pages(session));
        const put = await this.docs.pack(pk, key, 'exchange', pair);
        const trims = dropped.flatMap((m, i) =>
          i % 2 ? [{ drop: exchangeKey(sessionId, m.exchangeId) }] : [],
        );
        const extra: Change[] = [{ put, expect: '*' }, ...trims];
        if (extra.length > 99) version.value.removing = trims.slice(98).map((t) => t.drop);
        const etag = await this.save(pk, version, extra.slice(0, 99));
        if (version.value.removing) await this.directory(pk);
        else if (etag) {
          const data = (await this.docs.keys()).seal('hot-v1/' + pk + '/' + etag, session);
          this.remember(pk, etag, data, sessionId);
        }
        if (dropped.length) await this.files(input.subject, { ...session, messages: dropped });
        return session;
      } catch (e) {
        if (!conflict(e)) throw e;
        await wait(3 + Math.random() * Math.min(160, 5 * 2 ** attempt));
      }
    }
    throw failure(503);
  }
  async delete(subject: string, sessionId: string) {
    return this.remove(subject, sessionId, false);
  }
  private async remove(subject: string, sessionId: string, expired: boolean) {
    sessionBlobName(subject, sessionId);
    const pk = stableReference(subject);
    const deadline = Date.now() + 16500;
    while (Date.now() < deadline) {
      const version = await this.directory(pk);
      const head = version.value.heads.find((h) => h.sessionId === sessionId);
      if (!head || (expired && Date.parse(head.expiresAt) > Date.now())) return;
      if (locked(head)) {
        await wait(40);
        continue;
      }
      try {
        const session = await this.hydrate(pk, head);
        version.value.heads = version.value.heads.filter((h) => h !== head);
        await this.drop(pk, version, head);
        await this.files(subject, session);
        return;
      } catch (e) {
        if (!conflict(e)) throw e;
      }
    }
    throw failure(503);
  }
  private async drop(pk: string, version: Version, head: Head) {
    if (head.ids.length > 99) version.value.removing = head.ids.slice(99);
    await this.save(
      pk,
      version,
      head.ids.slice(0, 99).map((drop) => ({ drop })),
    );
    if (version.value.removing) await this.directory(pk);
  }
  async sweep(pk: string, cleanup: (ids: string[]) => Promise<void>) {
    // No raw account identifier is needed by the scheduled pass.
    for (let i = 0; i < 100; i++) {
      const version = await this.directory(pk);
      const head = version.value.heads.find((h) => !locked(h) && Date.parse(h.expiresAt) <= Date.now());
      if (!head) return;
      try {
        const session = await this.hydrate(pk, head);
        version.value.heads = version.value.heads.filter((h) => h !== head);
        await this.drop(pk, version, head);
        await cleanup(sessionAttachmentIds(session));
      } catch (e) {
        if (!conflict(e)) throw e;
      }
    }
  }
  // The fence and the session share a conditional write. A late release can
  // never unlock another replica. It expires if the original caller dies.
  async protect(subject: string, sessionId: string) {
    const pk = stableReference(subject),
      owner = randomUUID();
    const change = async (mode: 'claim' | 'renew' | 'release') => {
      const deadline = Date.now() + 16500;
      while (Date.now() < deadline) {
        const version = await this.directory(pk);
        const head = version.value.heads.find((h) => h.sessionId === sessionId);
        if (!head) return false;
        if (mode === 'claim' && locked(head)) {
          await wait(40);
          continue;
        }
        if (mode !== 'claim' && head.fence?.owner !== owner) return false;
        if (mode === 'release') delete head.fence;
        else head.fence = { owner, until: Date.now() + 15000 };
        try {
          await this.save(pk, version);
          return true;
        } catch (e) {
          if (!conflict(e)) throw e;
        }
      }
      throw failure(503);
    };
    if (!(await change('claim'))) return;
    const timer = setInterval(
      () => void change('renew').catch(() => console.warn('State fence renewal failed')),
      5000,
    );
    timer.unref();
    return async () => {
      clearInterval(timer);
      await change('release').catch(() => console.warn('State fence release failed'));
    };
  }
  eraseUser(subject: string) {
    this.forget(stableReference(subject));
    return this.docs.db.erase(stableReference(subject));
  }
}
