import test from 'node:test';
import assert from 'node:assert/strict';
import { planningRequest } from '../knowledge/dateIntent';
import { outing } from '../knowledge/outings';

test('date planning keeps dietary and spending constraints when phrasing or the plan changes', () => {
  const original = 'Plan a date in Pune under 2000 with vegetarian food';
  const suggest = (question: string, previous?: string) => {
    const request = planningRequest(question, previous ? [{
      role: 'user', content: previous, createdAt: '2026-01-05T11:00:00Z', exchangeId: 'synthetic',
    }] : []);
    assert.equal(request?.kind, 'date');
    assert.ok(request?.city && 'city' in request.city);
    const city = request.city.city;
    const reply = outing(city, request.details, { question, shared: undefined }, false, false);
    return { city: city.name, reply };
  };
  for (const question of [
    original,
    'Plan a vegetarian date in Pune with a total budget of 2000. Just suggest a plan; keep matching off.',
  ]) {
    const { city, reply } = suggest(question);
    assert.equal(city, 'Pune');
    assert.match(reply, /\bvegetarian\b/i);
    assert.match(reply, /\b2000\b/);
    assert.doesNotMatch(reply, /agree on a spending cap/i);
  }
  const second = suggest('Plan a vegan date in Jaipur under ₹1,500');
  assert.equal(second.city, 'Jaipur');
  assert.match(second.reply, /\bvegan\b/i);
  assert.match(second.reply, /\b1,?500\b/);
  const changed = suggest('Make it vegan and under 850', original);
  assert.equal(changed.city, 'Pune');
  assert.match(changed.reply, /\bvegan\b/i);
  assert.match(changed.reply, /\b850\b/);
  assert.doesNotMatch(changed.reply, /\b(?:vegetarian|2000)\b/i);
  const control = suggest('Plan a quiet date in Pune tomorrow at 6');
  assert.doesNotMatch(control.reply, /vegetarian|vegan|spending cap|budget|₹/i);
});
