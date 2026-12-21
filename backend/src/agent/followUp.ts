import type { ChatNextStep } from '../generated/mrOneHookModels';
import type { ChatSessionMessage } from '../plaintextChatSessionStore';
import { planAnswer } from '../knowledge/plans';
import { productAnswer } from '../knowledge/product';
import { tools } from './capabilities';
import { nextStep } from './discover';

interface Path {
  replies: string[];
  guide: string;
}

// These prompts describe read-only tasks. No model text controls the actions returned to a client.
const paths: Record<string, Path> = {
  checkIn: { replies: ['Help me start', 'Ask one question at a time'], guide: 'Continue their check-in from the last answer. Ask one specific question or turn their wish into one optional experiment.' },
  repair: { replies: ['Help me find the words', 'I need space'], guide: 'Use the stated incident to draft an accountable apology, without pressure or assumptions. Respect distance.' },
  reflection: { replies: ['Help me name the feeling', 'Set a boundary'], guide: 'Separate observations, feelings and assumptions. Follow the direction they chose.' },
  loneliness: { replies: ['Just listen', 'One small step'], guide: 'Stay with their experience. Listen without giving advice if asked.' },
  grounding: { replies: ['Just listen', 'Try another exercise'], guide: 'Respond to what feels hard. Keep grounding optional and avoid diagnoses.' },
  rejection: { replies: ['Just listen', 'Help me move on'], guide: 'Acknowledge the loss without assigning blame, guessing motives or encouraging pursuit.' },
  boundaries: { replies: ['Help me give them space'], guide: 'Keep their request for space. Offer private reflection without outreach.' },
  commonGround: { replies: ['Give me an icebreaker', 'Plan a date'], guide: 'Use only currently permitted shared information. Never guess common interests.' },
  opener: { replies: ['Make it playful', 'More direct', 'Shorter'], guide: 'Revise the last draft in their requested tone. Output a single natural, editable line. Never send it.' },
  datePlan: { replies: ['Something cheaper', 'Indoors', 'Draft an invite'], guide: 'Apply the requested change and keep the city, time, budget and accessibility constraints. If a local plan still needs a location, ask for the city or town. Use only verified facts. Draft an invitation if requested.' },
  celebration: { replies: ['At home', 'On a budget'], guide: 'Tailor this celebration to the memories and constraints provided.' },
  product: { replies: ['What is a hook?', 'Is matching optional?'], guide: 'Answer the follow-up about the previous OneHook feature using only verified guidance.' },
};

export function latest(messages: ChatSessionMessage[]) {
  const last = messages.at(-1);
  const step = last?.role === 'assistant' ? last.nextStep : undefined;
  return step && Date.parse(step.expiresAt) > Date.now() ? step : undefined;
}

export function continuation(message: string, last?: ChatNextStep, planning = false, pair = false, guidedCheckIn = false) {
  if (planAnswer(message)) return { step: nextStep('plans', {}), guide: undefined };
  const key = Object.entries(tools).find(([name, tool]) =>
    (name !== 'commonGround' || pair) && tool.direct.test(message))?.[0];
  const dateRefinement = last?.kind === 'datePlan' && /^\s*make it\b/i.test(message);
  const dateStart = /^\s*(?:help me\s+)?plan\s+(?:a|our)\s+date\b/i.test(message);
  let kind = guidedCheckIn ? 'checkIn' : planning ? 'datePlan' : productAnswer(message) ? 'product' : key ?? (dateStart ? 'datePlan' : undefined);
  if (!kind && last && Object.hasOwn(paths, last.kind) && message.length < 360
    && !/^(?:stop|cancel|new topic|never ?mind|skip|find me|forget|remember|help me|what is|how do|why is|plan |weather)/i.test(message)) {
    kind = last.kind;
  }
  const path = kind && paths[kind];
  if (path && kind) return { step: nextStep(kind, { replies: path.replies }), guide: kind === last?.kind && (!key || dateRefinement) ? path.guide : undefined };
}

export function productFollowUp(message: string, last?: ChatNextStep) {
  if (last?.kind !== 'product') return;
  if (/^(?:and |what about )?(?:unhooking|if i unhook|unhook)[?!.]?$/i.test(message)) return productAnswer('What happens if I unhook?');
  if (/^(?:and |what about )?(?:turning (?:it|matching) off|pausing|if i turn it off)[?!.]?$/i.test(message)) return productAnswer('What if I turn matching off?');
}
