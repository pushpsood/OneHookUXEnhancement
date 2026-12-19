import { test } from 'node:test';
import assert from 'node:assert/strict';
import { continuation } from '../agent/followUp';

test('a date request establishes a task that a short refinement can continue', () => {
  const start = continuation('Help me plan a date.');
  const refine = continuation("Make it a pottery date. Don't save anything.", start?.step);
  assert.equal(start?.step.kind, 'datePlan');
  assert.equal(refine?.step.kind, 'datePlan');
  assert.match(refine?.guide ?? '', /city or town/);
  assert.equal(continuation('New topic: how do tides work?', refine?.step), undefined);
});