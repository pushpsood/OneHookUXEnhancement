import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { decode, runConversation } from './api-replay.mjs';

// Only the trusted parent sees assertions. The candidate has no access to the host,
// pipeline credentials, member data, network or the expected replies.
export async function replayCandidate(params, dir, launch) {
  const plan = decode(params);
  const revision = params.revision;
  const args = [
    'run',
    '--rm',
    '--init',
    '-i',
    '--network=none',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--user=1000:1000',
    '--memory=1g',
    '--pids-limit=96',
    '--tmpfs=/tmp:rw,noexec,nosuid,size=16m',
    '-v',
    dir + ':/app:ro',
    '-v',
    fileURLToPath(new URL('./candidate-api.cjs', import.meta.url)) + ':/api.cjs:ro',
    '-w',
    '/app',
    'node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8',
    'node',
    '/api.cjs',
    revision,
  ];
  const child = launch ? launch(dir, revision) : spawn('docker', args, { stdio: ['pipe', 'pipe', 'ignore'] });
  const finished = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  child.stdin.on('error', () => child.kill());
  const deadline = setTimeout(() => child.kill('SIGKILL'), 65000);
  try {
    const outcome = await runConversation({ ...params, plan, token: 'isolated' }, async (url, options) => {
      const { pathname: path } = new URL(url);
      child.stdin.write(
        JSON.stringify({
          path,
          options: { method: options.method, headers: options.headers, body: options.body },
        }) + '\n',
      );
      const line = await lines.next();
      if (line.done || line.value.length > 2000000) throw Error('No isolated API response');
      const { status, revision, body } = JSON.parse(line.value);
      return { status, headers: new Headers({ 'x-onehook-revision': revision }), json: async () => body };
    });
    child.stdin.end();
    const [code] = await finished;
    if (code !== 0) throw Error('Isolated API failed');
    return outcome;
  } finally {
    if (!child.stdin.writableEnded) child.stdin.end();
    // On a failed assertion Docker still owns the open input pipe. Drain and
    // reap the CLI even when a server ignores EOF, within the same deadline.
    try { await finished; } finally { clearTimeout(deadline); }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { TICKET: ticket, AFTER: revision, SCRIPT: script, DIGEST: digest } = process.env;
  try {
    const result = await replayCandidate({ ticket, revision, script, digest, mode: 'verify' }, process.cwd());
    console.log('Candidate API verified ' + result.turns + ' turns ' + digest);
  } catch (error) {
    const reason =
      /^(?:Final expectation failed|Setup expectation failed at turn \d|Unexpected gamma HTTP status \d{3}|Invalid gamma turn|Invalid conversation history|Replay binding changed|Gamma revision changed)$/.test(
        error.message,
      )
        ? error.message
        : 'Unavailable or invalid isolated API';
    console.error('Candidate conversation rejected. ' + reason);
    process.exitCode = 1;
  }
}
