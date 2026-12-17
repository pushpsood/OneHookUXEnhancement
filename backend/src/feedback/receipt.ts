import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { ContainerClient } from '@azure/storage-blob';
import { stableReference } from '../plaintextChatSessionStore';
import { scenario, type Evidence } from './reviewer';

export interface Exchange {
  requestId: string;
  question: string;
  reply: string;
  connected: boolean;
  privateContext: boolean;
  prior?: NonNullable<Evidence['prior']> | undefined;
  kind?: string | undefined;
}
export type Receipt = Omit<Evidence, 'helpful' | 'detail'> & { id: string; expires: number };
export const clean = (text: string, length: number) => text.slice(0, length)
  .replace(/https?:\/\/\S+|\S+@\S+|\+?\d[\d .()-]{6,}\d|\b(?:Confirm|Cancel) [a-f0-9]{10}\b|[a-z0-9_-]{24,}/gi, '[removed]');

// A member-bound, authenticated encrypted receipt travels only with the response.
// Unrated, unsaved turns produce no server-side transcript or per-turn writes.
export class Receipts {
  constructor(private readonly key: Buffer) {}
  issue(subject: string, turn: Exchange, now: number) {
    const data: Receipt = {
      id: stableReference(JSON.stringify([subject, turn.requestId])), connected: turn.connected,
      scenario: scenario(turn.kind), expires: now + 86400_000,
      ...(!turn.privateContext && !turn.connected && {
        prompt: clean(turn.question, 480), answer: clean(turn.reply, 720),
        ...(turn.prior?.length && { prior: turn.prior.slice(-2).map(pair => ({
          question: clean(pair.question, 200), reply: clean(pair.reply, 240),
        })) }),
      }),
    };
    const proof = this.seal(subject, data);
    // Preserve the existing wire size limit even for multibyte text.
    if (proof.length <= 12000) return proof;
    delete data.prior;
    return this.seal(subject, data);
  }
  seal(binding: string, data: object) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(binding));
    const body = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
  }
  open(binding: string, token: string) {
    const raw = Buffer.from(token, 'base64url');
    if (token !== raw.toString('base64url')) throw new Error('Invalid encoding');
    const cipher = createDecipheriv('aes-256-gcm', this.key, raw.subarray(0, 12));
    cipher.setAAD(Buffer.from(binding));
    cipher.setAuthTag(raw.subarray(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(raw.subarray(28)), cipher.final()]).toString('utf8'));
  }
}

// Shared between replicas, scoped to the private gamma container. Never logged.
export async function receiptKey(container: ContainerClient, create = true) {
  const blob = container.getBlockBlobClient('feedback-keys/v1');
  if (create && !await blob.exists()) {
    try { await blob.uploadData(randomBytes(32), { conditions: { ifNoneMatch: '*' } }); }
    catch (error) {
      if (![409,412].includes((error as {statusCode:number}).statusCode)) throw error;
    }
  }
  const key = await blob.downloadToBuffer();
  if (key.length !== 32) throw new Error('Bad receipt key');
  return new Receipts(key);
}
