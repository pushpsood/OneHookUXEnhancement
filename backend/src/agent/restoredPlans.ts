import type { ChatSessionMessage } from '../plaintextChatSessionStore';
import { contradictsPlanRules, discoverDenied, planRules } from '../knowledge/plans';
import { nextStep } from './discover';
import { unsafeAssistant } from './guardrails';

// Adapt older assistant replies only when displaying them. Keep the original
// transcript intact. Never recreate an expired write or bypass the safety check.
export function restoredPlans(turn: ChatSessionMessage): ChatSessionMessage {
  if (turn.role !== 'assistant') return turn;
  const denied = turn.content === 'Your current membership doesn’t include this Discover update.'
    || turn.content === discoverDenied;
  const misleading = !denied && contradictsPlanRules(turn.content);
  if (!denied && !misleading && (turn.nextStep || !turn.content.includes(planRules))) return turn;
  if (unsafeAssistant(turn.content, turn.nextStep)) return turn;
  return { ...turn, content: denied ? discoverDenied : misleading ? planRules : turn.content,
    nextStep: nextStep(denied ? 'discoverMembership' : 'plans', {}) };
}
