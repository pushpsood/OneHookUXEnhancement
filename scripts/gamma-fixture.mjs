import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

function registry() {
  return execFileSync('az', ['functionapp', 'config', 'appsettings', 'list',
    '-g', 'onehook-chatbot-rg', '-n', 'mr-onehook-feedback-gamma-ag8rob',
    '--query', "[?name=='GAMMA_FEEDBACK_FIXTURES'].value | [0]", '-o', 'tsv'],
  { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'] });
}

// Local operator runs use a disposable identity. Fail before sending a vote if
// the worker would treat it as member feedback. Never log identity or config.
export function requireQaRegistration(subject, read = registry) {
  let registered = false;
  try {
    const key = createHash('sha256').update(subject).digest('base64url');
    registered = JSON.parse(read())?.[key] === 'qa';
  } catch {
    // Keep Azure CLI diagnostics and configuration values out of test logs.
  }
  if (!registered) throw Error('Cannot verify Gamma QA registration. No test feedback submitted.');
}
