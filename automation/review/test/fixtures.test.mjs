import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { requireQaRegistration } from '../../../scripts/gamma-fixture.mjs';

test('Disposable rating checks abort before submission unless Gamma intake recognizes the exact test account', () => {
  const subject = 'qa-test-only';
  const key = createHash('sha256').update(subject).digest('base64url');
  for (const value of ['', 'invalid', '{}', JSON.stringify({ [key]: 'ci' }), JSON.stringify({other:'qa'})]) {
    assert.throws(() => requireQaRegistration(subject, () => value), /Gamma QA/);
  }
  requireQaRegistration(subject, () => JSON.stringify({ [key]: 'qa' }));
});
