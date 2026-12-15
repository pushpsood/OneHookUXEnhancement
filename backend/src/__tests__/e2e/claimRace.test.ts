import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BlobServiceClient } from '@azure/storage-blob';
import { BlobTurnJournal, TurnConflict } from '../../agent/turnJournal';
import { parseContextualChatInput } from '../../contextTypes';

test('32 racing agents sharing Azurite acquire exactly one claim per member and key', async () => {
  const container = BlobServiceClient.fromConnectionString(process.env.AZURITE_CONNECTION_STRING!)
    .getContainerClient('race' + Date.now());
  await container.create();
  const input = parseContextualChatInput({ message: 'weekly check-in' }, 4000);
  const key = randomUUID();
  const results = await Promise.allSettled(Array.from({ length: 32 }, () =>
    new BlobTurnJournal(container).begin('synthetic', key, input)));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  for (const result of results) {
    if (result.status === 'rejected') {
      assert.ok(result.reason instanceof TurnConflict);
      assert.equal(result.reason.code, 'TURN_IN_PROGRESS');
    }
  }
});
