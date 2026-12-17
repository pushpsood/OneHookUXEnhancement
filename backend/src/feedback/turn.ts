import type { ChatSessionMessage } from '../plaintextChatSessionStore';
import { urgentSupport } from '../agent/support';
import { memoryCommand } from '../agent/memory';
import type { FeedbackPort } from './inbox';
import type { Exchange } from './receipt';

// Keep a contiguous, bounded context only from already-authorized personal
// exchanges. Never bridge an attachment, urgent, private or incomplete turn.
export function reviewHistory(messages: readonly ChatSessionMessage[]) {
  const prior: Array<{ question: string; reply: string }> = [];
  for (let i = messages.length - 1; i >= 1 && prior.length < 2; i -= 2) {
    const a = messages[i]!, q = messages[i - 1]!;
    if (a.role !== 'assistant' || q.role !== 'user' || !a.exchangeId || q.exchangeId !== a.exchangeId ||
        q.attachments?.length || urgentSupport(q.content) || memoryCommand(q.content) ||
        a.nextStep?.kind === 'memory' || a.nextStep?.kind === 'files') break;
    prior.unshift({ question: q.content, reply: a.content });
  }
  return prior;
}

export function feedbackFields(port: FeedbackPort | undefined, subject: string, turn: Exchange) {
  if (!port) return {};
  const feedbackToken = port.issue(subject, {
    ...turn, privateContext: turn.privateContext || !!urgentSupport(turn.question) || !!memoryCommand(turn.question),
  });
  return feedbackToken ? { feedbackToken } : {};
}
export function restoredFeedback(port: FeedbackPort | undefined, subject: string, connected: boolean,
  messages: ChatSessionMessage[], index: number) {
  const answer = messages[index], prompt = messages[index - 1];
  if (!port || answer?.role !== 'assistant' || !answer.exchangeId || prompt?.role !== 'user' ||
    prompt.exchangeId !== answer.exchangeId) return {};
  return feedbackFields(port, subject, {
    requestId: answer.exchangeId, question: prompt.content, reply: answer.content, connected,
    prior: connected ? [] : reviewHistory(messages.slice(0, index - 1)),
    privateContext: !!prompt.attachments?.length, kind: prompt.attachments?.length ? 'files' : answer.nextStep?.kind,
  });
}
