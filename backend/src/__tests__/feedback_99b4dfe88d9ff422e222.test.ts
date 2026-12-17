import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewInterests } from '../agent/discover';

test('a polite selection of both topics respects the no-save choice', async () => {
  const pending = await reviewInterests('Hiking', {
    kind: 'interest', topics: ['ice cream'], expiresAt: new Date(Date.now()+60000).toISOString(),
  });
  const noSave = await reviewInterests("Don't save", pending?.step);
  assert.equal(noSave?.step?.kind, 'refine');
  const selected = await reviewInterests('Both please', noSave?.step);
  assert.equal(selected?.step?.kind, 'browse');
  assert.deepEqual(selected?.step?.topics, ['ice cream','hiking']);
  assert.equal(selected?.step?.code, undefined);
});
