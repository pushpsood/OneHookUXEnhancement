// Run inside the deployed Gamma API from /opt/onehook. Never use a caller-supplied identity.
const { createRequire } = require('node:module');
const lib = createRequire(process.cwd() + '/package.json');
const { ContainerClient } = lib('@azure/storage-blob');
const { DefaultAzureCredential } = lib('@azure/identity');
const { PlaintextChatSessionStore } = lib('./dist/plaintextChatSessionStore');
const { Receipts } = lib('./dist/feedback/receipt');
const { randomUUID, randomBytes } = require('node:crypto');
const assert = require('node:assert/strict');

async function benchmark(mode) {
  assert.equal(process.env.ONEHOOK_STAGE, 'gamma');
  assert.equal(process.env.AZURE_STORAGE_ACCOUNT, 'onehookstorageag8rob');
  assert.equal(process.env.AZURE_SESSION_CONTAINER, 'aisessions');
  const requests = { read: 0, write: 0, list: 0, del: 0, ru: 0 };
  const credential = new DefaultAzureCredential();
  // Count logical SDK operations without exporting URLs or headers. No network retries in estimate.
  const base = new ContainerClient(
    'https://onehookstorageag8rob.blob.core.windows.net/aisessions',
    credential,
  );
  const container = {
    getBlockBlobClient(name) {
      const client = base.getBlockBlobClient(name);
      return new Proxy(client, {
        get(target, prop) {
          const fn = target[prop];
          if (typeof fn !== 'function') return fn;
          return (...args) => {
            requests[prop === 'uploadData' ? 'write' : prop === 'deleteIfExists' ? 'del' : 'read']++;
            return fn.apply(target, args);
          };
        },
      });
    },
    listBlobsFlat(params) {
      requests.list++;
      return base.listBlobsFlat(params);
    },
  };
  const keys = new Receipts(randomBytes(32));
  const policy = { maxSessions: 3, maxMessages: 50, retentionDays: 1 };
  const legacy = new PlaintextChatSessionStore(container);
  const full = process.argv[2] === 'full';
  const hybrid =
    mode === 'blob'
      ? null
      : lib('./dist/state/runtime').gammaStores(container, credential, {}, (n) => (requests.ru += n));
  const store = hybrid?.sessions || legacy;
  const { stableReference } = lib('./dist/plaintextChatSessionStore');
  const { MemberMemory, memoryCommand } = lib('./dist/agent/memory');
  const memory = new MemberMemory(hybrid?.cells || container);
  const { BlobTurnJournal } = lib('./dist/agent/turnJournal');
  const journal = new BlobTurnJournal(hybrid?.cells || container);
  const samples = { get: [], append: [], list: [], turn: [] };
  const users = Array.from({ length: 12 }, () => ({
    subject: 'isolated-state-' + randomUUID(),
    sessionId: randomUUID(),
  }));
  const input = ({ subject, sessionId }, num, messages = []) => {
    const exchangeId = num ? randomUUID() : sessionId;
    const userMessage =
      'Synthetic outing ' + num + '. A vegetarian venue within walking distance, no alcohol.';
    const assistantMessage =
      'Synthetic answer ' + num + '. A vegetarian picnic and a walk at the park. '.repeat(4);
    const prior = messages.flatMap((m, i) =>
      i % 2 ? [{ question: messages[i - 1].content, reply: m.content }] : [],
    );
    const feedbackProof = keys.issue(
      subject,
      {
        requestId: exchangeId,
        sessionId,
        question: userMessage,
        reply: assistantMessage,
        connected: false,
        privateContext: false,
        prior,
      },
      Date.now(),
    );
    return {
      subject,
      exchangeId,
      ...(num && { sessionId }),
      userMessage,
      assistantMessage,
      feedbackProof,
      policy,
    };
  };
  try {
    for (const user of users) await store.appendExchange(input(user, 0));
    if (full)
      await Promise.all(users.map((u) => memory.control(u.subject, memoryCommand('Remember I like music'))));
    for (const k of Object.keys(requests)) requests[k] = 0;
    const start = performance.now();
    const results = await Promise.allSettled(
      users.map(async (u) => {
        for (let i = 1; i <= 25; i++) {
          const t = performance.now();
          const previous = await store.get(u.subject, u.sessionId);
          const read = performance.now();
          assert.equal(previous.messages.length, 2 * i);
          const next = { ...input(u, i, previous.messages), base: previous };
          const claim = full
            ? await journal.begin(u.subject, next.exchangeId, {
                message: next.userMessage,
                sessionId: u.sessionId,
              })
            : undefined;
          if (full) assert.ok((await memory.read(u.subject))?.interests.length);
          const save = performance.now();
          const result = await store.appendExchange(next);
          if (claim) await claim.finish({ contextUsed: false, remainingMessages: 1, plan: 'FREE' });
          const end = performance.now();
          assert.equal(result.messages.length, Math.min(50, 2 * i + 2));
          assert.equal(result.messages.at(-1).exchangeId, next.exchangeId);
          samples.get.push(read - t);
          samples.append.push(end - save);
          samples.turn.push(end - t);
          if (i % 5 === 0) {
            const t2 = performance.now();
            const sessions = await store.list(u.subject);
            samples.list.push(performance.now() - t2);
            assert.equal(sessions.length, 1);
            assert.equal(sessions[0].messageCount, result.messages.length);
          }
        }
      }),
    );
    const ms = performance.now() - start;
    const failure = results.find((r) => r.status === 'rejected');
    if (failure) throw failure.reason;
    const stats = Object.fromEntries(
      Object.entries(samples).map(([name, values]) => {
        values.sort((a, b) => a - b);
        return [
          name,
          [0.5, 0.95, 0.99].map((q) => Math.round(values[Math.ceil(q * values.length) - 1] * 10) / 10),
        ];
      }),
    );
    assert.equal(samples.turn.length, 300);
    console.log(JSON.stringify({ mode, full, ms: Math.round(ms), requests, stats }));
    const sizes = await Promise.all(
      users.map(async (u) => {
        const pk = stableReference(u.subject);
        if (hybrid)
          return (await hybrid.db.partition(pk)).reduce(
            (n, row) => n + Buffer.byteLength(JSON.stringify(row)),
            0,
          );
        let bytes = 0;
        for (const prefix of [
          'sessions/' + pk + '/',
          'turns/' + pk + '/',
          'memory/' + pk + '/',
          'session-quotas/' + pk + '.json',
        ]) {
          for await (const item of base.listBlobsFlat({ prefix })) bytes += item.properties.contentLength;
        }
        return bytes;
      }),
    );
    console.log('Mean stored bytes', Math.round(sizes.reduce((a, b) => a + b, 0) / sizes.length));
  } finally {
    await Promise.all(users.map((u) => store.eraseUser(u.subject)));
    console.log('Cleaned synthetic partitions', users.length);
  }
}
benchmark(process.argv[1]).catch((e) => {
  console.error(
    'Benchmark failed',
    e.name,
    e.code,
    e.statusCode,
    e.stack
      ?.split('\n')
      .filter((l) => l.includes(' at '))
      .slice(0, 2)
      .join(' ')
      .slice(0, 132),
  );
  process.exitCode = 1;
});
