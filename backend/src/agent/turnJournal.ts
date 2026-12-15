import type { ContainerClient } from '@azure/storage-blob';
import type { ContextualChatInput } from '../contextTypes';
import type { ProductConnectionChatResponseContent as Answer } from '../generated/mrOneHookModels';
import { stableReference } from '../plaintextChatSessionStore';

export class TurnConflict extends Error {
  constructor(readonly code: 'TURN_IN_PROGRESS' | 'TURN_KEY_REUSED' | 'TURN_ALREADY_COMPLETED') {
    super(code);
  }
}

// The only copy of an answer is in the member's opt-in session. Keep no inputs,
// credentials, topics, raw member IDs, model text or excerpts in the claim.
type Receipt = Pick<Answer, 'contextUsed' | 'remainingMessages' | 'plan' | 'evictedSessionIds'> & {
  suggestionStatus?: NonNullable<Answer['matchSuggestion']>['status'];
};
export type Claim = {
  finish(answer: Answer): Promise<void>;
  cancel(): Promise<void>;
};
export interface TurnJournal {
  begin(subject: string, key: string, input: ContextualChatInput): Promise<Claim | Receipt>;
}

export class BlobTurnJournal implements TurnJournal {
  constructor(private readonly container: ContainerClient) {}

  async begin(subject: string, key: string, input: ContextualChatInput): Promise<Claim | Receipt> {
    const blob = this.container.getBlockBlobClient('turns/' + stableReference(subject) + '/' + stableReference(key) + '.json');
    const fingerprint = stableReference(JSON.stringify([subject, key, input]));
    const bytes = (receipt?: Receipt) => Buffer.from(JSON.stringify({ fingerprint, receipt }));
    let etag;
    try {
      const created = await blob.uploadData(bytes(), { conditions: { ifNoneMatch: '*' } });
      etag = created.etag;
    } catch (error) {
      if (![409, 412].includes((error as {statusCode?:number}).statusCode ?? 0)) throw error;
      const row = JSON.parse((await blob.downloadToBuffer()).toString('utf8'));
      if (row.fingerprint !== fingerprint) throw new TurnConflict('TURN_KEY_REUSED');
      if (!row.receipt) throw new TurnConflict('TURN_IN_PROGRESS');
      return row.receipt;
    }
    if (!etag) throw new Error('Missing turn ETag');
    const conditions = { ifMatch: etag };
    return {
      finish: async ({ contextUsed, plan, remainingMessages, matchSuggestion, evictedSessionIds }) => {
        await blob.uploadData(bytes({
          contextUsed,
          ...(plan && { plan }),
          ...(remainingMessages !== undefined && { remainingMessages }),
          ...(matchSuggestion && { suggestionStatus: matchSuggestion.status }),
          ...(evictedSessionIds && { evictedSessionIds }),
        }), { conditions });
      },
      cancel: async () => { await blob.deleteIfExists({ conditions }); },
    };
  }
}
