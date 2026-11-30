import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';

/**
 * Test message certificates, as the Chat service signs them (OneHookBackend docs/message-franking.md §6):
 * a compact JWS, ES256 over P-256, header `{alg, typ, kid}`, signature r || s. Keys are generated here with
 * node:crypto; nothing is fixed or secret.
 */
export interface CertificateKey {
  kid: string;
  privateKey: KeyObject;
  /** The public JWK as Chat's JWKS lists it. */
  jwk: Record<string, string>;
}

export function newCertificateKey(kid = `k-${randomUUID().slice(0, 8)}`): CertificateKey {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  return { kid, privateKey, jwk: { kty: 'EC', crv: 'P-256', x, y, kid, alg: 'ES256', use: 'sig' } };
}

export function jwksOf(...keys: CertificateKey[]): { keys: Array<Record<string, string>> } {
  return { keys: keys.map((k) => k.jwk) };
}

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** Signs any header and payload with `key` (ES256, r || s). */
export function signJws(key: CertificateKey, payload: unknown, header: Record<string, unknown> = {}): string {
  const encodedHeader = b64({ alg: 'ES256', typ: 'JWT', kid: key.kid, ...header });
  const encodedPayload = b64(payload);
  const signature = sign('sha256', Buffer.from(`${encodedHeader}.${encodedPayload}`), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${encodedHeader}.${encodedPayload}.${signature.toString('base64url')}`;
}

export interface TestItem {
  messageId: string;
  sentAt: number;
  sender: 'self' | 'match';
  kind: string;
  text: string;
  attachment?: Record<string, unknown>;
}

export function item(messageId: string, text: string, sender: 'self' | 'match' = 'match', extra: Partial<TestItem> = {}): TestItem {
  return { messageId, sentAt: Date.now() - 3_600_000, sender, kind: 'text', text, ...extra };
}

/** An attachment item for `bytes` (the file's SHA-256 as Chat certifies it). */
export function fileItem(messageId: string, bytes: Uint8Array, sender: 'self' | 'match' = 'match', mime = 'image/png'): TestItem {
  return item(messageId, '[Photo]', sender, {
    kind: 'photo',
    attachment: { sha256: createHash('sha256').update(bytes).digest('base64url'), mime, name: 'IMG_0001', size: bytes.length },
  });
}

/** A valid `mr_onehook` certificate for `sub` and `matchId`; `overrides` replace payload claims. */
export function certificate(
  key: CertificateKey,
  sub: string,
  matchId: string,
  items: TestItem[],
  overrides: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
): string {
  const iat = Math.floor(Date.now() / 1000);
  return signJws(key, {
    iss: 'onehook-chat-test', aud: 'mr-onehook', sub, matchId, purpose: 'mr_onehook',
    iat, exp: iat + 900, jti: randomUUID(), items, ...overrides,
  }, header);
}
