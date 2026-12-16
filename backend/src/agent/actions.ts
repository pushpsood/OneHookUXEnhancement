import { randomBytes } from 'node:crypto';
import type { ContainerClient } from '@azure/storage-blob';
import type { ContextualChatInput } from '../contextTypes';
import type { MatchSuggestion } from '../matchingSuggestionClient';
import { stableReference } from '../plaintextChatSessionStore';
import { Refusal } from './turnContext';

const lifetime = 5 * 60_000;
type Pending =
  | { kind: 'discover'; session: string; code: string; proposal: MatchSuggestion; generation: number }
  | { kind: 'context'; scope: string; limit: number };
type RecordWithExpiry = Pending & { expires: number };

function scope(input: ContextualChatInput) {
  return stableReference(JSON.stringify([
    input.matchId, input.message, input.sessionId, input.persistSession, input.includeProfile,
    input.includeMessageHistory, input.attachmentIds,
  ]));
}

export function decision(input: ContextualChatInput) {
  if (input.matchId || input.contextRequestId || input.attachmentIds.length) return;
  const command = /^(confirm|cancel) ([a-f0-9]{10})$/i.exec(input.message);
  if (command) return { approve: command[1]!.toLowerCase() === 'confirm', code: command[2]!.toUpperCase() };
}

// This store owns short-lived capabilities. A caller never supplies the proposed
// write payload. The only saved suggestion is derived from server-approved topics.
export class ActionStore {
  constructor(private readonly container: ContainerClient, private readonly now = Date.now) {}

  private blob(subject: string, slot: string) {
    return this.container.getBlockBlobClient('turns/' + stableReference(subject) + '/pending-' + slot + '.json');
  }

  private async put(subject: string, slot: string, value: Pending) {
    await this.blob(subject, slot).uploadData(Buffer.from(JSON.stringify({ ...value, expires: this.now() + lifetime })));
  }

  private async take(subject: string, slot: string, valid: (item: RecordWithExpiry) => boolean) {
    const blob = this.blob(subject, slot);
    const refused = () => new Refusal(409, 'ACTION_EXPIRED_OR_USED');
    try {
      const { etag } = await blob.getProperties();
      if (!etag) throw refused();
      const item: RecordWithExpiry = JSON.parse((await blob.downloadToBuffer(0, undefined, { conditions: { ifMatch: etag } })).toString());
      if (!(item.expires > this.now()) || !valid(item)) throw refused();
      // Atomic compare and swap. Only one worker can pass, even with different
      // idempotency keys. Leave a tombstone if downstream delivery is uncertain.
      await blob.uploadData(Buffer.from('{}'), { conditions: { ifMatch: etag } });
      return item;
    } catch (error) {
      if ([404, 409, 412].includes((error as { statusCode?: number }).statusCode ?? 0)) throw refused();
      throw error;
    }
  }

  // A marker prevents duplicate feedback across workers. The metric contains
  // one boolean, with no question, response, session ID, subject or match.
  async rate(subject: string, exchangeId: string, helpful: boolean) {
    const marker = this.blob(subject, 'rating-' + stableReference(exchangeId));
    try {
      await marker.uploadData(Buffer.from('{}'), { conditions: { ifNoneMatch: '*' } });
    } catch (error) {
      if ([409, 412].includes((error as {statusCode?: number}).statusCode ?? 0)) return false;
      throw error;
    }
    console.info('Member reply feedback', { helpful });
    return true;
  }

  private slot(sessionId?: string) {
    return 'discover-' + stableReference(sessionId ?? '');
  }

  async discard(subject: string, sessionId: string | undefined, code: string) {
    try {
      await this.take(subject, this.slot(sessionId), item => item.kind === 'discover'
        && item.session === stableReference(sessionId ?? '') && item.code === stableReference(code));
    } catch (error) {
      if (!(error instanceof Refusal && error.message === 'ACTION_EXPIRED_OR_USED')) throw error;
    }
  }

  async propose(subject: string, sessionId: string | undefined, proposal: MatchSuggestion, generation: number) {
    const code = randomBytes(5).toString('hex').toUpperCase();
    await this.put(subject, this.slot(sessionId), { kind: 'discover', session: stableReference(sessionId ?? ''), code: stableReference(code), proposal, generation });
    return code;
  }

  async consume(subject: string, input: ContextualChatInput) {
    const command = decision(input);
    if (!command) throw new Refusal(400, 'INVALID_CONFIRMATION');
    const item = await this.take(subject, this.slot(input.sessionId), pending => pending.kind === 'discover'
      && pending.session === stableReference(input.sessionId ?? '') && pending.code === stableReference(command.code));
    if (item.kind !== 'discover') throw new Refusal(409, 'ACTION_EXPIRED_OR_USED');
    return command.approve ? item : undefined;
  }

  async pause(subject: string, id: string, input: ContextualChatInput, limit: number) {
    await this.put(subject, stableReference(id), { kind: 'context', scope: scope(input), limit });
  }

  async resume(subject: string, input: ContextualChatInput, count: number) {
    if (!input.contextRequestId || !input.matchId || !input.includeMessageHistory) throw new Refusal(400, 'INVALID_CONTEXT_RESUME');
    await this.take(subject, stableReference(input.contextRequestId), item => item.kind === 'context'
      && item.scope === scope(input) && count <= item.limit);
  }
}
