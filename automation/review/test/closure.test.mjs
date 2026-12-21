import { test } from 'node:test';
import assert from 'node:assert/strict';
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
      evidence: { rev: 'v' },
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
