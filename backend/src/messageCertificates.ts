import { createHash, createPublicKey, timingSafeEqual, verify, type KeyObject } from 'node:crypto';
import {
  CertifiedMessageKind,
  type CertifiedAttachment as WireCertifiedAttachment,
  type CertifiedMessage,
} from 'onehook-api-client';
import { createOneHookApiClient, OneHookSigningError, type OneHookApiOptions } from './oneHookApiClient';

/**
 * Message certificates (OneHookBackend docs/message-franking.md §6, §7): the only way match-chat messages
 * reach Mr OneHook.
 *
 * Chat is end-to-end encrypted, so Mr OneHook cannot read a message itself, and text an app writes proves
 * nothing: a modified app could make messages up, relabel the partner's messages as the member's own, or
 * send the partner's messages although the partner turned off sharing with Mr OneHook (`restrictMrOneHook`).
 * Instead the app reveals the selected messages to the Chat service (`CertifyMessages`), which checks each
 * one against the commitment its sender's app stored when sending it, enforces `restrictMrOneHook`, renders
 * the message text `T(m)` and signs a certificate: a compact JWS (ES256, a per-stage AWS KMS key) naming the
 * caller (`sub`), the match, and for every message its id, time, sender (`self` / `match`, relative to
 * `sub`), kind, text and, for a file, its SHA-256.
 *
 * This module accepts a certificate only when ALL of the following hold, and otherwise throws
 * {@link MessageCertificateError} (the routes answer `403 MESSAGE_CERTIFICATE_INVALID`):
 *
 *  - compact JWS; header `alg` is `ES256` (nothing else, never `none`), `kid` names a key of the Chat
 *    service's JWKS, `typ` (if present) is `JWT`, no `crit`; the P-256 signature (64 bytes, r || s) verifies;
 *  - payload `aud` is `mr-onehook`, `purpose` is `mr_onehook`, `iss` is `onehook-chat-<stage>`;
 *  - `sub` is the authenticated caller and `matchId` the request's match;
 *  - `exp` is in the future and `iat` is not, both within {@link CLOCK_SKEW_SECONDS}; the lifetime
 *    (`exp - iat`) is at most {@link MAX_CERTIFICATE_LIFETIME_SECONDS};
 *  - every item is well formed (`messageId`, `sentAt` epoch ms, `sender` self|match, a known `kind`, `text`,
 *    and `attachment` only on a file kind); across the certificates of one list there is no `messageId` twice,
 *    and across both lists of a chat turn (`ephemeralMessageContext.certificates`, `attachmentCertificates`)
 *    at most {@link MAX_CERTIFIED_ITEMS} unique messages, a message in both lists with identical items
 *    ({@link mergeCertifiedItems}).
 *
 * Keys come from `MESSAGE_CERTIFICATE_JWKS` (a JWKS as JSON; tests and pinned deployments) or from Chat's
 * IAM-only `GET /chat/message-certificates/keys` (the generated `onehook-api-client` operation
 * `GetMessageCertificateKeys`, SigV4-signed), cached for 10 minutes and fetched again once
 * when a certificate names an unknown `kid` (key rotation). Certificates and message texts are never logged.
 */

export const CERTIFICATE_AUDIENCE = 'mr-onehook';
export const CERTIFICATE_PURPOSE = 'mr_onehook';
export const CERTIFICATE_ISSUER_PREFIX = 'onehook-chat-';
/** At most this many certificates in one `ephemeralMessageContext`. */
export const MAX_CERTIFICATES = 8;
/** At most this many certificates in a chat turn's `attachmentCertificates` (they bind match-chat files). */
export const MAX_ATTACHMENT_CERTIFICATES = 3;
/** At most this many certified messages in one request, across its certificates (unique `messageId`s). */
export const MAX_CERTIFIED_ITEMS = 30;
/** Clock difference tolerated between the Chat service and this one. */
export const CLOCK_SKEW_SECONDS = 60;
/** Chat signs `mr_onehook` certificates for 15 minutes. */
export const MAX_CERTIFICATE_LIFETIME_SECONDS = 15 * 60;
/** Longest compact JWS accepted (the chat route's JSON body is 256 KB in total). */
export const MAX_CERTIFICATE_LENGTH = 256 * 1024;
export const JWKS_CACHE_MS = 10 * 60_000;
/** A forced refetch for an unknown `kid` happens at most this often, so made-up kids cannot flood Chat. */
export const JWKS_MIN_REFETCH_MS = 30_000;

/**
 * The certificate item shapes are the backend's generated ones (onehook-api-client, Chat `CertifyMessages`
 * output): `CertifiedMessage` (`messageId`, `sentAt` epoch ms, `sender` `self` / `match` relative to `sub`,
 * `kind`, `text` = `T(m)`, optional `attachment`) and `CertifiedAttachment` (`sha256` unpadded base64url of the
 * plaintext file bytes, `mime`, `name`, `size`).
 */
export type CertifiedKind = CertifiedMessageKind;
export type CertifiedItem = CertifiedMessage;
export type CertifiedAttachment = WireCertifiedAttachment;

export const CERTIFIED_KINDS: readonly CertifiedKind[] = Object.values(CertifiedMessageKind);
/** Kinds whose item may carry `attachment` (a file in the message's envelope). */
export const ATTACHMENT_KINDS: ReadonlySet<CertifiedKind> = new Set<CertifiedKind>(['photo', 'video', 'voice_note', 'file', 'attachment']);

/** Why a certificate was refused. For tests and metrics; never shown to the caller, never logged with content. */
export type CertificateRejection =
  | 'MALFORMED' | 'ALGORITHM' | 'UNKNOWN_KEY' | 'SIGNATURE' | 'ISSUER' | 'AUDIENCE' | 'PURPOSE' | 'SUBJECT' | 'MATCH'
  | 'EXPIRED' | 'NOT_YET_VALID' | 'LIFETIME' | 'ITEMS' | 'TOO_MANY_ITEMS' | 'DUPLICATE_MESSAGE' | 'TOO_MANY_CERTIFICATES'
  /** A chat turn's match-chat file has no certified item for its message (an unbound file). */
  | 'ATTACHMENT_NOT_CERTIFIED';

/** A certificate was refused: `403 MESSAGE_CERTIFICATE_INVALID`. */
export class MessageCertificateError extends Error {
  constructor(readonly reason: CertificateRejection) {
    super(`Message certificate refused: ${reason}`);
    this.name = 'MessageCertificateError';
  }
}

/** The verifying keys could not be loaded (Chat unreachable, nothing configured): a 503, not the caller's fault. */
export class MessageCertificateKeysUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MessageCertificateKeysUnavailableError';
  }
}

export interface CertificateExpectation {
  /** The authenticated caller (`sub` of their verified token). */
  subject: string;
  /** The request's match. */
  matchId: string;
  /** At most this many items in total (`EPHEMERAL_CONTEXT_MAX_MESSAGES`); never more than {@link MAX_CERTIFIED_ITEMS}. */
  maxItems?: number;
}

export interface MessageCertificateVerifier {
  /**
   * Verifies every certificate and returns their items (certificate order, then item order). Throws
   * {@link MessageCertificateError} or {@link MessageCertificateKeysUnavailableError}.
   */
  verify(certificates: readonly string[], expected: CertificateExpectation): Promise<CertifiedItem[]>;
}

/** Used when nothing is configured: every certificate request is a 503. */
export const unavailableCertificateVerifier: MessageCertificateVerifier = {
  verify: async () => {
    throw new MessageCertificateKeysUnavailableError('Message certificate keys are not configured');
  },
};

// ── Keys ──────────────────────────────────────────────────────────────────────

/** Parses a JWKS into ES256 verifying keys by `kid`. Keys that are not P-256 signing keys are skipped. */
export function parseJwks(value: unknown): Map<string, KeyObject> {
  const keys = new Map<string, KeyObject>();
  const list = isRecord(value) && Array.isArray(value.keys) ? value.keys : undefined;
  if (!list) throw new Error('Invalid JWKS');
  for (const jwk of list) {
    if (!isRecord(jwk) || jwk.kty !== 'EC' || jwk.crv !== 'P-256') continue;
    if (typeof jwk.kid !== 'string' || jwk.kid.length === 0 || jwk.kid.length > 256) continue;
    if (typeof jwk.x !== 'string' || typeof jwk.y !== 'string' || 'd' in jwk) continue;
    if (jwk.alg !== undefined && jwk.alg !== 'ES256') continue;
    if (jwk.use !== undefined && jwk.use !== 'sig') continue;
    try {
      keys.set(jwk.kid, createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, format: 'jwk' }));
    } catch {
      // Not a point on the curve: skipped like any other unusable key.
    }
  }
  return keys;
}

export interface KeySource {
  /** The key with this `kid`, or undefined when the JWKS (after at most one refetch) has none. */
  key(kid: string): Promise<KeyObject | undefined>;
}

/** A fixed JWKS (`MESSAGE_CERTIFICATE_JWKS`). */
export class StaticKeySource implements KeySource {
  private readonly keys: Map<string, KeyObject>;

  constructor(jwks: unknown) {
    this.keys = parseJwks(jwks);
    if (this.keys.size === 0) throw new Error('JWKS has no ES256 P-256 key');
  }

  async key(kid: string): Promise<KeyObject | undefined> {
    return this.keys.get(kid);
  }
}

/**
 * The Chat service's JWKS, fetched on first use and cached for {@link JWKS_CACHE_MS}. An unknown `kid`
 * triggers one refetch (at most every {@link JWKS_MIN_REFETCH_MS}). When a refresh fails, the keys already
 * held stay in use; with none at all, {@link MessageCertificateKeysUnavailableError}.
 */
export class FetchedKeySource implements KeySource {
  private keys: Map<string, KeyObject> | undefined;
  private fetchedAt = 0;
  private inflight: Promise<void> | undefined;

  constructor(
    private readonly load: () => Promise<unknown>,
    private readonly now: () => number = Date.now,
    private readonly cacheMs = JWKS_CACHE_MS,
    private readonly minRefetchMs = JWKS_MIN_REFETCH_MS,
  ) {}

  async key(kid: string): Promise<KeyObject | undefined> {
    if (!this.keys || this.now() - this.fetchedAt >= this.cacheMs) await this.refresh();
    const found = this.keys?.get(kid);
    if (found) return found;
    if (this.now() - this.fetchedAt >= this.minRefetchMs) {
      await this.refresh();
      return this.keys?.get(kid);
    }
    return undefined;
  }

  private refresh(): Promise<void> {
    this.inflight ??= (async () => {
      try {
        const keys = parseJwks(await this.load());
        this.keys = keys;
        this.fetchedAt = this.now();
      } catch (error: unknown) {
        if (!this.keys) {
          throw new MessageCertificateKeysUnavailableError(
            `Message certificate keys could not be loaded: ${error instanceof Error ? error.name : 'unknown error'}`);
        }
        // Keep the keys we have; try again on the next miss or after the cache period.
        this.fetchedAt = this.now();
        console.warn('Message certificate key refresh failed; keeping the cached keys', {
          errorType: error instanceof Error ? error.name : 'UnknownError',
        });
      } finally {
        this.inflight = undefined;
      }
    })();
    return this.inflight;
  }
}

/**
 * Chat's `GetMessageCertificateKeys` (IAM only, `GET /chat/message-certificates/keys`) through the generated
 * `onehook-api-client` operation, SigV4-signed like every other OneHook backend call (./oneHookApiClient.ts).
 * Returns the JWKS (`{ keys }`) for {@link parseJwks}. A signing failure (no AWS credentials) is
 * {@link MessageCertificateKeysUnavailableError}; any other failure is rethrown for {@link FetchedKeySource}.
 */
export function chatKeysLoader(options: OneHookApiOptions): () => Promise<unknown> {
  const api = createOneHookApiClient(options);
  return async () => {
    try {
      const { keys } = await api.getMessageCertificateKeys({});
      return { keys };
    } catch (error: unknown) {
      if (error instanceof OneHookSigningError) throw new MessageCertificateKeysUnavailableError(error.message);
      throw error;
    }
  };
}

// ── Verification ──────────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const SHA256_BASE64URL = /^[A-Za-z0-9_-]{43}$/;

function decodeSegment(segment: string): Buffer {
  if (!BASE64URL.test(segment) || segment.length % 4 === 1) throw new MessageCertificateError('MALFORMED');
  return Buffer.from(segment, 'base64url');
}

function decodeJson(segment: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeSegment(segment).toString('utf8'));
  } catch (error) {
    if (error instanceof MessageCertificateError) throw error;
    throw new MessageCertificateError('MALFORMED');
  }
  if (!isRecord(parsed)) throw new MessageCertificateError('MALFORMED');
  return parsed;
}

function safeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function parseAttachment(value: unknown): CertifiedAttachment {
  if (!isRecord(value)) throw new MessageCertificateError('ITEMS');
  const attachment: CertifiedAttachment = {};
  if (value.sha256 !== undefined) {
    if (typeof value.sha256 !== 'string' || !SHA256_BASE64URL.test(value.sha256)) throw new MessageCertificateError('ITEMS');
    attachment.sha256 = value.sha256;
  }
  for (const key of ['mime', 'name'] as const) {
    if (value[key] === undefined) continue;
    const text = value[key];
    if (typeof text !== 'string' || text.length > 1024) throw new MessageCertificateError('ITEMS');
    attachment[key] = text;
  }
  if (value.size !== undefined) {
    if (!safeInteger(value.size) || value.size < 0) throw new MessageCertificateError('ITEMS');
    attachment.size = value.size;
  }
  return attachment;
}

function parseItem(value: unknown): CertifiedItem {
  if (!isRecord(value)) throw new MessageCertificateError('ITEMS');
  const { messageId, sentAt, sender, kind, text } = value;
  if (typeof messageId !== 'string' || messageId.length === 0 || messageId.length > 256) throw new MessageCertificateError('ITEMS');
  if (!safeInteger(sentAt) || sentAt <= 0) throw new MessageCertificateError('ITEMS');
  if (sender !== 'self' && sender !== 'match') throw new MessageCertificateError('ITEMS');
  if (typeof kind !== 'string' || !(CERTIFIED_KINDS as readonly string[]).includes(kind)) throw new MessageCertificateError('ITEMS');
  if (typeof text !== 'string') throw new MessageCertificateError('ITEMS');
  const item: CertifiedItem = { messageId, sentAt, sender, kind: kind as CertifiedKind, text };
  if (value.attachment !== undefined) {
    if (!ATTACHMENT_KINDS.has(item.kind)) throw new MessageCertificateError('ITEMS');
    item.attachment = parseAttachment(value.attachment);
  }
  return item;
}

export class Es256CertificateVerifier implements MessageCertificateVerifier {
  constructor(
    private readonly keys: KeySource,
    private readonly now: () => number = Date.now,
  ) {}

  async verify(certificates: readonly string[], expected: CertificateExpectation): Promise<CertifiedItem[]> {
    if (certificates.length < 1 || certificates.length > MAX_CERTIFICATES) throw new MessageCertificateError('TOO_MANY_CERTIFICATES');
    const maxItems = Math.min(expected.maxItems ?? MAX_CERTIFIED_ITEMS, MAX_CERTIFIED_ITEMS);
    const items: CertifiedItem[] = [];
    const seen = new Set<string>();
    for (const certificate of certificates) {
      for (const item of await this.verifyOne(certificate, expected)) {
        if (seen.has(item.messageId)) throw new MessageCertificateError('DUPLICATE_MESSAGE');
        seen.add(item.messageId);
        items.push(item);
        if (items.length > maxItems) throw new MessageCertificateError('TOO_MANY_ITEMS');
      }
    }
    return items;
  }

  private async verifyOne(certificate: string, expected: CertificateExpectation): Promise<CertifiedItem[]> {
    if (typeof certificate !== 'string' || certificate.length > MAX_CERTIFICATE_LENGTH) throw new MessageCertificateError('MALFORMED');
    const parts = certificate.split('.');
    if (parts.length !== 3) throw new MessageCertificateError('MALFORMED');
    const [encodedHeader, encodedPayload, encodedSignature] = parts as [string, string, string];
    if (!parts.every((part) => BASE64URL.test(part))) throw new MessageCertificateError('MALFORMED');

    const header = decodeJson(encodedHeader);
    if (header.alg !== 'ES256') throw new MessageCertificateError('ALGORITHM');
    if (header.crit !== undefined || (header.typ !== undefined && header.typ !== 'JWT')) throw new MessageCertificateError('MALFORMED');
    if (typeof header.kid !== 'string' || header.kid.length === 0) throw new MessageCertificateError('UNKNOWN_KEY');
    const signature = decodeSegment(encodedSignature);
    if (signature.length !== 64) throw new MessageCertificateError('SIGNATURE');

    const key = await this.keys.key(header.kid);
    if (!key) throw new MessageCertificateError('UNKNOWN_KEY');
    const signed = Buffer.from(`${encodedHeader}.${encodedPayload}`, 'ascii');
    if (!verify('sha256', signed, { key, dsaEncoding: 'ieee-p1363' }, signature)) throw new MessageCertificateError('SIGNATURE');

    // Signed by Chat: now the claims.
    const payload = decodeJson(encodedPayload);
    if (typeof payload.iss !== 'string' || !payload.iss.startsWith(CERTIFICATE_ISSUER_PREFIX)) throw new MessageCertificateError('ISSUER');
    if (payload.aud !== CERTIFICATE_AUDIENCE) throw new MessageCertificateError('AUDIENCE');
    if (payload.purpose !== CERTIFICATE_PURPOSE) throw new MessageCertificateError('PURPOSE');
    if (typeof payload.sub !== 'string' || payload.sub !== expected.subject) throw new MessageCertificateError('SUBJECT');
    if (typeof payload.matchId !== 'string' || payload.matchId !== expected.matchId) throw new MessageCertificateError('MATCH');
    const nowSeconds = Math.floor(this.now() / 1000);
    if (!safeInteger(payload.iat) || !safeInteger(payload.exp)) throw new MessageCertificateError('MALFORMED');
    if (payload.exp + CLOCK_SKEW_SECONDS <= nowSeconds) throw new MessageCertificateError('EXPIRED');
    if (payload.iat - CLOCK_SKEW_SECONDS > nowSeconds) throw new MessageCertificateError('NOT_YET_VALID');
    if (payload.exp <= payload.iat || payload.exp - payload.iat > MAX_CERTIFICATE_LIFETIME_SECONDS) throw new MessageCertificateError('LIFETIME');
    if (!Array.isArray(payload.items) || payload.items.length === 0) throw new MessageCertificateError('ITEMS');
    if (payload.items.length > MAX_CERTIFIED_ITEMS) throw new MessageCertificateError('TOO_MANY_ITEMS');
    const items = payload.items.map(parseItem);
    // A message is sent before it is certified.
    if (items.some((item) => item.sentAt > (payload.iat as number + CLOCK_SKEW_SECONDS) * 1000)) throw new MessageCertificateError('ITEMS');
    return items;
  }
}

function sameAttachment(a: CertifiedAttachment | undefined, b: CertifiedAttachment | undefined): boolean {
  if (!a || !b) return a === b;
  return a.sha256 === b.sha256 && a.mime === b.mime && a.name === b.name && a.size === b.size;
}

/** Both items say the same about the same message (the same message certified twice). */
export function sameCertifiedItem(a: CertifiedItem, b: CertifiedItem): boolean {
  return a.messageId === b.messageId && a.sentAt === b.sentAt && a.sender === b.sender && a.kind === b.kind
    && a.text === b.text && sameAttachment(a.attachment, b.attachment);
}

/**
 * The verified items of one chat turn by `messageId`, from several lists (each already verified, so each free
 * of repeats): `ephemeralMessageContext.certificates` and `attachmentCertificates`. A message in more than one
 * list is fine when the items are identical ({@link sameCertifiedItem}); a different item for the same message
 * is `DUPLICATE_MESSAGE`. At most `maxItems` (never more than {@link MAX_CERTIFIED_ITEMS}) unique messages in
 * total, else `TOO_MANY_ITEMS`.
 */
export function mergeCertifiedItems(
  lists: ReadonlyArray<readonly CertifiedItem[]>,
  maxItems = MAX_CERTIFIED_ITEMS,
): Map<string, CertifiedItem> {
  const limit = Math.min(maxItems, MAX_CERTIFIED_ITEMS);
  const byMessage = new Map<string, CertifiedItem>();
  for (const items of lists) {
    for (const item of items) {
      const known = byMessage.get(item.messageId);
      if (known) {
        if (!sameCertifiedItem(known, item)) throw new MessageCertificateError('DUPLICATE_MESSAGE');
        continue;
      }
      byMessage.set(item.messageId, item);
      if (byMessage.size > limit) throw new MessageCertificateError('TOO_MANY_ITEMS');
    }
  }
  return byMessage;
}

// ── Wiring ────────────────────────────────────────────────────────────────────

export interface MessageCertificateSettings {
  /** `MESSAGE_CERTIFICATE_JWKS`: a JWKS as JSON. Takes precedence over fetching. */
  jwks: string;
  /** `ONEHOOK_CHAT_API_URL`: Chat's execute-api invoke URL with stage (SigV4 signs `Host`). */
  chatApiUrl: string;
}

/**
 * The verifier for this deployment: the configured JWKS when `MESSAGE_CERTIFICATE_JWKS` is set, else Chat's
 * key endpoint when `ONEHOOK_CHAT_API_URL` is set, else {@link unavailableCertificateVerifier} (every request
 * that carries certificates is a 503). `problem` says why certificates cannot be verified, for a startup warning.
 */
export function createMessageCertificateVerifier(
  settings: MessageCertificateSettings,
  transport: Omit<OneHookApiOptions, 'baseUrl'>,
): { verifier: MessageCertificateVerifier; source: 'configured' | 'chat' | 'none'; problem?: string } {
  if (settings.jwks.trim()) {
    try {
      return { verifier: new Es256CertificateVerifier(new StaticKeySource(JSON.parse(settings.jwks))), source: 'configured' };
    } catch {
      return { verifier: unavailableCertificateVerifier, source: 'none', problem: 'MESSAGE_CERTIFICATE_JWKS is not a JWKS with an ES256 P-256 key' };
    }
  }
  if (settings.chatApiUrl) {
    const source = new FetchedKeySource(chatKeysLoader({ ...transport, baseUrl: settings.chatApiUrl }));
    return { verifier: new Es256CertificateVerifier(source), source: 'chat' };
  }
  return { verifier: unavailableCertificateVerifier, source: 'none', problem: 'needs MESSAGE_CERTIFICATE_JWKS or ONEHOOK_CHAT_API_URL' };
}

/** Unpadded base64url SHA-256 of `bytes` (the form `attachment.sha256` uses). */
export function sha256Base64Url(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('base64url');
}

/** Constant-time comparison of two `sha256Base64Url` values. */
export function sameDigest(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
