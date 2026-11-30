import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import {
  chatKeysLoader,
  createMessageCertificateVerifier,
  Es256CertificateVerifier,
  FetchedKeySource,
  mergeCertifiedItems,
  MessageCertificateError,
  MessageCertificateKeysUnavailableError,
  parseJwks,
  sameDigest,
  sha256Base64Url,
  StaticKeySource,
  unavailableCertificateVerifier,
  type CertificateRejection,
} from '../messageCertificates';
import { buildMessageExcerpts, fairAllowances, parseContextualChatInput } from '../contextTypes';
import { httpStatusOf } from '../oneHookApiClient';
import { certificate, fileItem, item, jwksOf, newCertificateKey, signJws } from './helpers/certificates';

const key = newCertificateKey('chat-key-1');
const other = newCertificateKey('chat-key-1'); // same kid, different key: a forgery
const ada = { subject: 'ada', matchId: 'm-1' };
const verifier = new Es256CertificateVerifier(new StaticKeySource(jwksOf(key)));

async function rejection(promise: Promise<unknown>): Promise<CertificateRejection> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof MessageCertificateError, `expected a MessageCertificateError, got ${String(error)}`);
    return error.reason;
  }
  assert.fail('the certificate was accepted');
}

test('a valid certificate yields its items, in order, across certificates', async () => {
  const first = certificate(key, 'ada', 'm-1', [item('a', 'Are you free Friday?', 'self'), item('b', 'Yes! 7pm?')]);
  const second = certificate(key, 'ada', 'm-1', [fileItem('c', Buffer.from('png'), 'match')]);
  const items = await verifier.verify([first, second], ada);
  assert.deepEqual(items.map((i) => [i.messageId, i.sender, i.kind, i.text]), [
    ['a', 'self', 'text', 'Are you free Friday?'],
    ['b', 'match', 'text', 'Yes! 7pm?'],
    ['c', 'match', 'photo', '[Photo]'],
  ]);
  assert.equal(items[2]!.attachment!.sha256, sha256Base64Url(Buffer.from('png')));
});

test('signature: a forged or altered certificate is refused', async () => {
  const good = certificate(key, 'ada', 'm-1', [item('a', 'hi')]);
  assert.equal(await rejection(verifier.verify([certificate(other, 'ada', 'm-1', [item('a', 'hi')])], ada)), 'SIGNATURE');
  // Someone else's payload under this signature.
  const [h, , s] = good.split('.');
  const forgedPayload = certificate(other, 'ada', 'm-1', [item('a', 'I said yes', 'self')]).split('.')[1];
  assert.equal(await rejection(verifier.verify([`${h}.${forgedPayload}.${s}`], ada)), 'SIGNATURE');
  // A DER signature (not JOSE r || s) and a truncated one.
  assert.equal(await rejection(verifier.verify([`${h}.${good.split('.')[1]}.${Buffer.alloc(70).toString('base64url')}`], ada)), 'SIGNATURE');
  assert.equal(await rejection(verifier.verify([good.slice(0, -4)], ada)), 'SIGNATURE');
});

test('algorithm: only ES256; none, HS256 and RS256 are refused before any key is used', async () => {
  for (const alg of ['none', 'HS256', 'RS256', 'ES384', 'ES256K']) {
    assert.equal(await rejection(verifier.verify([certificate(key, 'ada', 'm-1', [item('a', 'hi')], {}, { alg })], ada)), 'ALGORITHM', alg);
  }
  assert.equal(await rejection(verifier.verify([certificate(key, 'ada', 'm-1', [item('a', 'hi')], {}, { crit: ['b64'] })], ada)), 'MALFORMED');
  assert.equal(await rejection(verifier.verify([certificate(key, 'ada', 'm-1', [item('a', 'hi')], {}, { typ: 'JOSE+JSON' })], ada)), 'MALFORMED');
});

test('key id: a kid the JWKS does not have is refused', async () => {
  const stranger = newCertificateKey('rotated-away');
  assert.equal(await rejection(verifier.verify([certificate(stranger, 'ada', 'm-1', [item('a', 'hi')])], ada)), 'UNKNOWN_KEY');
  assert.equal(await rejection(verifier.verify([certificate(key, 'ada', 'm-1', [item('a', 'hi')], {}, { kid: undefined })], ada)), 'UNKNOWN_KEY');
});

test('claims: audience, purpose, issuer, caller and match must all be this request\'s', async () => {
  const cases: Array<[Record<string, unknown>, CertificateRejection]> = [
    [{ aud: 'moderation' }, 'AUDIENCE'],
    [{ aud: ['mr-onehook'] }, 'AUDIENCE'],
    [{ purpose: 'report' }, 'PURPOSE'],
    [{ iss: 'someone-else' }, 'ISSUER'],
    [{ sub: 'grace' }, 'SUBJECT'],
    [{ matchId: 'm-2' }, 'MATCH'],
  ];
  for (const [claims, reason] of cases) {
    assert.equal(await rejection(verifier.verify([certificate(key, 'ada', 'm-1', [item('a', 'hi')], claims)], ada)), reason, JSON.stringify(claims));
  }
  // The other member of the match cannot use Ada's certificate.
  assert.equal(await rejection(verifier.verify([certificate(key, 'ada', 'm-1', [item('a', 'hi')])], { subject: 'grace', matchId: 'm-1' })), 'SUBJECT');
});

test('time: expired, issued in the future or too long-lived is refused; 60 s of clock skew is tolerated', async () => {
  const now = Math.floor(Date.now() / 1000);
  const at = (iat: number, exp: number) => certificate(key, 'ada', 'm-1', [item('a', 'hi', 'self', { sentAt: (iat - 60) * 1000 })], { iat, exp });
  assert.equal(await rejection(verifier.verify([at(now - 1000, now - 100)], ada)), 'EXPIRED');
  assert.equal(await rejection(verifier.verify([at(now - 960, now - 61)], ada)), 'EXPIRED');
  assert.equal((await verifier.verify([at(now - 930, now - 30)], ada)).length, 1, 'expired 30 s ago: within the skew');
  assert.equal(await rejection(verifier.verify([at(now + 120, now + 1000)], ada)), 'NOT_YET_VALID');
  assert.equal((await verifier.verify([at(now + 30, now + 900)], ada)).length, 1, 'issued 30 s ahead: within the skew');
  assert.equal(await rejection(verifier.verify([at(now - 10, now + 3600)], ada)), 'LIFETIME');
  assert.equal(await rejection(verifier.verify([at(now, now)], ada)), 'LIFETIME');
  assert.equal(await rejection(verifier.verify([certificate(key, 'ada', 'm-1', [item('a', 'hi')], { exp: String(now + 900) })], ada)), 'MALFORMED');
  assert.equal(await rejection(verifier.verify([certificate(key, 'ada', 'm-1', [item('a', 'hi')], { iat: undefined })], ada)), 'MALFORMED');
});

test('limits: at most 30 items across the certificates, at most 8 certificates, no message twice', async () => {
  const many = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => item(`${prefix}${i}`, 'x'));
  assert.equal((await verifier.verify([certificate(key, 'ada', 'm-1', many('a', 30))], ada)).length, 30);
  assert.equal(await rejection(verifier.verify([certificate(key, 'ada', 'm-1', many('a', 31))], ada)), 'TOO_MANY_ITEMS');
  assert.equal(await rejection(verifier.verify([certificate(key, 'ada', 'm-1', many('a', 16)), certificate(key, 'ada', 'm-1', many('b', 15))], ada)), 'TOO_MANY_ITEMS');
  assert.equal(await rejection(verifier.verify([certificate(key, 'ada', 'm-1', many('a', 3))], { ...ada, maxItems: 2 })), 'TOO_MANY_ITEMS');
  const nine = Array.from({ length: 9 }, (_, i) => certificate(key, 'ada', 'm-1', [item(`c${i}`, 'x')]));
  assert.equal(await rejection(verifier.verify(nine, ada)), 'TOO_MANY_CERTIFICATES');
  assert.equal(await rejection(verifier.verify([], ada)), 'TOO_MANY_CERTIFICATES');
  assert.equal(await rejection(verifier.verify([certificate(key, 'ada', 'm-1', [item('a', 'x'), item('a', 'y')])], ada)), 'DUPLICATE_MESSAGE');
  const once = certificate(key, 'ada', 'm-1', [item('a', 'x')]);
  assert.equal(await rejection(verifier.verify([once, once], ada)), 'DUPLICATE_MESSAGE', 'the same certificate twice');
});

test('items: every item must be well formed', async () => {
  const bad: Array<[string, unknown]> = [
    ['not an object', 'hello'],
    ['no messageId', { sentAt: 1, sender: 'self', kind: 'text', text: 'x' }],
    ['sentAt as a string', { ...item('a', 'x'), sentAt: '2026-01-01T00:00:00Z' }],
    ['sentAt after it was certified', { ...item('a', 'x'), sentAt: Date.now() + 3_600_000 }],
    ['unknown sender', { ...item('a', 'x'), sender: 'other' }],
    ['unknown kind', { ...item('a', 'x'), kind: 'gif' }],
    ['no text', { ...item('a', 'x'), text: undefined }],
    ['text not a string', { ...item('a', 'x'), text: 42 }],
    ['attachment on a text message', { ...item('a', 'x'), attachment: { sha256: sha256Base64Url(Buffer.from('x')) } }],
    ['malformed sha256', { ...fileItem('a', Buffer.from('x')), attachment: { sha256: 'abc' } }],
    ['negative size', { ...fileItem('a', Buffer.from('x')), attachment: { size: -1 } }],
  ];
  for (const [name, candidate] of bad) {
    assert.equal(await rejection(verifier.verify([certificate(key, 'ada', 'm-1', [candidate as never])], ada)), 'ITEMS', name);
  }
  assert.equal(await rejection(verifier.verify([certificate(key, 'ada', 'm-1', [])], ada)), 'ITEMS', 'no items');
  assert.equal(await rejection(verifier.verify([certificate(key, 'ada', 'm-1', 'items' as never)], ada)), 'ITEMS');
  for (const kind of ['text', 'location', 'live_location', 'contact', 'unsupported']) {
    assert.equal((await verifier.verify([certificate(key, 'ada', 'm-1', [item('a', 'x', 'self', { kind })])], ada))[0]!.kind, kind);
  }
});

test('shape: anything but three base64url segments of JSON objects is refused', async () => {
  const good = certificate(key, 'ada', 'm-1', [item('a', 'hi')]);
  const [h, p, s] = good.split('.') as [string, string, string];
  for (const value of [`${h}.${p}`, `${h}.${p}.${s}.x`, `${h}.${p}+.${s}`, `${Buffer.from('[1]').toString('base64url')}.${p}.${s}`, `x.${p}.${s}`]) {
    assert.equal(await rejection(verifier.verify([value], ada)), 'MALFORMED', value.slice(0, 20));
  }
  const array = signJws(key, ['not', 'an', 'object']);
  assert.equal(await rejection(verifier.verify([array], ada)), 'MALFORMED');
  assert.equal(await rejection(verifier.verify(['a'.repeat(300_000)], ada)), 'MALFORMED');
});

test('keys: fetched once, cached 10 minutes, refetched once for an unknown kid, kept when a refresh fails', async () => {
  let now = 1_000_000;
  let served = jwksOf(key);
  let loads = 0;
  let failing = false;
  const source = new FetchedKeySource(async () => {
    loads += 1;
    if (failing) throw new Error('chat down');
    return served;
  }, () => now);
  const fetched = new Es256CertificateVerifier(source);
  const sign = (k: typeof key) => certificate(k, 'ada', 'm-1', [item('a', 'hi')]);

  assert.equal((await fetched.verify([sign(key)], ada)).length, 1);
  assert.equal((await fetched.verify([sign(key)], ada)).length, 1);
  assert.equal(loads, 1, 'cached');

  // Chat rotates its key: the first certificate with the new kid refetches once and verifies.
  const rotated = newCertificateKey('chat-key-2');
  served = jwksOf(key, rotated);
  now += 60_000;
  assert.equal((await fetched.verify([sign(rotated)], ada)).length, 1);
  assert.equal(loads, 2, 'one refetch for the unknown kid');

  // A made-up kid right after a fetch does not refetch again (no flooding Chat).
  const madeUp = newCertificateKey('made-up');
  assert.equal(await rejection(fetched.verify([sign(madeUp)], ada)), 'UNKNOWN_KEY');
  assert.equal(loads, 2);
  now += 31_000;
  assert.equal(await rejection(fetched.verify([sign(madeUp)], ada)), 'UNKNOWN_KEY', 'refetched, still unknown');
  assert.equal(loads, 3);

  // After 10 minutes the JWKS is fetched again; a failed refresh keeps the cached keys.
  now += 600_000;
  failing = true;
  assert.equal((await fetched.verify([sign(key)], ada)).length, 1, 'the cached key still verifies');
  assert.equal(loads, 4);

  // Never loaded and Chat unreachable: unavailable (a 503), not a refused certificate.
  const cold = new Es256CertificateVerifier(new FetchedKeySource(async () => { throw new Error('chat down'); }));
  await assert.rejects(cold.verify([sign(key)], ada), MessageCertificateKeysUnavailableError);
  const garbage = new Es256CertificateVerifier(new FetchedKeySource(async () => ({ nope: true })));
  await assert.rejects(garbage.verify([sign(key)], ada), MessageCertificateKeysUnavailableError);
  await assert.rejects(unavailableCertificateVerifier.verify([sign(key)], ada), MessageCertificateKeysUnavailableError);
});

test('keys: concurrent first uses share one fetch', async () => {
  let loads = 0;
  const source = new FetchedKeySource(async () => {
    loads += 1;
    await new Promise((r) => setTimeout(r, 10));
    return jwksOf(key);
  });
  const fetched = new Es256CertificateVerifier(source);
  const cert = certificate(key, 'ada', 'm-1', [item('a', 'hi')]);
  await Promise.all([fetched.verify([cert], ada), fetched.verify([cert], ada), fetched.verify([cert], ada)]);
  assert.equal(loads, 1);
});

test('JWKS: only public P-256 signing keys are used', () => {
  const { publicKey: rsa } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const { publicKey: p384 } = generateKeyPairSync('ec', { namedCurve: 'P-384' });
  const keys = parseJwks({
    keys: [
      { ...rsa.export({ format: 'jwk' }), kid: 'rsa' },
      { ...p384.export({ format: 'jwk' }), kid: 'p384' },
      { ...key.jwk, kid: 'enc', use: 'enc' },
      { ...key.jwk, kid: 'es512', alg: 'ES512' },
      { ...key.jwk, kid: 'private', d: 'secret' },
      { ...key.jwk, kid: 'bad-point', x: key.jwk.y },
      { ...key.jwk, kid: undefined },
      key.jwk,
    ],
  });
  assert.deepEqual([...keys.keys()], ['chat-key-1']);
  assert.throws(() => parseJwks({}));
  assert.throws(() => new StaticKeySource({ keys: [] }));
});

test('JWKS fetch: Chat\'s IAM-only key route through the generated GetMessageCertificateKeys operation, SigV4-signed', async () => {
  const seen: Array<{ url: string; method: string; headers: Record<string, string>; body: unknown }> = [];
  const signed: Array<{ method: string; url: string; headers: Record<string, string> }> = [];
  const signer = {
    sign: async (r: { method: string; url: URL; headers: Record<string, string> }) => {
      signed.push({ method: r.method, url: r.url.toString(), headers: { ...r.headers } });
      return { ...r.headers, authorization: 'AWS4-HMAC-SHA256 test' };
    },
  };
  let status = 200;
  // The mock transport: what the generated client hands to `fetchImpl` (./oneHookApiClient.ts).
  const fetchImpl = (async (url: string, init: RequestInit) => {
    seen.push({ url, method: String(init.method), headers: init.headers as Record<string, string>, body: init.body });
    return status === 200
      ? new Response(JSON.stringify({ ...jwksOf(key), extra: 'ignored' }), { status, headers: { 'content-type': 'application/json' } })
      : new Response(JSON.stringify({ error: 'Forbidden' }), { status, headers: { 'content-type': 'application/json', 'x-amzn-errortype': 'ForbiddenException' } });
  }) as unknown as typeof fetch;
  const load = chatKeysLoader({ baseUrl: 'https://chat.execute-api.test/gamma', signer, timeoutMs: 1000, fetchImpl });
  assert.deepEqual(await load(), jwksOf(key), 'the JWKS as the SDK deserialized it (`keys` only)');
  assert.equal(seen.length, 1);
  assert.deepEqual([seen[0]!.url, seen[0]!.method, seen[0]!.headers.authorization, seen[0]!.body], [
    'https://chat.execute-api.test/gamma/chat/message-certificates/keys', 'GET', 'AWS4-HMAC-SHA256 test', undefined,
  ]);
  // Built by the SDK (its serializer sets the host), signed by our signer without the SDK's retry headers.
  assert.deepEqual([signed[0]!.method, signed[0]!.url], ['GET', 'https://chat.execute-api.test/gamma/chat/message-certificates/keys']);
  assert.equal(signed[0]!.headers.host, 'chat.execute-api.test');
  assert.ok(!Object.keys(signed[0]!.headers).some((h) => /^amz-sdk-/i.test(h)));
  // A verifier over it fetches once and verifies.
  const fetched = new Es256CertificateVerifier(new FetchedKeySource(load));
  assert.equal((await fetched.verify([certificate(key, 'ada', 'm-1', [item('a', 'hi')])], ada)).length, 1);
  // Failures: an HTTP error is the SDK's error (with its status); no credentials means the keys are unavailable.
  status = 403;
  const failed = await load().then(() => undefined, (error: unknown) => error);
  assert.equal(httpStatusOf(failed), 403);
  const unsigned = chatKeysLoader({ baseUrl: 'https://chat.test', signer: { sign: async () => { throw new Error('no credentials'); } }, timeoutMs: 1000, fetchImpl });
  await assert.rejects(unsigned(), MessageCertificateKeysUnavailableError);
});

test('a chat turn\'s two certificate lists: identical repeats merge, different ones are refused, 30 unique messages at most', async () => {
  const file = fileItem('f', Buffer.from('png'), 'self');
  const context = await verifier.verify([certificate(key, 'ada', 'm-1', [item('a', 'hi'), file])], ada);
  const files = await verifier.verify([certificate(key, 'ada', 'm-1', [file])], ada);
  const merged = mergeCertifiedItems([context, files]);
  assert.deepEqual([...merged.keys()], ['a', 'f']);
  assert.equal(merged.get('f')!.sender, 'self');
  assert.throws(() => mergeCertifiedItems([context, [{ ...files[0]!, text: '[Photo] edited' }]]), (e: unknown) => e instanceof MessageCertificateError && e.reason === 'DUPLICATE_MESSAGE');
  assert.throws(() => mergeCertifiedItems([context, [{ ...files[0]!, attachment: { ...files[0]!.attachment, sha256: 'A'.repeat(43) } }]]), (e: unknown) => e instanceof MessageCertificateError && e.reason === 'DUPLICATE_MESSAGE');
  assert.throws(() => mergeCertifiedItems([context, [{ ...files[0]!, sender: 'match' }]]), (e: unknown) => e instanceof MessageCertificateError && e.reason === 'DUPLICATE_MESSAGE');
  const thirty = Array.from({ length: 30 }, (_, i) => ({ messageId: `m${i}`, sentAt: 1, sender: 'self' as const, kind: 'text' as const, text: 'x' }));
  assert.equal(mergeCertifiedItems([thirty, thirty.slice(0, 5)]).size, 30, 'repeats across the lists count once');
  assert.throws(() => mergeCertifiedItems([thirty.slice(0, 20), thirty.slice(20), [{ ...thirty[0]!, messageId: 'one-more' }]]), (e: unknown) => e instanceof MessageCertificateError && e.reason === 'TOO_MANY_ITEMS');
  assert.throws(() => mergeCertifiedItems([thirty, [{ ...thirty[0]!, messageId: 'one-more' }]], 100), (e: unknown) => e instanceof MessageCertificateError && e.reason === 'TOO_MANY_ITEMS', 'never above 30');
});

test('attachmentCertificates: 1 to 3 compact JWS, only with a match and files', () => {
  const cert = certificate(key, 'ada', 'm-1', [fileItem('f', Buffer.from('png'))]);
  const id = '11111111-1111-4111-8111-111111111111';
  const parsed = parseContextualChatInput({ matchId: 'm-1', message: 'x', attachmentIds: [id], attachmentCertificates: [cert, cert] }, 100);
  assert.deepEqual(parsed.attachmentCertificates, [cert, cert]);
  assert.equal('attachmentCertificates' in parseContextualChatInput({ matchId: 'm-1', message: 'x', attachmentIds: [id] }, 100), false);
  for (const body of [
    { matchId: 'm-1', message: 'x', attachmentIds: [id], attachmentCertificates: [] },
    { matchId: 'm-1', message: 'x', attachmentIds: [id], attachmentCertificates: [cert, cert, cert, cert] },
    { matchId: 'm-1', message: 'x', attachmentIds: [id], attachmentCertificates: ['not-a-jws'] },
    { matchId: 'm-1', message: 'x', attachmentIds: [id], attachmentCertificates: cert },
    { matchId: 'm-1', message: 'x', attachmentCertificates: [cert] },
    { message: 'x', attachmentIds: [id], attachmentCertificates: [cert] },
  ]) {
    assert.throws(() => parseContextualChatInput(body, 100), JSON.stringify(body).slice(0, 80));
  }
});

test('wiring: MESSAGE_CERTIFICATE_JWKS first, then the Chat key route, else unavailable', async () => {
  const transport = { signer: { sign: async () => ({}) }, timeoutMs: 1000 };
  const configured = createMessageCertificateVerifier({ jwks: JSON.stringify(jwksOf(key)), chatApiUrl: 'https://chat.test' }, transport);
  assert.equal(configured.source, 'configured');
  assert.equal((await configured.verifier.verify([certificate(key, 'ada', 'm-1', [item('a', 'hi')])], ada)).length, 1);
  assert.equal(createMessageCertificateVerifier({ jwks: '', chatApiUrl: 'https://chat.test' }, transport).source, 'chat');
  const invalid = createMessageCertificateVerifier({ jwks: '{"keys":', chatApiUrl: '' }, transport);
  assert.deepEqual([invalid.source, invalid.verifier, /MESSAGE_CERTIFICATE_JWKS/.test(invalid.problem ?? '')], ['none', unavailableCertificateVerifier, true]);
  const none = createMessageCertificateVerifier({ jwks: '', chatApiUrl: '' }, transport);
  assert.equal(none.source, 'none');
  assert.match(none.problem ?? '', /ONEHOOK_CHAT_API_URL/);
});

test('excerpts are built from the certified items and trimmed fairly to the budgets, never refused', () => {
  const sentAt = Date.UTC(2026, 10, 30, 18, 0, 0);
  const excerpts = buildMessageExcerpts([
    { sender: 'self', sentAt, text: '  short one  ' },
    { sender: 'match', sentAt: sentAt + 1000, text: 'b'.repeat(9000) },
    { sender: 'match', sentAt: sentAt + 2000, text: 'c'.repeat(9000) },
    { sender: 'self', sentAt: sentAt + 3000, text: 'd'.repeat(5000) },
  ], 4000, 10_000);
  assert.deepEqual(excerpts.map((e) => [e.speaker, e.sentAt, e.text.length, e.truncated ?? false]), [
    ['self', '2026-11-30T18:00:00.000Z', 9, false],
    ['match', '2026-11-30T18:00:01.000Z', 3331, true],
    ['match', '2026-11-30T18:00:02.000Z', 3330, true],
    ['self', '2026-11-30T18:00:03.000Z', 3330, true],
  ]);
  assert.equal(excerpts[0]!.text, 'short one');
  assert.equal(excerpts.reduce((n, e) => n + e.text.length, 0), 10_000);
  // Within the budgets nothing is cut; the per-excerpt cap applies alone.
  assert.deepEqual(buildMessageExcerpts([{ sender: 'match', sentAt, text: 'x'.repeat(5000) }], 4000, 12_000).map((e) => [e.text.length, e.truncated]), [[4000, true]]);
  assert.deepEqual(buildMessageExcerpts([{ sender: 'match', sentAt, text: 'hello' }], 4000, 12_000), [{ speaker: 'match', sentAt: '2026-11-30T18:00:00.000Z', text: 'hello' }]);
  // A cut never splits an emoji (a surrogate pair).
  const emoji = buildMessageExcerpts([{ sender: 'self', sentAt, text: `ab${'😀'.repeat(10)}` }], 5, 100)[0]!;
  assert.equal(emoji.text, 'ab😀');
});

test('fair allowances: short texts keep everything, the long ones share the rest', () => {
  assert.deepEqual(fairAllowances([10, 20], 100, 1000), [10, 20]);
  assert.deepEqual(fairAllowances([10, 5000, 5000], 4000, 6010), [10, 3000, 3000]);
  assert.deepEqual(fairAllowances([7, 7, 7], 100, 10), [4, 3, 3]);
  assert.deepEqual(fairAllowances([100, 1, 100], 100, 51), [25, 1, 25]);
  assert.deepEqual(fairAllowances([], 100, 10), []);
  for (let i = 0; i < 200; i++) {
    const lengths = Array.from({ length: 1 + (i % 30) }, (_, j) => (j * 7919 + i * 104729) % 6000);
    const out = fairAllowances(lengths, 4000, 12_000);
    assert.ok(out.every((n, j) => n >= 0 && n <= Math.min(lengths[j]!, 4000)));
    assert.equal(out.reduce((a, b) => a + b, 0), Math.min(12_000, lengths.reduce((a, b) => a + Math.min(b, 4000), 0)));
  }
});

test('the request carries only certificates: plain-text excerpts are not accepted', () => {
  const cert = certificate(key, 'ada', 'm-1', [item('a', 'hi')]);
  const parsed = parseContextualChatInput({
    matchId: 'm-1', message: 'What did they say?', ephemeralMessageContext: { certificates: [cert], userConfirmed: true },
  }, 100);
  assert.deepEqual(parsed.ephemeralMessageContext, { certificates: [cert], historyTruncated: false, userConfirmed: true });
  const invalid: unknown[] = [
    { excerpts: [{ speaker: 'match', sentAt: new Date().toISOString(), text: 'hi' }] },
    { certificates: [] },
    { certificates: Array.from({ length: 9 }, () => cert) },
    { certificates: ['not-a-jws'] },
    { certificates: [42] },
    { certificates: cert },
    { certificates: [cert], userConfirmed: 'yes' },
    { certificates: [cert], historyTruncated: 1 },
  ];
  for (const context of invalid) {
    assert.throws(() => parseContextualChatInput({ matchId: 'm-1', message: 'x', ephemeralMessageContext: context }, 100), JSON.stringify(context).slice(0, 60));
  }
  assert.throws(() => parseContextualChatInput({ message: 'no match', ephemeralMessageContext: { certificates: [cert] } }, 100));
  assert.throws(() => parseContextualChatInput({
    matchId: 'm-1', message: 'history off', contextOptions: { includeMessageHistory: false }, ephemeralMessageContext: { certificates: [cert] },
  }, 100));
});

test('file digests are unpadded base64url SHA-256, compared in constant time', () => {
  const digest = sha256Base64Url(Buffer.from('hello'));
  assert.equal(digest, createHash('sha256').update('hello').digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
  assert.equal(digest.length, 43);
  assert.ok(sameDigest(digest, sha256Base64Url(Buffer.from('hello'))));
  assert.ok(!sameDigest(digest, sha256Base64Url(Buffer.from('hellp'))));
  assert.ok(!sameDigest(digest, digest.slice(0, 42)));
});
