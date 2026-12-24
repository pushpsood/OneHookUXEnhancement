// This is a local accident guard. The Gamma services authenticate the actual token.
// Identity issues opaque handles for this series. Never use the Backend roster,
// release / local lifecycle numbers, direct Cognito test users or real phone numbers.
export function isGammaMatchmakingMember(claims) {
  return claims?.iss === 'https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_7cHT1Kxr6'
    && claims.token_use === 'id'
    && claims.phone_number_verified === true
    && /^\+155501086[0-9]{2}$/.test(claims.phone_number)
    && /^[0-9a-f]{64}$/.test(claims['cognito:username']);
}

// State's opt-in is asynchronous. An earlier READY event belongs to a different
// enrollment. The current Gamma API derives readiness from saved preferences.
export async function configureMatching(request, poll, i, id, generation, location) {
  if (!Number.isSafeInteger(generation)) throw new Error('Missing enrollment generation');
  await poll(() => request(i, '/matching/activation'),
    row => row.status === 'READY' && row.discoveryAvailable === true && row.generation === generation,
    'Matching activation');
  const path = '/matching/' + id + '/preferences';
  const { preferenceVersion } = await request(i, path);
  if (!Number.isSafeInteger(preferenceVersion)) throw new Error('Missing Gamma preference version');
  const gender = i === 0 ? 'FEMALE' : 'MALE';
  const prefs = await request(i, path, { minAge: 30, maxAge: 40, maxDistanceKm: 3,
    interestedInGenders: [gender], preferenceVersion, datingGoal: 'MARRIAGE', datingGoalMode: 'PREFERRED' }, 'PUT');
  if (prefs.preferenceVersion !== preferenceVersion + 1 || prefs.readyUntil ||
      prefs.minAge !== 30 || prefs.maxAge !== 40 || prefs.maxDistanceKm !== 3 ||
      prefs.interestedInGenders?.length !== 1 || prefs.interestedInGenders[0] !== gender) {
    throw new Error('Gamma preferences did not activate as expected');
  }
  await request(i, '/matching/location', location);
}

// Outing suggestions name recognized interests (hiking) even when the venue
// category used for planning is broader (the outdoors).
export function checkPairDate({ contextUsed, reply }) {
  if (!contextUsed?.match) throw new Error('Date plan did not use the connection');
  if (!/\bboth mentioned (hiking|music|the outdoors)\b/i.test(reply)) throw new Error('Date plan missed a shared interest');
  if (!reply.includes('Kyoto')) throw new Error('Date plan missed the requested city');
}
