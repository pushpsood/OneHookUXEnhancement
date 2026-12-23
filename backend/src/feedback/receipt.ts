import { SealedEnvelope, envelopeKey } from '../sealedEnvelope';
import type { ContainerClient } from '@azure/storage-blob';
import { stableReference } from '../plaintextChatSessionStore';
import { scenario, type Evidence } from './reviewer';

export interface Exchange {
  requestId: string;
  sessionId?: string;
  original?: string;
  execution?: Evidence['execution'];
  question: string;
  reply: string;
  connected: boolean;
  privateContext: boolean;
  prior?: NonNullable<Evidence['prior']> | undefined;
  kind?: string | undefined;
}
export type Receipt = Omit<Evidence, 'helpful' | 'detail'> & {
  id: string;
  expires: number;
  sessionId?: string;
};
export const clean = (text: string, length: number) =>
  text
    .slice(0, length)
    .replace(
      /\b(?:Bearer|password|secret|api[_ -]?key|token|otp)\s*[:=]?\s+\S+|\b(?:password|secret|api[_ -]?key|token|otp)[:=]\S+/gi,
      '[removed]',
    )
    .replace(
      /https?:\/\/\S+|[^\s@]{1,128}@[^\s@]+|\+?\d[\d .()-]{6,}\d|\b(?:Confirm|Cancel) [a-f0-9]{10}\b|[a-z0-9_-]{24,}/gi,
      '[removed]',
    );

function history(turn: Exchange) {
  // The reply model uses at most 16K serialized characters. Reserve enough
  // UTF-8 bytes for that whole window, then include older eligible context.
  const pairs = turn.prior ?? [];
  let remaining = 52_000;
  const prior = [];
  for (let i = pairs.length - 1; i >= 0; --i) {
    const pair = pairs[i]!;
    const row = { question: clean(pair.question, 16000), reply: clean(pair.reply, 16000) };
    remaining -= Buffer.byteLength(JSON.stringify(row)) + 1;
    if (remaining < 0) break;
    prior.push(row);
  }
  return prior.reverse();
}

// Unsaved turns require no storage. Saved chats retain the same opaque proof
// in the original session write, so refresh cannot change what the model saw.
export class Receipts extends SealedEnvelope {
  issue(subject: string, turn: Exchange, now: number): string {
    const id = stableReference(JSON.stringify([subject, turn.requestId]));
    if (turn.original) {
      try {
        const saved: Receipt = this.open(subject, turn.original);
        if (saved.id !== id || saved.sessionId !== turn.sessionId || saved.connected !== turn.connected)
          return '';
        if (saved.expires > now + 3600_000) return turn.original;
        return this.seal(subject, { ...saved, expires: now + 86400_000 });
      } catch {
        return '';
      } // Never rebuild a damaged snapshot from today's history.
    }
    const restricted = turn.privateContext || turn.connected;
    const prior = restricted ? [] : history(turn);
    const trace = turn.execution;
    const data: Receipt = {
      id,
      ...(turn.sessionId && { sessionId: turn.sessionId }),
      connected: turn.connected,
      scenario: scenario(turn.kind ?? trace?.route),
      expires: now + 86400_000,
      ...(trace && {
        execution: {
          ...trace,
          history: { ...trace.history, omitted: Math.max(0, trace.history.available - prior.length) },
          ...(restricted && { restricted: true }),
        },
      }),
      ...(!restricted && {
        prompt: clean(turn.question, 16000),
        answer: clean(turn.reply, 16000),
        ...(prior.length && { prior }),
      }),
    };
    if (data.execution && restricted) {
      delete data.execution.preferences;
      delete data.execution.match;
      delete data.execution.observations;
      delete data.execution.guidance;
      delete data.execution.forecast;
    }
    // Keep oversized, unusually escaped text outside the wire ceiling. Remove
    // oldest pairs first. Encrypt once and record any omissions explicitly.
    let bytes = Buffer.byteLength(JSON.stringify(data));
    while (bytes > 172_000 && data.prior?.length) {
      bytes -= Buffer.byteLength(JSON.stringify(data.prior.shift()));
      if (data.execution) data.execution.history.omitted++;
    }
    const proof = this.seal(subject, data);
    if (proof.length > 230000) return '';
    return proof;
  }
}

export async function receiptKey(container: ContainerClient, create = true) {
  return new Receipts(await envelopeKey(container, 'feedback-keys/v1', create));
}
