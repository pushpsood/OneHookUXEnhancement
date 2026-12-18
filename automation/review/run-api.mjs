import { decode, runConversation } from './api-replay.mjs';
import { signIn } from './synthetic-login.mjs';

const {
  TICKET: ticket,
  EXPECT_REVISION: revision,
  PHASE: mode,
  SCRIPT: script,
  DIGEST: digest,
} = process.env;
try {
  const plan = decode({ ticket, revision, mode, script, digest });
  const token = await signIn();
  const result = await runConversation({ plan, revision, mode, token });
  console.log(
    'API replay',
    mode,
    'turns',
    result.turns,
    'unmet final checks',
    result.failedAssertions.length,
  );
  console.log('Verified gamma replay ' + digest);
} catch (error) {
  // Never echo response bodies, chat, tokens or raw exceptions to the build log.
  const message = String(error?.message);
  console.error(
    /^(?:Invalid (?:gamma turn|conversation history|synthetic replay plan|input)|Unexpected gamma HTTP status \d{3}|Gamma revision changed|Setup expectation failed at turn \d|Final expectation failed|Defect not reproduced|Synthetic sign-in failed|Unhealthy gamma|Replay binding changed)$/.test(
      message,
    )
      ? message
      : 'Unable to complete authenticated gamma API replay',
  );
  process.exitCode = 1;
}
