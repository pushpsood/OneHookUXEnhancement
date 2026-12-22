import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { settle } from '../closure.mjs';
function setup() {
  const c = { key: 'b'.repeat(64) },
    b = { pr: 1, repo: 2, bot: 3, branch: 'codex/mr-feedback-' + c.key.slice(0, 20) };
  const s = { binding: b, head: 'a'.repeat(40), report: c, paused: true, finished: true };
  const pr = {
    number: 1,
    base: { ref: 'main', repo: { id: 2 } },
    user: { id: 3, type: 'Bot' },
    head: { repo: { id: 2 }, ref: b.branch, sha: s.head },
    state: 'open',
  };
  const log = [];
  const row = {
    c,
    etag: 'test',
    data: {
      evidence: {
        format: 'inline',
        ciphertext: 'original',
        rev: createHash('sha256').update('original').digest('base64url'),
      },
      ticket: { status: 'open', engineering: { status: 'closing' } },
      closure: {
        reason: 'duplicate',
        actor: 'x'.repeat(43),
        at: new Date().toISOString(),
        id: crypto.randomUUID(),
      },
    },
    blob: {
      uploadData: async (bytes, opts) => {
        assert.equal(opts.conditions.ifMatch, 'test');
        assert.equal(JSON.parse(bytes).cleanupReady, true);
        log.push('commit');
      },
    },
  };
  const io = {
    github: async (path, method, body) => {
      assert.equal(path, 'pulls/1');
      if (method) {
        assert.deepEqual(body, { state: 'closed' });
        log.push('close');
        Object.assign(pr, body);
      }
      return pr;
    },
    board: async (next) => {
      assert.ok(next.adminClosure);
      next.board = 2;
      log.push('sync');
    },
    save: async () => {
      log.push('save');
    },
  };
  return { s, row, io, pr, log };
}
test('retry after lost board ack closes only the owned PR once, then commits the rating', async () => {
  const { s, row, io, log } = setup();
  await assert.rejects(
    settle(s, row, {
      ...io,
      board: async () => {
        throw Error();
      },
    }),
  );
  assert.equal(s.done, undefined);
  await settle(s, row, io);
  assert.deepEqual(log, ['close', 'sync', 'save', 'commit']);
  assert.equal(s.paused, false);
});
test('mismatched PR identity, unresolved storage fault and forged reasons cannot close a ticket', async () => {
  for (const mutate of [
    (x) => x.pr.user.id++,
    (x) => (x.pr.head.sha = 'bad'),
    (x) => (x.row.data.evidence.fault = true),
    (x) => (x.row.data.closure.reason = 'bypass'),
  ]) {
    const x = setup();
    mutate(x);
    await assert.rejects(settle(x.s, x.row, x.io));
    assert.deepEqual(x.log, []);
  }
});
test('closing a duplicate preserves its parent PR and can retry after a failed rating write', async () => {
  const { s, row, io, log } = setup();
  s.related = 5;
  await assert.rejects(
    settle(
      s,
      {
        ...row,
        blob: {
          uploadData: async () => {
            throw Error();
          },
        },
      },
      io,
    ),
  );
  await settle(s, row, io);
  assert.deepEqual(log, ['sync', 'save', 'sync', 'save', 'commit']);
});

import { reserveCapacity, Budget } from '../investigation.mjs';
test('shared caps survive retries, UTC day rollover and model changes', async () => {
  let value,
    rev = 0,
    conflict = true;
  const client = {
    download: async () => {
      if (!value) throw Object.assign(Error(), { statusCode: 404 });
      return { etag: String(rev), readableStreamBody: [value] };
    },
    uploadData: async (bytes, options) => {
      if (conflict) {
        conflict = false;
        throw Object.assign(Error(), { statusCode: 412 });
      }
      if (rev) assert.equal(options.conditions.ifMatch, String(rev));
      value = bytes;
      rev++;
    },
  };
  const request = (day, model = 'gpt-6.3-astra') =>
    reserveCapacity(client, { model, max_completion_tokens: 1000 }, new Date(day));
  await request('2026-12-20');
  const data = JSON.parse(value);
  data.day.calls = 360;
  value = Buffer.from(JSON.stringify(data));
  await assert.rejects(request('2026-12-20', 'gpt-6-luna'), Budget);
  await request('2026-12-21');
  assert.equal(JSON.parse(value).month.astra, 2);
  assert.equal(JSON.parse(value).day.calls, 1);
});

import { boards } from '../board.mjs';
test('a closure before initial intake creates in the default state, transitions by revision and reads Done back', async () => {
  const { s, row, io } = setup();
  delete s.binding.pr;
  Object.assign(row.c, {
    scenario: 'general',
    finding: 'confusing',
    scope: 'Mr. OneHook',
    repro: 'Test',
    expected: 'Explain',
  });
  let item,
    reads = 0;
  const board = boards(async (path, method, ops) => {
    if (path === 'wit/wiql') return { workItems: [] };
    if (path === 'wit/workitems/$Issue') {
      assert.ok(!ops.some((op) => op.path === '/fields/System.State'));
      item = { id: 100, rev: 1, fields: Object.fromEntries(ops.map((op) => [op.path.slice(8), op.value])) };
      return item;
    }
    assert.equal(path, 'wit/workitems/100');
    if (method === 'PATCH') {
      assert.equal(ops[0].value, 1);
      item.fields['System.State'] = ops.find((op) => op.path === '/fields/System.State').value;
    } else reads++;
    return item;
  });
  await settle(s, row, { ...io, board: (next) => board(row.c, next, async () => {}) });
  assert.equal(reads, 2);
  assert.equal(item.fields['System.State'], 'Done');
});

test('a missing or corrupt envelope prevents side effects even with a valid pending closure', async () => {
  for (const damage of [
    (d) => delete d.evidence,
    (d) => (d.evidence.ciphertext = 'changed'),
    (d) => (d.incident = { code: 'corrupt' }),
  ]) {
    const { s, row, io, log } = setup();
    damage(row.data);
    await assert.rejects(settle(s, row, io), /FEEDBACK_EVIDENCE_UNAVAILABLE/);
    assert.deepEqual(log, []);
    assert.equal(s.done, undefined);
  }
});

import { reportLoss, requireEvidence } from '../integrity.mjs';
test('latch before email, retry only notification, keep the original opaque operation on delivery retries', async () => {
  const writes = [],
    notifications = [];
  const ref = 'private reference',
    row = {
      data: { ticket: { status: 'open' } },
      etag: 'v1',
      blob: {
        uploadData: async (body, opts) => {
          assert.equal(opts.conditions.ifMatch, row.etag);
          row.etag = 'v' + (writes.length + 2);
          row.data = JSON.parse(body);
          writes.push(opts.metadata.integrity);
          return { etag: row.etag };
        },
      },
    };
  await assert.rejects(
    reportLoss(ref, row, 'missing', async (id) => {
      assert.equal(row.data.incident.code, 'missing');
      notifications.push(id);
      throw Error('mail timeout');
    }),
    /mail timeout/,
  );
  await assert.rejects(requireEvidence(row), /FEEDBACK_EVIDENCE_UNAVAILABLE/);
  await reportLoss(ref, row, 'missing', async (id) => {
    notifications.push(id);
    return true;
  });
  await reportLoss(ref, row, 'missing', async () => assert.fail('duplicate notification'));
  assert.deepEqual(writes, ['notify', 'blocked']);
  assert.match(notifications[0], /^[a-f0-9-]{36}$/);
  assert.equal(notifications[0], notifications[1]);
  assert.equal(row.data.evidence, undefined);
  assert.equal(row.data.ticket.status, 'open');
});
test('a transient storage failure blocks side effects without declaring a loss', async () => {
  const { s, row, io, log } = setup();
  delete row.data.evidence.format;
  row.loadEvidence = async () => {
    throw Object.assign(Error('timeout'), { statusCode: 503 });
  };
  row.reportIncident = () => assert.fail('must retry');
  await assert.rejects(settle(s, row, io), /timeout/);
  assert.deepEqual(log, []);
});

import { incidentMail } from '../integrity.mjs';
test('a burst claims just one immediate send, polls only an accepted send and backs off on throttling', async () => {
  let saved,
    etag = 0,
    now = 1,
    posts = 0,
    gets = 0;
  const blob = {
    download: async () => {
      if (!saved) throw Object.assign(Error(), { statusCode: 404 });
      return { etag: String(etag), readableStreamBody: [saved] };
    },
    uploadData: async (bytes, { conditions }) => {
      if (saved ? conditions.ifMatch !== String(etag) : !conditions.ifNoneMatch)
        throw Object.assign(Error(), { statusCode: 412 });
      saved = bytes;
      return { etag: String(++etag) };
    },
  };
  const attempt = () =>
    incidentMail(
      blob,
      async () => {
        posts++;
        return 'Running';
      },
      async () => {
        gets++;
        if (gets === 1) throw Object.assign(Error('throttle'), { statusCode: 429 });
        return 'Succeeded';
      },
      now,
    );
  await Promise.all(Array.from({ length: 53 }, attempt));
  assert.deepEqual([posts, gets], [1, 0]);
  now += 61000;
  assert.equal(await attempt(), false);
  await attempt();
  assert.deepEqual([posts, gets], [1, 1]);
  now += 61000;
  assert.equal(await attempt(), true);
  assert.equal(await attempt(), true);
  assert.deepEqual([posts, gets], [1, 2]);
});

test('an accepted alert survives prolonged throttling and a missing status without resending', async () => {
  let slotBody,
    sequence = 0,
    sends = 0,
    polls = 0,
    next = 0;
  const store = {
    download: async () => {
      if (!slotBody) throw Object.assign(Error(), { statusCode: 404 });
      return { readableStreamBody: [slotBody], etag: String(sequence) };
    },
    uploadData: async (body) => {
      slotBody = body;
      return { etag: String(++sequence) };
    },
  };
  const run = (now) =>
    incidentMail(
      store,
      async () => {
        sends++;
        return 'Running';
      },
      async () => {
        polls++;
        if (polls === 1) throw Object.assign(Error(), { statusCode: 429, retryAfterMs: 180000 });
        if (polls === 2) throw Object.assign(Error(), { statusCode: 404 });
        return 'Succeeded';
      },
      now,
      (at) => (next = at),
    );
  assert.equal(await run(0), false);
  await run(60000);
  assert.equal(next, 240000);
  await run(180000);
  assert.equal(polls, 1);
  await run(240000);
  assert.equal(next, 360000);
  assert.equal(await run(360000), true);
  assert.equal(sends, 1);
  assert.equal(polls, 3);
});

import { legacyPraise } from '../integrity.mjs';
test('legacy praise is excluded without treating a linked case, pending command or unreported loss as praise', () => {
  const row = { helpful: true, ticket: { status: 'open', helpful: true, finding: 'useful' } };
  assert.ok(legacyPraise(row));
  assert.ok(
    legacyPraise({
      ...row,
      ticket: { ...row.ticket, engineering: { action: 'praise' } },
      incident: { notified: true, channel: 'monitor' },
    }),
  );
  for (const extra of [
    { evidence: {} },
    { incident: { code: 'missing' } },
    { closure: {} },
    { guidance: {} },
    { pending: {} },
    { helpful: false },
  ])
    assert.ok(!legacyPraise({ ...row, ...extra }));
  for (const engineering of [
    { action: 'praise', board: 1 },
    { action: 'fix' },
    { action: 'praise', caseKey: 'a' },
  ])
    assert.ok(!legacyPraise({ ...row, ticket: { ...row.ticket, engineering } }));
});
