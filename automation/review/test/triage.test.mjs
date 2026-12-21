import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixtureOf, triage} from '../triage.mjs';
const owner = 'z'.repeat(43);
const ref = 'feedback/' + owner + '/' + 'x'.repeat(43) + '.json';
const registry = JSON.stringify({[owner]:'ci'});
test('Only exact registered Gamma partitions identify fixtures', () => {
  assert.equal(fixtureOf(ref, registry), 'ci');
  for (const invalid of [null, '', 'oops', '{}', '[]', JSON.stringify({[owner]:'test'})])
    assert.equal(fixtureOf(ref, invalid), undefined);
  assert.equal(fixtureOf(ref.replace('z', 'X'), registry), undefined);
  assert.equal(fixtureOf(ref + '/other', registry), undefined);
});
test('Triage exposes bounded operational signals and no feedback text or partition keys', () => {
  const report = {ref, at:'2026-12-01T00:00:00Z', symptom:'other', scope:'Needs investigation',
    finding:'other', scenario:'checkIn', expected:'private', key:'private'};
  const state = {report, last:'investigate', investigation:{reason:'private'}};
  const row = {c:report,data:{ticket:{helpful:true,hasDetail:true,detail:'private'}}};
  const view=triage(state,row,registry);
  assert.equal(view.fixture,'ci');
  assert.equal(view.helpful,true);
  assert.equal(view.legacy,true);
  assert.doesNotMatch(JSON.stringify(view),/private|zzz|xxx/);
  assert.equal(triage(state,{...row,c:{key:'new'}}, registry).current,false);
});
