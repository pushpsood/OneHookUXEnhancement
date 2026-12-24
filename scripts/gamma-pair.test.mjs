import assert from 'node:assert/strict';
import test from 'node:test';
import { isGammaMatchmakingMember } from './gamma-pair.mjs';

// Local claim objects only. No Identity calls, phone registrations or stored members.
const member = {
  iss: 'https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_7cHT1Kxr6',
  token_use: 'id',
  'cognito:username': 'b'.repeat(64),
  phone_number_verified: true,
  phone_number: '+155501086' + '00',
};

test('only the Mr OneHook series is eligible, separate from all Backend test ranges', () => {
  for (let n = 0; n < 10000; n++) {
    const phone_number = '+1555010' + String(n).padStart(4, '0');
    assert.equal(isGammaMatchmakingMember({ ...member, phone_number }), n >= 8600 && n < 8700);
  }
});

test('matchmaking refuses direct QA users, Backend probes, other issuers and unverified numbers', () => {
  for (const invalid of [
    { 'cognito:username': 'mr-onehook-qa-' + 'a'.repeat(26) },
    { 'cognito:username': 'zz-matching-probe-' + 'a'.repeat(20) },
    { iss: 'https://example.invalid' }, { token_use: 'access' },
    { phone_number_verified: false }, { phone_number_verified: 'false' }, { phone_number: undefined },
  ]) assert.equal(isGammaMatchmakingMember({ ...member, ...invalid }), false);
});

test('Gamma waits for this activation and saves versioned preferences before discovery', async () => {
  const { configureMatching } = await import('./gamma-pair.mjs');
  const states = [
    { status: 'READY', generation: 2, discoveryAvailable: true },
    { status: 'PREPARING', generation: 3, discoveryAvailable: false },
    { status: 'READY', generation: 3, discoveryAvailable: true },
  ];
  const poll = async (read, ready) => {
    while (states.length) if (ready(await read())) return;
    assert.fail('Matching did not activate');
  };
  const paths = [];
  async function request(i, path, body, method) {
    paths.push(path);
    if (path === '/matching/activation') return states.shift();
    assert.equal(states.length, 0);
    if (path === '/matching/location') return {};
    if (!body) return { preferenceVersion: 8 };
    assert.equal(method, 'PUT');
    assert.equal(body.preferenceVersion, 8);
    assert.equal(body.readyForIntroductions, undefined);
    return { ...body, preferenceVersion: 9 };
  }
  await configureMatching(request, poll, 0, 'qa', 3, { lat: 1, lon: 1 });
  assert.deepEqual(paths.slice(-3), ['/matching/qa/preferences', '/matching/qa/preferences', '/matching/location']);
});

test('the Kyoto plan must use one of the two shared interests in this fixture', async () => {
  const { checkPairDate } = await import('./gamma-pair.mjs');
  const result = { contextUsed: { match: true }, reply: 'You both mentioned hiking. Kyoto' };
  checkPairDate(result);
  assert.throws(() => checkPairDate({ ...result, contextUsed: { match: false } }));
  assert.throws(() => checkPairDate({ ...result, reply: 'You both mentioned art. Kyoto' }));
  assert.throws(() => checkPairDate({ ...result, reply: 'You both mentioned music. Paris' }));
});
