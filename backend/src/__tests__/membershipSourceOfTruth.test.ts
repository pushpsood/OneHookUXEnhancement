import test from 'node:test';
import assert from 'node:assert/strict';
import { SUBSCRIPTION_TIERS } from 'onehook-api-client/membership';
import { lex, productionSources } from './contract/sourceScan';

// Membership tiers come ONLY from onehook-api-client (owned by the OneHook backend Smithy model).
// Production sources must not spell a tier out as a string literal.
test('no production source hardcodes a membership tier name', () => {
  const names = [...SUBSCRIPTION_TIERS.flatMap((t) => [t.wire, t.displayName])];
  const literal = new RegExp(`(["'\`])(${names.join('|')})\\1`, 'gi');
  const offenders: string[] = [];
  const sources = productionSources();
  assert.ok(sources.some(({ file }) => file === 'src/pro/stateMembershipClient.ts'));
  for (const { file, text } of sources) {
    for (const m of lex(text).code.matchAll(literal)) offenders.push(`${file}: ${m[0]}`);
  }
  assert.deepEqual(offenders, []);
});

test('the tiers that include Mr OneHook Pro come from the shared catalog (no setting can add one)', async () => {
  const { SubscriptionTier } = await import('onehook-api-client');
  const { resolveEntitlement } = await import('../memberRouting');
  const { loadContextualFeatureConfig } = await import('../contextConfig');
  const config = loadContextualFeatureConfig({ MR_ONEHOOK_PRO_INCLUDED_TIERS: 'must,super' } as NodeJS.ProcessEnv);
  for (const info of SUBSCRIPTION_TIERS) {
    const plan = (await resolveEntitlement(config, undefined, 'm1', info.wire)).plan;
    assert.equal(plan, info.includesMrOneHookPro ? 'PRO' : 'FREE', info.wire);
  }
  assert.equal((await resolveEntitlement(config, undefined, 'm1', SubscriptionTier.INFINITY)).plan, 'PRO');
  assert.equal((await resolveEntitlement(config, undefined, 'm1', SubscriptionTier.SUPER)).plan, 'FREE');
});
