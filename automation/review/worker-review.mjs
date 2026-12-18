// Questions about the deployed automation package are separate from member
// feedback. This module never receives a ticket adapter or a merge capability.
const id = (n) => Number.isSafeInteger(n) && n > 0;
const authorized = (b, user) => user?.type === 'User' && b.reviewers.includes(user.id);
const workerBranch = /^codex\/feedback-[a-z0-9-]+$/;
const modulePath = /^automation\/review\/(?:test\/)?[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const question = (text) =>
  typeof text === 'string' &&
  text.length <= 1200 &&
  (/^\/explain$/i.test(text.trim()) ||
    (!/^\s*[/>\x60]/.test(text) &&
      /\b(?:tests?|tested|testing|validation|validated|verification|coverage|checks?)\b/i.test(text) &&
      /[?]|\b(?:what|why|where|how|explain|show)\b/i.test(text)));

export function workerQuestion(kind, p, b) {
  const line = kind === 'pull_request_review_comment';
  if (!line && kind !== 'issue_comment') return;
  if (
    p.action !== 'created' ||
    !authorized(b, p.comment?.user) ||
    !id(p.comment.id) ||
    !question(p.comment.body)
  )
    return;
  if (line && !workerBranch.test(p.pull_request?.head?.ref)) return;
  const author = line ? p.pull_request?.user : p.issue?.user;
  if (author?.type !== 'Bot' || author.id !== b.bot || (!line && !p.issue?.pull_request)) return;
  const pr = line ? p.pull_request.number : p.issue.number;
  if (id(pr)) return { pr, origin: line ? 'line' : 'issue', id: p.comment.id };
}

// Tie the summary and every named test to the same successful Azure task.
// Keep Azure log contents out of the public response.
export function testEvidence(rows) {
  if (!Array.isArray(rows)) return;
  const names = new Map(),
    counts = new Map();
  for (const row of rows) {
    const line = row.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, '').trimEnd();
    const summary = /^# (pass|fail|tests|skipped|todo|cancelled) (\d+)$/.exec(line);
    if (summary) {
      if (counts.has(summary[1])) return;
      counts.set(summary[1], Number(summary[2]));
    }
    if (/^not ok /.test(line)) return;
    const ok = /^ok (\d+) - (.+)$/.exec(line);
    if (ok) {
      if (Number(ok[1]) !== names.size + 1) return;
      names.set(Number(ok[1]), ok[2]);
    }
  }
  const total = counts.get('tests');
  if (
    !id(total) ||
    total !== names.size ||
    counts.get('pass') !== total ||
    ['fail', 'skipped', 'todo', 'cancelled'].some((k) => counts.get(k) !== 0)
  )
    return;
  return { total, passed: new Set(names.values()) };
}

function citations(source, event, url, evidence) {
  const rows = source.split('\n');
  const tests = [];
  // Only publish public test titles that also appear verbatim in TAP.
  for (const [i, row] of rows.entries()) {
    const title = /^test\(['"]([a-zA-Z0-9 ,.-]{5,175})['"],/.exec(row)?.[1];
    if (title && evidence.passed.has(title)) tests.push({ line: i + 1, title });
  }
  if (!tests.length) return [];
  const field = /^\s*([a-zA-Z]\w*)\s*:/.exec(rows[event.line - 1] ?? '')?.[1];
  const answer = [];
  if (field) {
    for (const [i, row] of rows.entries()) {
      const check = /^\s*assert\.equal\(([a-zA-Z][\w.]*), ('[a-zA-Z_]{1,30}'|true|false)\);$/.exec(row);
      if (!check || !check[1].endsWith('.' + field) || !tests.some((t) => t.line < i + 1)) continue;
      answer.push(
        'The [assertion on line ' +
          (i + 1) +
          '](' +
          url +
          '#L' +
          (i + 1) +
          ') checks that **' +
          check[1] +
          '** is **' +
          check[2] +
          '**.',
      );
      break;
    }
  }
  answer.push(
    'These tests in the commented file passed.\n\n' +
      tests
        .slice(0, 6)
        .map((t) => '- [' + t.title + '](' + url + '#L' + t.line + ')')
        .join('\n'),
  );
  return answer;
}

export async function answerQuestion(worker, event, io) {
  const { binding: b, sha, branch, build } = worker;
  const { pr, origin } = event;
  if (
    !id(pr) ||
    !id(event.id) ||
    !id(build) ||
    !['issue', 'line'].includes(origin) ||
    !workerBranch.test(branch) ||
    !/^[a-f0-9]{40}$/.test(sha)
  )
    return;
  const bound = (p) =>
    p.number === pr &&
    p.state === 'open' &&
    !p.merged &&
    p.user?.type === 'Bot' &&
    p.user.id === b.bot &&
    p.base?.repo?.id === b.repo &&
    p.base.ref === 'main' &&
    p.head?.repo?.id === b.repo &&
    p.head.ref === branch &&
    p.head.sha === sha;
  if (!bound(await io.pull())) return;
  const marker = '<!-- onehook-worker-tests:' + pr + '-' + origin + '-' + event.id + ' -->';
  const get = async () => {
    const messages = await io.comments();
    if (messages.some((c) => c.user?.type === 'Bot' && c.user.id === b.bot && c.body?.endsWith(marker)))
      return;
    const c = messages.find((x) => x.id === event.id);
    if (authorized(b, c?.user) && question(c.body)) return c;
  };
  const comment = await get();
  if (!comment) return;
  const evidence = await io.evidence();
  if (!evidence) return;
  const parts = [
    'The review worker suite ran with `npm test` on Node.js 22. [Azure build #' +
      build +
      '](https://dev.azure.com/onehookclub/OneHook/_build/results?buildId=' +
      build +
      ') passed **' +
      evidence.total +
      ' of ' +
      evidence.total +
      ' tests** on commit ' +
      sha.slice(0, 8) +
      '.',
  ];
  let route = 'issues/' + pr + '/comments';
  if (origin === 'line') {
    const root = comment.in_reply_to_id ?? comment.id;
    const { path, commit_id: ref } = comment;
    if (!id(root) || !modulePath.test(path) || !/^[a-f0-9]{40}$/.test(ref)) return;
    const source = await io.read(path, sha);
    if (!source || (ref !== sha && (await io.read(path, ref)) !== source)) return;
    if (path.endsWith('.test.mjs')) {
      const url = 'https://github.com/pushpsood/OneHookUXEnhancement/blob/' + sha + '/' + path;
      parts.push(...citations(source, comment, url, evidence));
    }
    route = 'pulls/' + pr + '/comments/' + root + '/replies';
  }
  parts.push(
    'These results cover the automated worker tests. Live gamma conversation replay runs separately.',
    marker,
  );
  const latest = await get();
  if (latest?.body !== comment.body || latest.user.id !== comment.user.id || !bound(await io.pull())) return;
  await io.post(route, parts.join('\n\n'));
  return true;
}
