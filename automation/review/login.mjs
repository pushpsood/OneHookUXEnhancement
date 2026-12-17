import { writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
const {GAMMA_ACCOUNT,GAMMA_LOGIN,GAMMA_CLIENT,EXPECT_REVISION,AGENT_TEMPDIRECTORY} = process.env;
assert.ok(/^[0-9a-f]{40}$/.test(EXPECT_REVISION) && /^mr-onehook-qa-[a-f0-9]{26}$/.test(GAMMA_ACCOUNT));
const health = await fetch('https://chatbot.gamma.onehook.club/health',{redirect:'error'});
assert.ok(health.ok && health.headers.get('x-onehook-revision')===EXPECT_REVISION);
const r = await fetch('https://cognito-idp.ap-south-1.amazonaws.com/',{
  method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
  headers:{'Content-Type':'application/x-amz-json-1.1','X-Amz-Target':'AWSCognitoIdentityProviderService.InitiateAuth'},
  body:JSON.stringify({AuthFlow:'USER_PASSWORD_AUTH', ClientId:GAMMA_CLIENT,
    AuthParameters:{USERNAME:GAMMA_ACCOUNT,PASSWORD:GAMMA_LOGIN}})
});
const token = (await r.json()).AuthenticationResult?.IdToken;
assert.ok(r.ok && token, 'Synthetic sign-in failed');
const user = JSON.parse(Buffer.from(token.split('.')[1],'base64url'));
assert.ok(user.iss.endsWith('/ap-south-1_7cHT1Kxr6') && user['cognito:username']===GAMMA_ACCOUNT);
await writeFile(AGENT_TEMPDIRECTORY+'/qa.json', JSON.stringify({token,feedbackOnly:true,match:randomUUID()}),{mode:0o600,flag:'wx'});
