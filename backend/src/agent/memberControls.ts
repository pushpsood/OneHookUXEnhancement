import { observed } from '../feedback/execution';
import { span } from '../telemetry';
import { VoteLocked } from '../feedback/inbox';
import { restoredFeedback } from '../feedback/turn';
import { myPlan, planRules } from '../knowledge/plans';
import type { ContextualChatInput } from '../contextTypes';
import type { MrOneHookPlan } from '../generated/mrOneHookModels';
import type { ChatSession } from '../plaintextChatSessionStore';
import { reviewQuestion } from './discoveryReview';
import { matchPreferenceEdit } from './recommendations';
import { memoryCommand } from './memory';
import type { TurnServices } from './runTurn';
import { Refusal } from './turnContext';

// Handle private account and consent controls without using model context,
// appending a session turn, evicting chat history or charging the daily quota.
export async function memberControl(
  input: ContextualChatInput, subject: string, plan: MrOneHookPlan, session: ChatSession | undefined,
  services: Pick<TurnServices, 'feedback' | 'memory' | 'actions' | 'suggestionRecorder' | 'reviewDiscovery' | 'recommendations'>, memberToken?: string,
): Promise<string | undefined> {
  if (input.contextRequestId || input.attachmentIds.length) return;
  const message = input.message;
  const rating = /^rate last reply (helpful|unhelpful)[.!]?$/i.exec(message);
  if (rating) {
    const last = session?.messages.at(-1);
    if (!last?.exchangeId || last.role !== 'assistant') return 'Open a saved chat to rate its latest reply.';
    if (services.feedback && session) {
      const token = restoredFeedback(services.feedback, subject, !!session.matchId, session.messages, session.messages.length - 1, session.sessionId);
      if (!token.feedbackToken) throw new Refusal(503, 'FEEDBACK_UNAVAILABLE');
      try {
        await services.feedback.record(subject, { ...token, helpful: rating[1]!.toLowerCase() === 'helpful' });
      } catch (err) {
        if (err instanceof VoteLocked) return 'You already rated that reply. Your original choice is saved.';
        throw err;
      }
      return 'Thank you for the feedback.';
    }
    if (!services.actions) throw new Refusal(503, 'ACTIONS_NOT_CONFIGURED');
    const accepted = await services.actions.rate(subject, last.exchangeId, rating[1]!.toLowerCase() === 'helpful');
    return accepted ? 'Thank you for the feedback.' : 'You already rated that reply recently.';
  }
  const command = memoryCommand(message);
  if (command && !(services.recommendations && !input.matchId && command.kind === 'help'
    && matchPreferenceEdit(message))) {
    if (input.matchId) return 'Use personal chat to manage your memory. I didn’t read or change your preferences.';
    if (!services.memory) throw new Refusal(503, 'MEMORY_NOT_CONFIGURED');
    return services.memory.control(subject, command);
  }
  if (input.matchId) return;
  if (memberToken && services.reviewDiscovery && reviewQuestion.test(message)) {
    const details = await span('matching.check', () => services.reviewDiscovery!({ userId: subject, idToken: memberToken })).catch(() => undefined);
    observed('matching.check',details ? 'available' : 'unavailable');
    if (details) return details;
    // A partial profile or unavailable member view must not invent capacity,
    // filters or saved preferences. The signed State read can verify mode alone.
    const mode = await services.suggestionRecorder?.mode?.(subject).catch(() => undefined);
    observed('matching.mode',mode?.status ?? 'unavailable');
    if (mode?.status === 'OFF') return 'Matching is off. Existing hooks and chats stay available. You can review matching in Settings.';
    if (mode?.status === 'ERASING') return 'Your matching profile is being removed. Wait for that to finish before setting up Discover again.';
    if (mode?.status === 'ON') return 'Matching is on. I couldn’t verify your slots or filters. Review them in Discover. Nothing was changed.';
    return 'I couldn’t verify your Discover settings right now. Check your current status in Discover. Nothing was changed.';
  }
  if (/^(?:what can you do|help|show me what you can do)[?.!]?$/i.test(message)) {
    return 'Try “Plan a date in Mumbai”, “Give me an icebreaker”, “Weekly check-in” or “Help me reflect”. Ask about OneHook or say “Is my matching on?” to check your account. Say “Memory help” to personalize suggestions. In a saved chat, say “Rate last reply helpful” or “Rate last reply unhelpful”.';
  }
  if (myPlan.test(message)) {
    return 'Your current Mr OneHook plan is ' + (plan === 'PRO' ? 'Pro. ' : 'Free. ') + planRules;
  }
  if (/^(?:is (?:my )?matching (?:enabled|on|off)|why am i not getting (?:any )?matches|what is my matching status)[?.!]?$/i.test(message)) {
    const mode = await services.suggestionRecorder?.mode?.(subject).catch(() => undefined);
    observed('matching.mode',mode?.status ?? 'unavailable');
    if (!mode) return 'I can’t verify your matching status right now. Try again later.';
    if (mode.status === 'ON') return 'Matching is on. I can’t see the exact reason for a delay. Check whether all your hook slots are occupied, then review your preferences.';
    if (mode.status === 'ERASING') return 'Your matching profile is being removed. Discover updates are paused.';
    return 'Matching is off. You can keep chatting or turn matching on to use Discover.';
  }
}
