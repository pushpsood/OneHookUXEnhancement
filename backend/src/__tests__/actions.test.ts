import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ActionStore } from '../agent/actions';
import { parseContextualChatInput } from '../contextTypes';
import { MemoryContainer } from './helpers/memoryContainer';

const proposal = { prompt: 'Hiking', reasoning: 'You like hiking.' };
const command = (message: string, sessionId?: string) => parseContextualChatInput({ message, sessionOptions: { sessionId } }, 4000);

test('consent is limited to one person, session, proposal, generation, and five minutes', async () => {
  let clock = 0;
  const store = new ActionStore(new MemoryContainer().asContainer(), () => clock);
  const id = randomUUID();
  const first = await store.propose('a', id, proposal, 7);
  const second = await store.propose('a', id, proposal, 7);
  const ok = command('Confirm ' + second, id);
  await assert.rejects(store.consume('a', command('Confirm ' + first, id)), /EXPIRED/);
  await assert.rejects(store.consume('b', ok), /EXPIRED/);
  await assert.rejects(store.consume('a', command(ok.message, randomUUID())), /EXPIRED/);
  const settled = await Promise.allSettled(Array.from({ length: 10 }, () => store.consume('a', ok)));
  const winners = settled.filter(outcome => outcome.status === 'fulfilled');
  assert.equal(winners.length, 1);
  assert.equal(winners[0]!.value?.generation, 7);
  const cancel = await store.propose('a', undefined, proposal, 7);
  assert.equal(await store.consume('a', command('Cancel ' + cancel)), undefined);
  await assert.rejects(store.consume('a', command('Confirm ' + cancel)), /EXPIRED/);
  const last = await store.propose('a', undefined, proposal, 7);
  clock += 300_000;
  await assert.rejects(store.consume('a', command('Confirm ' + last)), /EXPIRED/);
});

test('a local search is one use, limited to the original question, match, member, session and excerpt budget', async () => {
  const container = new MemoryContainer();
  let clock = 0;
  const store = new ActionStore(container.asContainer(), () => clock);
  const contextRequestId = randomUUID();
  const input = { ...command('When is our trip?', randomUUID()), matchId: 'private-match', contextRequestId };
  await store.pause('a', contextRequestId, input, 2);
  const stored = [...container.blobs.values()][0]!.toString();
  assert.doesNotMatch(stored, /trip|private-match/);
  await assert.rejects(store.resume('b', input, 1), /EXPIRED/);
  for (const changed of [{ message: 'Different message' }, { sessionId: randomUUID() }, { matchId: 'other' }, { includeProfile: false }]) {
    await assert.rejects(store.resume('a', { ...input, ...changed }, 1), /EXPIRED/);
  }
  await assert.rejects(store.resume('a', input, 3), /EXPIRED/);
  await store.resume('a', input, 2);
  await assert.rejects(store.resume('a', input, 2), /EXPIRED/);
  await store.pause('a', contextRequestId, input, 2);
  clock = 301000;
  await assert.rejects(store.resume('a', input, 1), /EXPIRED/);
});

test('parallel personal chats hold independent confirmation codes', async () => {
  const store = new ActionStore(new MemoryContainer().asContainer());
  const a = randomUUID(), b = randomUUID();
  const first = await store.propose('a', a, proposal, 2);
  const second = await store.propose('a', b, proposal, 3);
  await store.discard('a', b, first);
  assert.equal((await store.consume('a', command('Confirm ' + first, a)))?.generation, 2);
  assert.equal((await store.consume('a', command('Confirm ' + second, b)))?.generation, 3);
});
