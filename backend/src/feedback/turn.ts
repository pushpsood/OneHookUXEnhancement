import type { ChatSessionMessage } from '../plaintextChatSessionStore';
import { urgentSupport } from '../agent/support';
import { memoryCommand } from '../agent/memory';
import type { FeedbackPort } from './inbox';
import type { Exchange } from './receipt';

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
    privateContext: !!prompt.attachments?.length, kind: prompt.attachments?.length ? 'files' : answer.nextStep?.kind,
  });
}
