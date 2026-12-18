// Runs INSIDE the network-isolated test container. Only loopback HTTP is available.
// A real JWT verifier, member API, session store, router and guardrails handle every turn.
const { createRequire } = require('node:module');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { createInterface } = require('node:readline');
// Stdout is reserved for structured responses. Never export application logs.
global.console = new (require('node:console').Console)(process.stderr);
const app = createRequire(process.cwd() + '/package.json');

async function serve(revision) {
  const { SignJWT, generateKeyPair, exportJWK } = app('jose');
  const { createApp } = app('./dist/app');
  const { loadContextualFeatureConfig } = app('./dist/contextConfig');
  const { PlaintextChatSessionStore } = app('./dist/plaintextChatSessionStore');
  const { MemoryContainer } = app('./dist/__tests__/helpers/memoryContainer');
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const key = { ...(await exportJWK(publicKey)), kid: 'local', alg: 'RS256', use: 'sig' };
  const keys = createServer((_, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ keys: [key] }));
  }).listen(0, '127.0.0.1');
  await once(keys, 'listening');
  const issuer = 'https://replay.invalid';
  const jwt = await new SignJWT({ 'custom:subscriptionTier': 'SUPER' })
    .setProtectedHeader({ alg: 'RS256', kid: key.kid })
    .setSubject(randomUUID())
    .setIssuer(issuer)
    .setAudience('replay')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);
  const policy = { enabled: true, maxSessions: 3, maxMessages: 50, retentionDays: 1 };
  const contextualConfig = loadContextualFeatureConfig({
    CONTEXTUAL_AI_ENABLED: 'true',
    ONEHOOK_STAGE: 'gamma',
    AUTH_ISSUER: issuer,
    AUTH_AUDIENCE: 'replay',
    AUTH_JWKS_URI: 'http://127.0.0.1:' + keys.address().port + '/jwks.json',
    CORS_ALLOWED_ORIGINS: issuer,
    ONEHOOK_DATA_API_URL: 'https://state.invalid',
    ONEHOOK_DATA_API_AWS_REGION: 'ap-south-1',
    AZURE_STORAGE_ACCOUNT: 'replay',
    AZURE_SESSION_CONTAINER: 'sessions',
    CHAT_SESSION_STORAGE_ENABLED: 'true',
    CHAT_SESSION_PLAN_POLICIES: JSON.stringify({ free: policy, pro: policy }),
  });
  let unavailable = false;
  const unsupported = async () => {
    unavailable = true;
    throw Error('External dependency required');
  };
  const server = createApp({
    revision,
    contextualConfig,
    corsAllowedOrigins: [],
    contextualServices: {
      sessionStore: new PlaintextChatSessionStore(new MemoryContainer().asContainer()),
      model: { complete: unsupported },
      productContextProvider: unsupported,
      dataClient: { getAiVisibleMatch: unsupported },
      chatQuota: { consume: async () => ({ allowed: true, remaining: 20 }), release: async () => {} },
      suggestionRecorder: { record: async () => 'MATCHING_OFF' },
    },
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  try {
    for await (const line of createInterface({ input: process.stdin })) {
      const { path, options } = JSON.parse(line);
      if (!/^\/(?:health|api\/member\/product-connection-chat(?:\/sessions\/[a-f0-9-]{36})?)$/.test(path))
        throw Error();
      if (path !== '/health') options.headers.Authorization = 'Bearer ' + jwt;
      const response = await fetch(origin + path, {
        ...options,
        signal: AbortSignal.timeout(15000),
        redirect: 'error',
      });
      if (unavailable) throw Error('External dependency required');
      const body = response.status === 200 ? await response.json() : null;
      process.stdout.write(
        JSON.stringify({
          status: response.status,
          revision: response.headers.get('x-onehook-revision'),
          body,
        }) + '\n',
      );
    }
  } finally {
    server.close();
    keys.close();
  }
}
serve(process.argv[2]).catch(() => process.exit(1));
