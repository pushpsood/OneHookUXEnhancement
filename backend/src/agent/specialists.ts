import { observed } from '../feedback/execution';
import type { ChatSessionMessage } from '../plaintextChatSessionStore';
import type { CityForecast } from '../knowledge/forecast';
import { productAnswer } from '../knowledge/product';
import { continuation, latest, productFollowUp } from './followUp';
import { conversationStep } from './conversation';
import type { ReadRegistry, ToolContext } from './capabilities';
import type { Mood } from '../contextTypes';

type Result = { reply: string; mood?: Mood | undefined; turns?: number; profile?: boolean; planning?: boolean; boundary?: boolean };
interface Task {
  context: ToolContext;
  history: ChatSessionMessage[];
  prior: ReturnType<typeof latest>;
  direct: string | undefined;
  care: ReturnType<typeof conversationStep>;
}
export interface Specialist {
  id: string;
  mission: string;
  reads: readonly string[];
  accepts: (task: Task) => boolean;
  act?: (task: Task) => Result | undefined | Promise<Result | undefined>;
  delegate?: string;
}

// Entries are independent, in-process agents. A handoff may go one hop to a
// registered specialist, never to a name supplied by a model or a member.
export function team(forecast?: Pick<CityForecast, 'plan'>): Specialist[] {
  return [
    {
      id: 'product', reads: [], mission: 'Explain verified OneHook behavior and the next step in the app.',
      accepts: ({ context: c, prior }) => /\b(?:onehook|subscription|settings|account|privacy|unhook|pricing)\b/i.test(c.question) || prior?.kind === 'product',
      act: ({ context, prior }) => {
        const answer = productAnswer(context.question);
        if (answer) return { reply: answer };
        const reply = productFollowUp(context.question, prior);
        if (reply) return { reply, turns: 1 };
      },
    },
    {
      id: 'support', reads: ['grounding', 'loneliness', 'boundaries', 'rejection', 'reflection'],
      mission: 'Listen first. Name emotions tentatively. Respect distance and avoid unsolicited outreach.',
      accepts: ({ context }) => /\b(lonely|rejected|overwhelmed|hurt|anxious|scared|distressed|listen|space)\b/i.test(context.question),
      act: ({ care }) => care?.reply && care.turns && !care.checkIn ? { reply: care.reply, turns: care.turns, boundary: true, mood: 'Neutral' } : undefined,
    },
    {
      id: 'relationship', reads: ['checkIn', 'repair', 'opener', 'commonGround', 'boundaries', 'reflection'],
      mission: 'Use mutual consent, specific observations and open questions. Help draft an editable response.',
      accepts: ({ care, context }) => !!care || /\b(apolog\w+|reconnect|partner|relationship|argument|reply|icebreaker|check-in)\b/i.test(context.question),
      act: ({ care }) => care?.reply ? { reply: care.reply, mood: 'Neutral', ...(care.turns && {turns:care.turns}) } : undefined,
    },
    {
      id: 'dates', reads: ['datePlan', 'celebration', 'opener', 'commonGround'], delegate: 'public',
      mission: 'Turn time, location, budget and access needs into a feasible, low-pressure plan.',
      accepts: ({ context }) => /\b(date|anniversary|celebrat\w+|outing|plan)\b/i.test(context.question),
    },
    {
      id: 'public', reads: ['datePlan'], mission: 'Use verified places and times. Explain gaps or stale information.',
      accepts: ({ context }) => /\b(weather|forecast|rain|temperature)\b/i.test(context.question),
      act: async ({ context, history }) => {
        const plan = await forecast?.plan(context, history);
        if (plan) return { ...plan, planning: true, profile: !!context.shared };
      },
    },
    {
      id: 'matching', reads: ['preferences', 'commonGround', 'opener'],
      mission: 'Clarify the desired match. Distinguish one-time browsing from saving a preference.',
      accepts: ({ context }) => /\b(matches|match|matching|discover|find me|preferences)\b/i.test(context.question),
    },
  ];
}

export class SpecialistRouter {
  private readonly agents: Map<string, Specialist>;
  constructor(private readonly entries: readonly Specialist[]) {
    this.agents = new Map(entries.map(agent => [agent.id, agent]));
    if (this.agents.size !== entries.length) throw new Error('Duplicate specialist');
    for (const agent of entries) {
      if (agent.delegate && (!this.agents.has(agent.delegate) || this.agents.get(agent.delegate)?.delegate)) {
        throw new Error('Invalid specialist handoff');
      }
    }
  }

  async dispatch(context: ToolContext, history: ChatSessionMessage[], available: ReadRegistry, simple: boolean, paired: boolean) {
    const question = context.question;
    const prior = simple ? latest(history) : undefined;
    const direct = simple ? Object.keys(available).find(name => available[name]?.direct?.test(question)) : undefined;
    const care = simple ? conversationStep(question, history, context) : undefined;
    const task = { context, history, prior, direct, care };
    let lead: Specialist | undefined;
    let result: Result | undefined;
    let handoff: string | undefined;
    if (simple) {
      for (const agent of this.entries) {
        if (agent.id === 'public') continue;
        result = await agent.act?.(task);
        if (!result && agent.delegate && (!direct || agent.reads.includes(direct))) {
          const delegate = this.agents.get(agent.delegate)!;
          result = await delegate.act?.(task);
          if (result) handoff = delegate.id;
        }
        if (result) { lead = agent; break; }
      }
      if (!result && direct && !(care?.instruction && direct === 'repair')) {
        const tool = available[direct]!;
        result = { reply: tool.read(context), mood: tool.mood, profile: !!context.shared };
        observed(direct,'answered');
      }
    }
    const follow = simple ? continuation(question, prior, !!result?.planning, paired, !!care?.checkIn) : undefined;
    const step = result?.boundary ? undefined : follow?.step;
    // Prefer a fresh explicit intent to a continuation. Direct actions have
    // an owner even if their phrasing has no keywords in the router.
    lead ??= this.entries.find(agent => agent.reads.includes(direct ?? ''))
      ?? this.entries.find(agent => agent.accepts(task))
      ?? this.entries.find(agent => agent.reads.includes(step?.kind ?? ''));
    const reads = lead ? Object.fromEntries(Object.entries(available).filter(([name]) => lead.reads.includes(name))) : available;
    return { agent: lead?.id ?? 'general', handoff, mission: lead?.mission, result, reads, prior, step,
      instruction: care?.instruction ?? (step?.kind === 'product' ? undefined : follow?.guide) };
  }
}
