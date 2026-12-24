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
