import test from 'node:test';
import assert from 'node:assert/strict';
import { OneHookAgent } from '../agent/orchestrator';
import { parseContextualChatInput } from '../contextTypes';
import type { ChatSessionMessage } from '../plaintextChatSessionStore';
import { CityForecast } from '../knowledge/forecast';

test('date clarification preserves the actual interest and prioritizes a change within the chat', async () => {
  const never = async () => assert.fail('No network or model needed');
  const agent = new OneHookAgent({ complete: never }, never, undefined, 12000, new CityForecast(never));
  const run = async (message: string, interest: string, history: ChatSessionMessage[] = []) => {
    const input = parseContextualChatInput({ message }, 4000);
    const result = await agent.run({ input, match: undefined, history, excerpts: [], attachments: [], contextLimit: 4,
      preferences: { interests: [interest], expires: Date.now() + 60000 } });
    const { answer, step, contextUsed } = result;
    assert.equal(step?.kind, 'datePlan');
    assert.equal(step?.code, undefined);
    assert.equal(contextUsed.chatSession, history.length > 0);
    const row = { createdAt: new Date().toISOString(), exchangeId: String(history.length) };
    history.push({ ...row, role: 'user', content: message },
      { ...row, role: 'assistant', content: answer.reply, ...(step && {nextStep: step}) });
    return answer.reply;
  };
  for (const interest of ['gardening', 'hiking', 'reading', 'volunteering']) {
    const history: ChatSessionMessage[] = [];
    const start = await run('Plan a date', interest, history);
    assert.ok(start.includes(interest), 'The member should see the saved interest, not a broader category');
    assert.match(start, /city or town/);
    const update = await run("Make it a pottery date. Don't save anything.", interest, history);
    assert.match(update, /pottery.*city or town/i);
    assert.ok(!update.includes(interest));
    const plan = await run('Pune', interest, history);
    assert.match(plan, /Pune.*pottery/is);
    assert.ok(!plan.includes(interest));
  }
  assert.doesNotMatch(await run('Plan a date in Pune without hiking', 'hiking'), /saved hiking/i);
  assert.doesNotMatch(await run('Plan a date', 'private@example.invalid'), /private|@/);
});
