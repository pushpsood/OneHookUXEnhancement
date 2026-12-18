import { writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { signIn } from './synthetic-login.mjs';
const { AGENT_TEMPDIRECTORY } = process.env;
const token = await signIn();
await writeFile(
  AGENT_TEMPDIRECTORY + '/qa.json',
  JSON.stringify({ token, feedbackOnly: true, match: randomUUID() }),
  { mode: 0o600, flag: 'wx' },
);
