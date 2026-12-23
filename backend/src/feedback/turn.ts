import type { ChatSessionMessage } from '../plaintextChatSessionStore';
import { urgentSupport } from '../agent/support';
import { memoryCommand } from '../agent/memory';
import type { FeedbackPort } from './inbox';
import type { Exchange } from './receipt';
import { execution } from './execution';

// Only complete authorized personal exchanges, up to the first privacy boundary.
// Never include metadata from earlier receipts, cards, files or action tokens.
export function reviewHistory(messages: readonly ChatSessionMessage[]) {
  const prior: Array<{ question: string; reply: string }> = [];
  for (let i = messages.length - 1; i >= 1; i -= 2) {
    const a = messages[i]!,
      q = messages[i - 1]!;
    if (
      a.role !== 'assistant' ||
      q.role !== 'user' ||
      !a.exchangeId ||
      q.exchangeId !== a.exchangeId ||
      q.attachments?.length ||
      urgentSupport(q.content) ||
      memoryCommand(q.content) ||
      a.restricted ||
      a.nextStep?.kind === 'memory' ||
      a.nextStep?.kind === 'files'
    )
      break;
    prior.push({ question: q.content, reply: a.content });
  }
  return prior.reverse();
}

export function feedbackFields(port: FeedbackPort | undefined, subject: string, turn: Exchange) {
  const trace = execution();
  const feedbackToken = port?.issue(subject, {
    ...turn,
    ...(trace && { execution: trace }),
    privateContext: turn.privateContext || !!urgentSupport(turn.question) || !!memoryCommand(turn.question),
  });
  return feedbackToken ? { feedbackToken } : {};
}
export function restoredFeedback(
  port: FeedbackPort | undefined,
  subject: string,
  connected: boolean,
  messages: ChatSessionMessage[],
  index: number,
  sessionId?: string,
) {
  const answer = messages[index],
    prompt = messages[index - 1];
  if (
    !port ||
    answer?.role !== 'assistant' ||
    !answer.exchangeId ||
    prompt?.role !== 'user' ||
    prompt.exchangeId !== answer.exchangeId
  )
    return {};
  return feedbackFields(port, subject, {
    requestId: answer.exchangeId,
    question: prompt.content,
    reply: answer.content,
    connected,
    ...(sessionId && { sessionId }),
    ...(answer.feedbackProof && { original: answer.feedbackProof }),
    prior: connected || answer.feedbackProof ? [] : reviewHistory(messages.slice(0, index - 1)),
    privateContext: !!prompt.attachments?.length || !!answer.restricted,
    kind: prompt.attachments?.length ? 'files' : answer.nextStep?.kind,
  });
}
