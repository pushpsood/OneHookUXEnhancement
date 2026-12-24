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
