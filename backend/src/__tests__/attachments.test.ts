import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { deliverMedia, MediaPublisher } from '../attachments/mediaQueue';
import { SealedEnvelope } from '../sealedEnvelope';
import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { detectAttachmentType, zipEntryNames } from '../attachments/attachmentTypes';
import { AttachmentUsageLedger } from '../attachments/attachmentUsage';
import { AttachmentExtractionError, AttachmentProcessingQueue, AttachmentProcessor, estimateCostMilli } from '../attachments/attachmentProcessor';
import { AttachmentStore, type AttachmentRecord } from '../attachments/attachmentStore';
import { DEFAULT_ATTACHMENT_RATES, loadContextualFeatureConfig } from '../contextConfig';
import { PlaintextChatSessionStore, stableReference } from '../plaintextChatSessionStore';
import { ProStore } from '../pro/proStore';
import { createApp } from '../app';
import { createUserDataEraser } from '../uxErasureWorker';
import { MatchContextAccessError } from '../oneHookDataClient';
import { MemoryProTable, manualClock } from './helpers/memoryProTable';
import { MemoryContainer } from './helpers/memoryContainer';
import { SMALL_HEIC_BASE64 } from './helpers/heicFixture';
import { downscaleRgba, HeicJpegConverter, heicToJpeg, MAX_JPEG_SIDE } from '../attachments/heicImage';
import { certificate, fileItem, item, jwksOf, newCertificateKey, type TestItem } from './helpers/certificates';
import { Es256CertificateVerifier, sha256Base64Url, StaticKeySource } from '../messageCertificates';

const quiet = { info: () => {}, warn: () => {}, error: () => {} };

/** A ZIP with these entries (stored, empty data; `uncompressed` is what the directory claims). */
function zip(entries: Array<[string, number?]>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, uncompressed = 0] of entries) {
    const n = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30 + n.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(n.length, 26);
    n.copy(local, 30);
    const central = Buffer.alloc(46 + n.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt32LE(uncompressed, 24);
    central.writeUInt16LE(n.length, 28);
    central.writeUInt32LE(offset, 42);
    n.copy(central, 46);
    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const hex = (h: string) => Buffer.from(h.replace(/\s/g, ''), 'hex');
const ftyp = (major: string, brands: string[] = []) => {
  const b = Buffer.alloc(16 + brands.length * 4);
  b.writeUInt32BE(b.length, 0);
  b.write('ftyp', 4, 'latin1');
  b.write(major, 8, 'latin1');
  brands.forEach((brand, i) => b.write(brand, 16 + i * 4, 'latin1'));
  return Buffer.concat([b, Buffer.alloc(32)]);
};

test('file types come from the bytes; names and declared types are only hints', () => {
  const kind = (bytes: Buffer, type = 'application/octet-stream', name = 'file') => {
    const d = detectAttachmentType(bytes, type, name);
    return d ? `${d.kind} ${d.mediaType} ${d.reader}` : 'refused';
  };
  assert.equal(kind(hex('89504e470d0a1a0a0000')), 'image image/png vision');
  assert.equal(kind(hex('ffd8ffe000104a464946')), 'image image/jpeg vision');
  assert.equal(kind(Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP'), Buffer.alloc(8)])), 'image image/webp vision');
  assert.equal(kind(ftyp('heic', ['mif1'])), 'image image/heic vision', 'HEIC is described like any photo (converted to JPEG)');
  assert.equal(kind(Buffer.from('%PDF-1.7\n...')), 'document application/pdf document');
  assert.equal(kind(zip([['[Content_Types].xml'], ['word/document.xml']])), 'document application/vnd.openxmlformats-officedocument.wordprocessingml.document document');
  assert.equal(kind(zip([['[Content_Types].xml'], ['xl/workbook.xml']])), 'document application/vnd.openxmlformats-officedocument.spreadsheetml.sheet document');
  assert.equal(kind(zip([['[Content_Types].xml'], ['ppt/presentation.xml']])), 'document application/vnd.openxmlformats-officedocument.presentationml.presentation document');
  assert.equal(kind(Buffer.from('ID3\x04\0\0\0\0\0\0')), 'audio audio/mpeg transcription');
  assert.equal(kind(ftyp('M4A ')), 'audio audio/mp4 transcription');
  assert.equal(kind(ftyp('isom', ['mp41'])), 'video video/mp4 video');
  assert.equal(kind(ftyp('qt  ')), 'video video/quicktime video');
  assert.equal(kind(hex('1a45dfa30000'), 'audio/webm'), 'audio audio/webm transcription', 'a voice note in WebM');
  assert.equal(kind(hex('1a45dfa30000'), 'video/webm'), 'video video/webm video');
  assert.equal(kind(Buffer.concat([Buffer.from('RIFF\0\0\0\0WAVE'), Buffer.alloc(8)])), 'audio audio/wav transcription');
  assert.equal(kind(Buffer.from('OggS\0\x02')), 'audio audio/ogg transcription');
  assert.equal(kind(Buffer.from('WEBVTT\n\n00:00.000 --> 00:01.000\nHello'), 'text/vtt', 'call.vtt'), 'text text/vtt text');
  assert.equal(kind(Buffer.from('name,age\nAda,36\n'), 'text/csv', 'people.csv'), 'text text/csv text');
  assert.equal(kind(Buffer.from('नमस्ते, kaise ho?'), 'text/plain', 'note.txt'), 'text text/plain text', 'UTF-8 text');
  // Refused: executables (whatever they are called), other archives, bombs, binary "text", AAC ADTS.
  assert.equal(kind(hex('4d5a9000030000000400'), 'application/pdf', 'cv.pdf'), 'refused');
  assert.equal(kind(hex('7f454c46020101000000'), 'text/plain', 'notes.txt'), 'refused');
  assert.equal(kind(zip([['payload.exe']]), 'application/zip', 'photos.zip'), 'refused');
  assert.equal(kind(zip([['[Content_Types].xml', 0xfffffff0], ['word/a.xml', 0xfffffff0]])), 'refused', 'zip bomb');
  assert.equal(kind(Buffer.from([0x00, 0x01, 0x02, 0xff]), 'text/plain', 'a.txt'), 'refused');
  assert.equal(kind(hex('fff15080')), 'refused', 'raw AAC is not accepted by the transcription service');
  assert.deepEqual(zipEntryNames(Buffer.from('PK\x03\x04 not really a zip')), undefined);
});

test('allowance: a burst limit and a monthly budget, reserved before processing so concurrent uploads cannot overshoot', async () => {
  const clock = manualClock('2026-11-20T10:00:00.000Z');
  const ledger = new AttachmentUsageLedger(new ProStore(new MemoryProTable()), { burstFiles: 3, burstWindowMs: 600_000 }, clock.now);
  for (let i = 0; i < 3; i++) assert.equal((await ledger.reserve('m1', 1_000, 10_000)).allowed, true);
  const burst = await ledger.reserve('m1', 1_000, 10_000);
  assert.deepEqual(burst, { allowed: false, retryAt: '2026-11-20T10:10:00.000Z', reason: 'BURST' });
  clock.advance(600_001);
  // Budget Rs 10 (1000 paise = 1,000,000 milli-paise): 3 x 10,000 reserved; 97 more fit.
  const results = await Promise.all(Array.from({ length: 3 }, () => ledger.reserve('m2', 10, 4_000)));
  assert.deepEqual(results.map((r) => r.allowed), [true, true, false], 'Rs 0.10 budget: two Rs 0.04 files fit, the third does not');
  const refused = results[2]!;
  assert.ok(!refused.allowed && refused.reason === 'BUDGET' && refused.retryAt === '2026-12-01T00:00:00.000Z');
  // Settling with the real (lower) cost frees the difference.
  await ledger.settle('m2', '2026-11', 4_000, 500);
  assert.equal((await ledger.reserve('m2', 10, 3_000)).allowed, true);
  // The warning is reported once, when 80% is crossed.
  const w = new AttachmentUsageLedger(new ProStore(new MemoryProTable()), { burstFiles: 100, burstWindowMs: 600_000 }, clock.now);
  const first = await w.reserve('m3', 10, 8_000);
  const second = await w.reserve('m3', 10, 1_000);
  assert.ok(first.allowed && first.crossedWarning && second.allowed && second.warning && !second.crossedWarning);
  assert.equal(await w.usedPercent('m3', 10), 90);
});

const record = (over: Partial<AttachmentRecord>): AttachmentRecord => ({
  schemaVersion: 1, attachmentId: randomUUID(), userRef: stableReference('m1'), name: 'f', kind: 'text', mediaType: 'text/plain',
  reader: 'text', extension: 'txt', sizeBytes: 10, source: 'upload', status: 'PROCESSING', place: 'pending',
  createdAt: '2026-11-20T10:00:00.000Z', updatedAt: '2026-11-20T10:00:00.000Z', expiresAt: '2099-01-01T00:00:00.000Z',
  usage: { month: '2026-11', reservedMilli: 0, settled: false, budgetMinor: 40_000 }, ...over,
});

test('extraction reads every kind and meters what it cost', async () => {
  const frames = [new Uint8Array([1]), new Uint8Array([2])];
  const processor = new AttachmentProcessor({
    vision: { describe: async (images) => ({ text: `${images.length} image(s): a menu. TEXT: Coffee 120`, inputTokens: 1_000, outputTokens: 100 }) },
    transcriber: { transcribe: async () => ({ text: 'see you at eight', seconds: 120 }) },
    documents: { read: async () => ({ text: 'Lease agreement, page 1', pages: 4 }) },
    frames: { frames: async () => frames },
  }, DEFAULT_ATTACHMENT_RATES, 50);
  const text = await processor.extract(record({}), Buffer.from('hello there'));
  assert.deepEqual(text, { text: 'hello there', truncated: false, costMilli: 0 });
  const image = await processor.extract(record({ kind: 'image', reader: 'vision', mediaType: 'image/png' }), Buffer.from([1]));
  assert.equal(image.costMilli, Math.ceil((1_000 * 21_000 + 100 * 84_000) / 1000));
  const doc = await processor.extract(record({ kind: 'document', reader: 'document' }), Buffer.from([1]));
  assert.equal(doc.costMilli, Math.ceil(4 * 12.6 * 1000));
  const audio = await processor.extract(record({ kind: 'audio', reader: 'transcription' }), Buffer.from([1]));
  assert.deepEqual([audio.text, audio.costMilli], ['see you at eight', 2 * 50 * 1000]);
  const video = await processor.extract(record({ kind: 'video', reader: 'video', extension: 'mov' }), Buffer.from([1]));
  assert.match(video.text, /WHAT THE VIDEO SHOWS:\n2 image\(s\)[\s\S]*WHAT IS SAID:\nsee you at eight/);
  // Long text is cut, and said so.
  const long = await processor.extract(record({}), Buffer.from('x'.repeat(30_000)));
  assert.deepEqual([long.text.length, long.truncated], [20_000, true]);
  await assert.rejects(processor.extract(record({}), Buffer.from('   ')), (e: unknown) => e instanceof AttachmentExtractionError && e.reason === 'UNREADABLE');
  // Without a transcription deployment, audio is not accepted at upload.
  const visionOnly = new AttachmentProcessor({ vision: { describe: async () => ({ text: 'x', inputTokens: 0, outputTokens: 0 }) } }, DEFAULT_ATTACHMENT_RATES, 50);
  assert.deepEqual(['text', 'vision', 'document', 'transcription', 'video'].map((r) => visionOnly.supports(r as never)), [true, true, false, false, false]);
  // The reservation covers the worst case of each kind.
  assert.ok(estimateCostMilli('image', 'vision', 1, DEFAULT_ATTACHMENT_RATES, 50) >= image.costMilli);
  assert.ok(estimateCostMilli('audio', 'transcription', 240_000, DEFAULT_ATTACHMENT_RATES, 50) >= audio.costMilli);
});

test('HEIC photos are converted to JPEG on the server and described by the vision model', async () => {
  const heic = Buffer.from(SMALL_HEIC_BASE64, 'base64');
  assert.equal(detectAttachmentType(heic, 'image/heic', 'IMG_0001.HEIC')?.reader, 'vision');
  const seen: Array<{ mediaType: string; bytes: Uint8Array }> = [];
  const processor = new AttachmentProcessor({
    vision: { describe: async (images) => { seen.push(...images); return { text: 'A colourful test pattern', inputTokens: 300, outputTokens: 20 }; } },
  }, DEFAULT_ATTACHMENT_RATES, 50);
  const result = await processor.extract(record({ kind: 'image', reader: 'vision', mediaType: 'image/heic', extension: 'heic' }), heic);
  assert.equal(result.text, 'A colourful test pattern');
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.mediaType, 'image/jpeg');
  assert.deepEqual([...seen[0]!.bytes.subarray(0, 3)], [0xff, 0xd8, 0xff], 'JPEG bytes reach the model, not HEIC');
  // The JPEG has the photo's size (96 x 64): read its SOF0 frame header.
  const jpeg = Buffer.from(seen[0]!.bytes);
  const sof = jpeg.indexOf(Buffer.from([0xff, 0xc0]));
  assert.deepEqual([jpeg.readUInt16BE(sof + 5), jpeg.readUInt16BE(sof + 7)], [64, 96]);
  // A file that only claims to be HEIC is unreadable, and the model is never called for it.
  await assert.rejects(
    processor.extract(record({ kind: 'image', reader: 'vision', mediaType: 'image/heic', extension: 'heic' }), ftyp('heic', ['mif1'])),
    (e: unknown) => e instanceof AttachmentExtractionError && e.reason === 'UNREADABLE',
  );
  assert.equal(seen.length, 1);
});

test('HEIC conversion: in-thread and in the worker give the same JPEG; large photos are scaled to 2048 px', async () => {
  const heic = Buffer.from(SMALL_HEIC_BASE64, 'base64');
  const direct = await heicToJpeg(heic);
  const viaWorker = await new HeicJpegConverter().toJpeg(heic);
  assert.deepEqual(Buffer.from(viaWorker), Buffer.from(direct));
  await assert.rejects(new HeicJpegConverter().toJpeg(Buffer.from('not a heic')), /HEIC conversion failed/);
  const big = downscaleRgba(new Uint8Array(4096 * 3000 * 4).fill(200), 4096, 3000, MAX_JPEG_SIDE);
  assert.deepEqual([big.width, big.height, big.data.length, big.data[0]], [2048, 1500, 2048 * 1500 * 4, 200]);
  const small = new Uint8Array(4 * 4);
  assert.equal(downscaleRgba(small, 2, 2, MAX_JPEG_SIDE).data, small, 'small images are left alone');
  // A 2 x 1 image averaged into 1 x 1.
  assert.deepEqual([...downscaleRgba(new Uint8Array([0, 0, 0, 255, 100, 200, 50, 255]), 2, 1, 1).data], [50, 100, 25, 255]);
});

test('processing settles the reservation exactly once; a failure is FAILED with a reason and costs nothing', async () => {
  const container = new MemoryContainer();
  const store = new AttachmentStore(container.asContainer());
  const table = new MemoryProTable();
  const ledger = new AttachmentUsageLedger(new ProStore(table), { burstFiles: 100, burstWindowMs: 600_000 });
  const processor = new AttachmentProcessor({
    vision: { describe: async () => { throw Object.assign(new Error('bad image'), { status: 400 }); } },
  }, DEFAULT_ATTACHMENT_RATES, 50);
  const queue = new AttachmentProcessingQueue(store, processor, ledger, 2, quiet);
  const reserve = async () => {
    const d = await ledger.reserve('m1', 40_000, 5_000);
    assert.ok(d.allowed);
    return d.month;
  };
  const month = await reserve();
  const ok = record({ usage: { month, reservedMilli: 5_000, settled: false, budgetMinor: 40_000 } });
  await store.create('m1', ok, Buffer.from('a packing list'));
  await reserve();
  const broken = record({ kind: 'image', reader: 'vision', mediaType: 'image/png', usage: { month, reservedMilli: 5_000, settled: false, budgetMinor: 40_000 } });
  await store.create('m1', broken, Buffer.from([1]));
  queue.enqueue('m1', ok.attachmentId, true);
  queue.enqueue('m1', broken.attachmentId, true);
  queue.enqueue('m1', ok.attachmentId, true); // duplicate: ignored
  await queue.idle();
  const done = await store.get('m1', ok.attachmentId);
  assert.deepEqual([done!.record.status, done!.record.extracted!.text, done!.record.usage.settled], ['READY', 'a packing list', true]);
  const failed = await store.get('m1', broken.attachmentId);
  assert.deepEqual([failed!.record.status, failed!.record.failureReason], ['FAILED', 'UNREADABLE']);
  // Both reservations released; only real cost (0 here) spent.
  const usage = table.docs('usage:')[0] as { reservedMilli: number; spentMilli: number };
  assert.deepEqual([usage.reservedMilli, usage.spentMilli], [0, 0]);
  // Re-processing a finished file does nothing (and settles nothing again).
  queue.enqueue('m1', ok.attachmentId);
  await queue.idle();
  assert.equal((table.docs('usage:')[0] as { reservedMilli: number }).reservedMilli, 0);
});

test('an interrupted file (lease expired) is taken over; one still leased elsewhere is left alone', async () => {
  const container = new MemoryContainer();
  const store = new AttachmentStore(container.asContainer());
  const ledger = new AttachmentUsageLedger(new ProStore(new MemoryProTable()), { burstFiles: 100, burstWindowMs: 600_000 });
  const processor = new AttachmentProcessor({ vision: { describe: async () => ({ text: 'x', inputTokens: 0, outputTokens: 0 }) } }, DEFAULT_ATTACHMENT_RATES, 50);
  const queue = new AttachmentProcessingQueue(store, processor, ledger, 2, quiet);
  const abandoned = record({ leaseUntil: '2026-01-01T00:00:00.000Z', usage: { month: '2026-11', reservedMilli: 0, settled: true, budgetMinor: 1 } });
  const leased = record({ leaseUntil: '2099-01-01T00:00:00.000Z', usage: { month: '2026-11', reservedMilli: 0, settled: true, budgetMinor: 1 } });
  await store.create('m1', abandoned, Buffer.from('a'));
  await store.create('m1', leased, Buffer.from('b'));
  assert.deepEqual([queue.isAbandoned(abandoned), queue.isAbandoned(leased)], [true, false]);
  queue.enqueue('m1', abandoned.attachmentId);
  queue.enqueue('m1', leased.attachmentId);
  await queue.idle();
  assert.equal((await store.get('m1', abandoned.attachmentId))!.record.status, 'READY');
  assert.equal((await store.get('m1', leased.attachmentId))!.record.status, 'PROCESSING');
});

test('attachment storage: member-bound, hashed names, moved into a saved session, expired files gone, erasure complete', async () => {
  const container = new MemoryContainer();
  const store = new AttachmentStore(container.asContainer());
  const own = { userRef: stableReference('member-raw-id') };
  const a = record({ name: 'menu.png', ...own });
  await store.create('member-raw-id', a, Buffer.from('bytes'));
  assert.ok(container.names().every((n) => !n.includes('member-raw-id') && !n.includes(a.attachmentId) && !n.includes('menu')));
  assert.equal(await store.get('someone-else', a.attachmentId), undefined, 'another member never finds it');
  const found = (await store.get('member-raw-id', a.attachmentId))!;
  await store.save('member-raw-id', found, '11111111-1111-4111-8111-111111111111', '2099-01-01T00:00:00.000Z');
  const moved = (await store.get('member-raw-id', a.attachmentId))!;
  assert.deepEqual([moved.record.place, moved.record.sessionId], ['saved', '11111111-1111-4111-8111-111111111111']);
  assert.equal(container.names('attachments/pending/').length, 0);
  assert.equal((await store.content('member-raw-id', moved.record)).toString(), 'bytes');
  const expired = record({ expiresAt: '2020-01-01T00:00:00.000Z', ...own });
  await store.create('member-raw-id', expired, Buffer.from('old'));
  assert.equal(await store.get('member-raw-id', expired.attachmentId), undefined);
  assert.equal(container.names(`attachments/pending/${stableReference('member-raw-id')}/${stableReference(expired.attachmentId)}`).length, 0);
  await store.create('member-raw-id', record({ place: 'ephemeral', source: 'match_chat', ...own }), Buffer.from('x'));
  // A record copied into another member's folder is refused, never served.
  const stray = record({ ...own });
  await store.create('member-raw-id', stray, Buffer.from('x'));
  const strayName = `attachments/pending/${stableReference('member-raw-id')}/${stableReference(stray.attachmentId)}.json`;
  container.blobs.set(`attachments/pending/${stableReference('intruder')}/${stableReference(stray.attachmentId)}.json`, container.blobs.get(strayName)!);
  container.etags.set(`attachments/pending/${stableReference('intruder')}/${stableReference(stray.attachmentId)}.json`, 'x');
  await assert.rejects(store.get('intruder', stray.attachmentId), /binding mismatch/);
  container.blobs.delete(`attachments/pending/${stableReference('intruder')}/${stableReference(stray.attachmentId)}.json`);
  const removed = await store.eraseUser('member-raw-id');
  assert.ok(removed >= 4);
  assert.deepEqual(container.names('attachments/'), []);
});

test('sessions keep file references and excerpts; deleting, expiring or sliding a turn out deletes its files', async () => {
  const container = new MemoryContainer();
  const deleted: string[] = [];
  const sessions = new PlaintextChatSessionStore(container.asContainer(), {
    onSessionDeleted: async (_subject, ids) => { deleted.push(...ids); },
  });
  const policy = { maxSessions: 3, maxMessages: 2, retentionDays: 30 };
  const id1 = randomUUID();
  const id2 = randomUUID();
  const sessionId = '33333333-3333-4333-8333-333333333333';
  const turn = (exchangeId: string, attachmentId: string) => sessions.appendExchange({
    subject: 'm1', sessionId, exchangeId, userMessage: 'what is this?', assistantMessage: 'A menu.', policy,
    userAttachments: [{ attachmentId, name: 'menu.png', kind: 'image', sizeBytes: 10, source: 'upload', excerpt: 'Coffee 120' }],
  });
  const first = await turn('e1', id1);
  assert.deepEqual(first.messages[0]!.attachments, [{ name: 'menu.png', kind: 'image', source: 'upload', attachmentId: id1, sizeBytes: 10, excerpt: 'Coffee 120' }]);
  await turn('e2', id2); // maxMessages 2: the first turn slides out of the window
  assert.deepEqual(deleted, [id1]);
  await sessions.delete('m1', sessionId);
  assert.deepEqual(deleted, [id1, id2]);
});

// ── Route: files from a match chat, end to end through the HTTP app ──────────

test('a match-chat file is uploaded unbound and bound by the chat turn\'s certificate; it is used for one turn of that connection chat, then deleted; it is never saved', async () => {
  const chatKey = newCertificateKey();
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  const jwks = http.createServer((_q, r) => { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ keys: [jwk] })); });
  await new Promise<void>((ok) => jwks.listen(0, '127.0.0.1', ok));
  const config = loadContextualFeatureConfig({
    CONTEXTUAL_AI_ENABLED: 'true', AUTH_ISSUER: 'https://issuer.test', AUTH_AUDIENCE: 'aud',
    AUTH_JWKS_URI: `http://127.0.0.1:${(jwks.address() as AddressInfo).port}/jwks.json`,
    CORS_ALLOWED_ORIGINS: 'https://x', ONEHOOK_DATA_API_URL: 'https://data', AZURE_STORAGE_ACCOUNT: 'acct',
    AZURE_SESSION_CONTAINER: 'c', ONEHOOK_DATA_API_AWS_REGION: 'ap-south-1', CHAT_SESSION_STORAGE_ENABLED: 'true',
    CHAT_SESSION_PLAN_POLICIES: JSON.stringify({ pro: { enabled: true, maxSessions: 3, maxMessages: 50, retentionDays: 30 }, free: { enabled: true, maxSessions: 1, maxMessages: 50, retentionDays: 30 } }),
    AZURE_PRO_TABLE: 'pro', CHAT_ATTACHMENTS_ENABLED: 'true',
  } as NodeJS.ProcessEnv);
  const container = new MemoryContainer();
  const attachmentStore = new AttachmentStore(container.asContainer());
  const sessionStore = new PlaintextChatSessionStore(container.asContainer(), {
    onSessionDeleted: async (subject, ids) => { for (const id of ids) await attachmentStore.delete(subject, id); },
  });
  const proStore = new ProStore(new MemoryProTable());
  const processor = new AttachmentProcessor({
    vision: { describe: async () => ({ text: 'A beach photo. TEXT: Goa 2025', inputTokens: 500, outputTokens: 50 }) },
  }, config.attachments.rates, 50);
  const usage = new AttachmentUsageLedger(proStore, config.attachments);
  const queue = new AttachmentProcessingQueue(attachmentStore, processor, usage, 2, quiet);
  const prompts: string[] = [];
  const model = {
    chat: {
      completions: {
        create: async (p: { messages: Array<{ content: string }> }) => {
          prompts.push(p.messages[0]!.content);
          return { choices: [{ message: { content: JSON.stringify({ reply: 'Looks like Goa!', mood: 'Happy' }) } }] };
        },
      },
    },
  };
  const dataClient = {
    getAiVisibleMatch: async (_s: string, matchId: string) => {
      if (matchId === 'm-gone') throw new MatchContextAccessError('gone');
      return {
        matchId, status: 'active' as const, requestingUser: { displayName: 'Ada' }, matchedUser: { displayName: 'Grace' },
        profileAllowed: true, messageHistoryAllowed: matchId !== 'm-private', policyVersion: '1',
      };
    },
  };
  const server = createApp({
    corsAllowedOrigins: [], contextualConfig: config,
    publicChat: { client: model as never, deployment: 'd', productContextProvider: async () => '' },
    contextualServices: {
      client: model as never, deployment: 'd', dataClient: dataClient as never, sessionStore,
      productContextProvider: async () => '', attachments: { store: attachmentStore, processor, usage, queue },
      chatQuota: { consume: async () => ({ allowed: true, remaining: 9 }), release: async () => {} },
      messageCertificates: new Es256CertificateVerifier(new StaticKeySource(jwksOf(chatKey))),
    },
  }).listen(0, '127.0.0.1');
  await new Promise<void>((ok) => (server.listening ? ok() : server.once('listening', ok)));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const auth = async (tier: string, subject = 'ada') => `Bearer ${await new SignJWT({ 'custom:subscriptionTier': tier })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setSubject(subject).setIssuer('https://issuer.test').setAudience('aud')
    .setIssuedAt().setExpirationTime('5m').sign(privateKey)}`;
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
  // The refusals run as Bea (her own rate limit); the turn below as Ada.
  const upload = async (headers: Record<string, string>, tier = 'INFINITY', bytes: Uint8Array = png, subject = 'bea') => {
    const r = await fetch(`${base}/api/member/product-connection-chat/attachments`, {
      method: 'POST',
      headers: { authorization: await auth(tier, subject), 'content-type': 'image/png', 'x-attachment-name': 'beach.png', ...headers },
      body: new Blob([new Uint8Array(bytes)]),
    });
    return { status: r.status, body: await r.json() as any };
  };
  /** The two match-chat headers: the match and the message that holds the file. No certificate. */
  const matchFile = (matchId: string, messageId: string) => ({ 'x-attachment-match-id': matchId, 'x-attachment-message-id': messageId });
  const send = async (body: Record<string, unknown>, subject = 'ada') => {
    const r = await fetch(`${base}/api/member/product-connection-chat`, {
      method: 'POST', headers: { authorization: await auth('INFINITY', subject), 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() as any };
  };
  /** A certificate from Chat for `subject` in `matchId` holding these items. */
  const certify = (subject: string, matchId: string, ...items: TestItem[]) => certificate(chatKey, subject, matchId, items);
  const expect = (r: { status: number; body: any }, status: number, error: string, why: string) =>
    assert.deepEqual([r.status, r.body.error], [status, error], why);
  try {
    // Upload: both match-chat headers or neither, and never a certificate.
    expect(await upload({ 'x-attachment-match-id': 'm-ok' }), 400, 'INVALID_ATTACHMENT_REQUEST', 'without the message id');
    expect(await upload({ 'x-attachment-message-id': 'msg-1' }), 400, 'INVALID_ATTACHMENT_REQUEST', 'without the match id');
    expect(await upload({ 'x-attachment-match-id': ' ', 'x-attachment-message-id': 'msg-1' }), 400, 'INVALID_ATTACHMENT_REQUEST', 'a blank match id');
    expect(await upload({ 'x-attachment-match-id': 'm-ok', 'x-attachment-sender': 'match' }), 400, 'INVALID_ATTACHMENT_REQUEST', 'the sender header is gone');
    expect(await upload(matchFile('m-gone', 'msg-5')), 404, 'MATCH_NOT_AVAILABLE', 'the match must be visible');
    expect(await upload({}, 'MUST', png, 'ada'), 403, 'PRO_REQUIRED', 'Must and Super may select files, but sending needs Pro');

    // Without a certificate header: the upload records the message and the bytes' SHA-256, and no sender.
    const fromMatch = await upload(matchFile('m-ok', 'msg-1'), 'INFINITY', png, 'ada');
    assert.equal(fromMatch.status, 202, JSON.stringify(fromMatch.body));
    assert.deepEqual([fromMatch.body.attachment.source, 'sender' in fromMatch.body.attachment], ['match_chat', false]);
    const id = fromMatch.body.attachment.attachmentId as string;
    const recorded = (await attachmentStore.get('ada', id))!.record;
    assert.deepEqual([recorded.matchId, recorded.messageId, recorded.sha256, 'sender' in recorded], ['m-ok', 'msg-1', sha256Base64Url(png), false]);
    // Also on a match without message history: whether it may be read depends on who sent it, known only at the turn.
    const cyOwn = (await upload(matchFile('m-private', 'msg-own'), 'INFINITY', png, 'cy')).body.attachment.attachmentId as string;
    const cyPartner = (await upload(matchFile('m-private', 'msg-partner'), 'INFINITY', png, 'cy')).body.attachment.attachmentId as string;
    const dan1 = (await upload(matchFile('m-ok', 'msg-d1'), 'INFINITY', png, 'dan')).body.attachment.attachmentId as string;
    const dan2 = (await upload(matchFile('m-ok', 'msg-d2'), 'INFINITY', png, 'dan')).body.attachment.attachmentId as string;
    // An iPhone photo: the original HEIC bytes are accepted and converted for the model here.
    const heic = Buffer.from(SMALL_HEIC_BASE64, 'base64');
    const unsent = await upload(matchFile('m-private', 'msg-6'), 'INFINITY', heic, 'ada');
    assert.deepEqual([unsent.status, unsent.body.attachment?.mediaType], [202, 'image/heic']);
    await queue.idle();
    const heicStatus = (await attachmentStore.get('ada', unsent.body.attachment.attachmentId))!.record;
    assert.deepEqual([heicStatus.status, heicStatus.extracted?.text], ['READY', 'A beach photo. TEXT: Goa 2025']);

    // The turn binds it. Refusals first (Dan's file), which leave the file usable.
    const ask = (extra: Record<string, unknown>) => send({ message: 'where is this?', matchId: 'm-ok', attachmentIds: [dan1], ...extra }, 'dan');
    expect(await ask({}), 403, 'MESSAGE_CERTIFICATE_INVALID', 'an unbound file is refused');
    expect(await ask({ attachmentCertificates: [certify('dan', 'm-ok', fileItem('msg-other', png))] }), 403, 'MESSAGE_CERTIFICATE_INVALID', 'no item for its message');
    expect(await ask({ ephemeralMessageContext: { certificates: [certify('dan', 'm-ok', item('t1', 'hi'))] } }), 403, 'MESSAGE_CERTIFICATE_INVALID', 'no item for its message in the context either');
    expect(await ask({ attachmentCertificates: [certify('dan', 'm-ok', fileItem('msg-d1', Buffer.from('other bytes')))] }), 400, 'ATTACHMENT_HASH_MISMATCH', 'the certified file is another file');
    expect(await ask({ attachmentCertificates: [certify('dan', 'm-ok', item('msg-d1', 'just text'))] }), 400, 'ATTACHMENT_HASH_MISMATCH', 'the certified message holds no file');
    expect(await ask({ attachmentCertificates: [certify('dan', 'm-ok', { ...fileItem('msg-d1', png), attachment: { mime: 'image/png' } })] }), 400, 'ATTACHMENT_HASH_MISMATCH', 'a file without a certified hash');
    expect(await ask({ attachmentCertificates: [certify('ada', 'm-ok', fileItem('msg-d1', png))] }), 403, 'MESSAGE_CERTIFICATE_INVALID', 'a certificate for another member');
    expect(await ask({ attachmentCertificates: [certificate(newCertificateKey(), 'dan', 'm-ok', [fileItem('msg-d1', png)])] }), 403, 'MESSAGE_CERTIFICATE_INVALID', 'not signed by Chat');
    expect(await ask({ contextOptions: { includeMessageHistory: false }, attachmentCertificates: [certify('dan', 'm-ok', fileItem('msg-d1', png, 'match'))] }), 403, 'MESSAGE_CONTEXT_NOT_ALLOWED', 'a partner file needs includeMessageHistory');
    // Duplicates: within one list never; across the two lists only when identical.
    expect(await ask({ attachmentCertificates: [certify('dan', 'm-ok', fileItem('msg-d1', png)), certify('dan', 'm-ok', fileItem('msg-d1', png))] }), 403, 'MESSAGE_CERTIFICATE_INVALID', 'twice in attachmentCertificates');
    expect(await ask({
      ephemeralMessageContext: { certificates: [certify('dan', 'm-ok', { ...fileItem('msg-d1', png), text: '[Photo] Sunset' })] },
      attachmentCertificates: [certify('dan', 'm-ok', fileItem('msg-d1', png))],
    }), 403, 'MESSAGE_CERTIFICATE_INVALID', 'the same message certified differently in the two lists');
    // The 30-message cap counts unique messages across both lists.
    const many = Array.from({ length: 29 }, (_, i) => item(`c${i}`, `message ${i}`));
    expect(await ask({
      ephemeralMessageContext: { certificates: [certify('dan', 'm-ok', ...many)] },
      attachmentCertificates: [certify('dan', 'm-ok', fileItem('msg-d1', png), item('msg-extra', 'x'))],
    }), 403, 'MESSAGE_CERTIFICATE_INVALID', '31 unique messages');
    expect(await ask({ attachmentCertificates: [certify('dan', 'm-ok', fileItem('msg-d1', png))], attachmentIds: undefined }), 400, 'INVALID_CONTEXTUAL_CHAT_REQUEST', 'attachmentCertificates need files');

    // Bound by ephemeralMessageContext alone: the file's item is an excerpt too.
    const viaContext = await ask({ ephemeralMessageContext: { certificates: [certify('dan', 'm-ok', item('t1', 'Look where I am'), fileItem('msg-d1', png))] } });
    assert.equal(viaContext.status, 200, JSON.stringify(viaContext.body));
    assert.deepEqual([viaContext.body.contextUsed.attachmentCount, viaContext.body.contextUsed.messageCount], [1, 2]);
    assert.match(prompts.at(-1)!, /"sharedBy":"your match"/);
    // Identical in both lists, 30 unique messages in total: fine.
    const sameItem = fileItem('msg-d2', png, 'self'); // same sentAt, even across a clock tick
    const both = await send({
      message: 'and this one?', matchId: 'm-ok', attachmentIds: [dan2],
      ephemeralMessageContext: { certificates: [certify('dan', 'm-ok', ...many, sameItem)] },
      attachmentCertificates: [certify('dan', 'm-ok', sameItem)],
    }, 'dan');
    assert.equal(both.status, 200, JSON.stringify(both.body));
    assert.deepEqual([both.body.contextUsed.attachmentCount, both.body.contextUsed.messageCount], [1, 30]);
    assert.match(prompts.at(-1)!, /"sharedBy":"you"/);

    // No message history on the match: the member's own file works through attachmentCertificates; the partner's does not.
    const privateAsk = (attachmentId: string, messageId: string, sender: 'self' | 'match') => send({
      message: 'what is this?', matchId: 'm-private', attachmentIds: [attachmentId],
      attachmentCertificates: [certify('cy', 'm-private', fileItem(messageId, png, sender))],
    }, 'cy');
    expect(await privateAsk(cyPartner, 'msg-partner', 'match'), 403, 'MESSAGE_CONTEXT_NOT_ALLOWED', 'a partner file without message history');
    const own = await privateAsk(cyOwn, 'msg-own', 'self');
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.deepEqual([own.body.contextUsed.attachmentCount, own.body.contextUsed.messageCount], [1, 0], 'attachmentCertificates never become excerpts');
    assert.ok(!prompts.at(-1)!.includes('[Photo]'), 'the binding item is not quoted to the model');
    assert.match(prompts.at(-1)!, /"sharedBy":"you","content":"A beach photo\. TEXT: Goa 2025"/);

    // Ada: product chats and other matches never take it; bound by attachmentCertificates it is read once.
    assert.equal((await send({ message: 'where is this?', attachmentIds: [id] })).body.error, 'ATTACHMENT_NOT_USABLE', 'not in a product chat');
    assert.equal((await send({ message: 'where is this?', matchId: 'm-other', attachmentIds: [id] })).body.error, 'ATTACHMENT_NOT_USABLE', 'not in another match');
    // A long caption (the certificate is over Node's 16 KiB header limit) is fine: certificates travel in the body.
    const captioned = certify('ada', 'm-ok', { ...fileItem('msg-1', png, 'match'), text: `[Photo] ${'Sunset over Goa. '.repeat(1200)}` });
    assert.ok(captioned.length > 16 * 1024);
    const turn = await send({
      message: 'where is this?', matchId: 'm-ok', attachmentIds: [id], sessionOptions: { persist: true },
      attachmentCertificates: [captioned],
    });
    assert.equal(turn.status, 200, JSON.stringify(turn.body));
    assert.equal(turn.body.contextUsed.attachmentCount, 1);
    assert.match(prompts.at(-1)!, /"sharedBy":"your match","content":"A beach photo\. TEXT: Goa 2025"/);
    // Deleted after the turn; the saved session names the file but keeps neither an id nor its content.
    assert.deepEqual(container.names('attachments/ephemeral/').filter((n) => n.includes(stableReference(id))), []);
    const saved = (await sessionStore.get('ada', turn.body.session.sessionId))!;
    assert.deepEqual(saved.messages[0]!.attachments, [{ name: 'beach.png', kind: 'image', source: 'match_chat' }]);
    assert.ok(!JSON.stringify(saved).includes('beach photo') && !JSON.stringify(saved).includes('Goa 2025'), 'nothing of the match file is stored');
    assert.equal((await send({ message: 'again?', matchId: 'm-ok', attachmentIds: [id], attachmentCertificates: [certify('ada', 'm-ok', fileItem('msg-1', png))] })).body.error, 'ATTACHMENT_NOT_FOUND', 'one turn only');

    // Messages: the excerpts are built from the certificates (certified sender and text), trimmed, never refused.
    const sentAt = Date.UTC(2026, 0, 15, 18, 0, 0);
    const messages = certificate(chatKey, 'ada', 'm-ok', [
      item('t1', 'Shall we go to Goa?', 'self', { sentAt }),
      item('t2', `Yes! ${'very long '.repeat(1000)}`, 'match', { sentAt: sentAt + 60_000 }),
    ]);
    const asked = await send({ message: 'what did we plan?', matchId: 'm-ok', ephemeralMessageContext: { certificates: [messages], userConfirmed: true } });
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    assert.deepEqual([asked.body.contextUsed.messageHistory, asked.body.contextUsed.messageCount], [true, 2]);
    const prompt = prompts.at(-1)!;
    assert.match(prompt, /\{"speaker":"You","sentAt":"2026-01-15T18:00:00.000Z","text":"Shall we go to Goa\?"\}/);
    assert.match(prompt, /\{"speaker":"Your match","sentAt":"2026-01-15T18:01:00.000Z","text":"Yes! (very long ){399}very ","truncated":true\}/, 'cut to 4000 characters');
    const forged = await send({ message: 'x', matchId: 'm-ok', ephemeralMessageContext: { certificates: [certificate(newCertificateKey(), 'ada', 'm-ok', [item('t1', 'forged')])] } });
    assert.deepEqual([forged.status, forged.body.error], [403, 'MESSAGE_CERTIFICATE_INVALID']);
    assert.ok(!prompts.at(-1)!.includes('forged'), 'a refused certificate never reaches the model');
    const plain = await send({ message: 'x', matchId: 'm-ok', ephemeralMessageContext: { excerpts: [{ speaker: 'self', sentAt: new Date().toISOString(), text: 'hi' }] } });
    assert.deepEqual([plain.status, plain.body.error], [400, 'INVALID_CONTEXTUAL_CHAT_REQUEST'], 'plain-text excerpts are not accepted');

    // The account erasure worker removes sessions and every attachment of the member.
    const eraser = createUserDataEraser(sessionStore, undefined, { attachments: attachmentStore });
    const erased = await eraser.eraseUser('ada');
    assert.ok((erased.attachmentBlobs ?? 0) >= 2, 'the unsent upload is erased too');
    for (const member of ['bea', 'cy', 'dan']) await eraser.eraseUser(member);
    assert.deepEqual(container.names(), []);
  } finally {
    server.close();
    jwks.close();
  }
});

test('isolated media workers never publish the member identity or charge twice on duplicate delivery', async () => {
  const store = new AttachmentStore(new MemoryContainer().asContainer());
  const ledger = new AttachmentUsageLedger(new ProStore(new MemoryProTable()), {burstFiles:100, burstWindowMs:600000});
  const keys = new SealedEnvelope(randomBytes(32));
  let message = '', calls = 0;
  const producer = new MediaPublisher(async () => keys, async (text, delay) => {
    assert.equal(delay, 3);
    message = text;
  });
  const lease = new Date(Date.now()+180000).toISOString();
  const r = record({leaseUntil:lease, kind:'image', reader:'vision', mediaType:'image/png', extension:'png'});
  const processor = new AttachmentProcessor({
    vision:{describe:async()=>{calls++;return {text:'ok', inputTokens:10, outputTokens:1};}},
  },DEFAULT_ATTACHMENT_RATES, 50);
  const makeWorker = () => new AttachmentProcessingQueue(store,processor,ledger,1,quiet);
  await producer.prepare('m1',r.attachmentId,lease);
  assert.ok(!message.includes(r.attachmentId) && !message.includes('subject'));
  await assert.rejects(deliverMedia(message,keys,store,makeWorker()),/not committed/);
  await store.create('m1',r,Buffer.from('synthetic'));
  await assert.rejects(deliverMedia(message,new SealedEnvelope(randomBytes(32)),store,makeWorker()));
  const attempts=await Promise.allSettled(Array.from({length:20},()=>deliverMedia(message,keys,store,makeWorker())));
  assert.ok(attempts.some(a=>a.status==='fulfilled'));
  assert.equal((await store.get('m1',r.attachmentId))?.record.status,'READY');
  await deliverMedia(message,keys,store,makeWorker());
  assert.equal(calls,1);
  await store.delete('m1',r.attachmentId);
  await deliverMedia(message,keys,store,makeWorker(),Date.now()+200000);
  assert.equal(await store.get('m1',r.attachmentId),undefined);
});
