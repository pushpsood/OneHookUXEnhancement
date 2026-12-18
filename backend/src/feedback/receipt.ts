import { SealedEnvelope, envelopeKey } from '../sealedEnvelope';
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
export class Receipts extends SealedEnvelope {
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
}

export async function receiptKey(container: ContainerClient, create = true) {
  return new Receipts(await envelopeKey(container, 'feedback-keys/v1', create));
}
