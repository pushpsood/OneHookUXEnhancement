import type { AiVisibleMatchContext, ContextualChatInput } from '../contextTypes';
import { visibleProfilesForPair } from '../oneHookDataClient';
import { supportTools } from './support';
import type { Mood } from '../contextTypes';
import type { Preferences } from './memory';
import { dateReference } from '../knowledge/dates';

// These operations are pure. They receive no credentials, stores, raw message
// history or arbitrary tool parameters. Only the server selects data sources.
export function insights(input: ContextualChatInput, match?: AiVisibleMatchContext) {
  if (!input.includeProfile || !match?.profileAllowed) return;
  const pair = visibleProfilesForPair(match.requestingUser, match.matchedUser);
  const overlap = (field: 'interests' | 'communicationPreferences' | 'relationshipGoals') => {
    const theirs = new Set(pair.matchedUser[field]?.map(s => s.trim().toLowerCase()));
    return [...new Set(pair.requestingUser[field]?.map(s => s.trim().toLowerCase()))]
      .filter(s => theirs.has(s) && /^[\p{L}\p{N} &'-]{2,42}$/u.test(s)).slice(0, 4);
  };
  return { interests: overlap('interests'), goals: overlap('relationshipGoals'), communication: overlap('communicationPreferences') };
}

export interface ToolContext {
  question: string;
  shared: ReturnType<typeof insights>;
  personal?: { [K in 'interests' | 'goal' | 'style']: Preferences[K] } | undefined;
}

export interface ReadTool {
  description: string;
  direct?: RegExp;
  mood?: Mood;
  requiresPair?: boolean;
  read(ctx: ToolContext): string;
}

export const tools = {
  ...supportTools,
  datePlan: {
    description: 'Suggest an activity or a date. Use the named guide only if its location fits.',
    direct: /^(?:please )?(?:plan (?:us )?(?:a |an )?(?:first |virtual |online |long[- ]distance )?date|(?:give me |suggest )?(?:a |some )?(?:first |virtual |online |long[- ]distance )?date ideas?)(?: in (?:mumbai|bengaluru|bangalore|hyderabad|(?:new )?delhi|london))?[.!?]?$/iu,
    read({ question, shared, personal }) {
      const guide = dateReference(question);
      const topic = shared?.interests[0] ?? personal?.interests?.[0];
      const invite = '“Would you be up for that this weekend? We could keep it short and see how we feel.”';
      const plan = guide ? guide.name + ' — ' + guide.idea
        : topic ? 'Pick a public café and each bring one thing connected to ' + topic + ' that you would love to share.'
          : 'Try a 30-minute café challenge. Each choose a favourite song and swap the story behind it. If you both feel like it, add a short walk.';
      return plan + (shared && topic && guide ? ' You both list ' + topic + '. Ask what first drew them to it.' : '')
        + '\n\nTry asking ' + invite + (guide ? '\n\nCheck access and hours before going. ' + guide.url : '');
    },
  },
  commonGround: {
    requiresPair: true,
    description: 'Find shared interests, goals and communication preferences from permitted profile fields only.',
    direct: /^(?:what do we have in common|our shared interests|what are our shared interests)[?!.]?$/i,
    read({ shared }) {
      const lines = [['Interests', shared?.interests], ['Goals', shared?.goals], ['Communication', shared?.communication]] as const;
      const text = lines.flatMap(([name, values]) => values?.length ? [name + ' · ' + values.join(', ')] : []);
      return text.length ? 'You both listed these things.\n' + text.join('\n') + '\n\nTry asking “Which of these matters most to you right now?”'
        : 'I don’t have shared profile details to compare. Try asking “What would you want more of in a weekend together?”';
    },
  },
  checkIn: {
    description: 'A two-way weekly check-in. Invite both people to answer, one at a time.',
    direct: /^(?:(?:start|give us|run) (?:a )?)?(?:couples? |weekly |relationship )check[- ]?in[.!?]?$/i,
    read: () => 'Take five minutes each. Start with “I felt close to you when …” Then ask “Was there a moment this week when you wanted something different from me?” Reflect back what you heard before responding. Finish by choosing one small thing you both want to do this week.',
  },
  opener: {
    description: 'Draft an icebreaker without contacting the other person.',
    direct: /^(?:give me |suggest |draft )?(?:an? )?(?:icebreaker|conversation starter|opening line)[.!?]?$/i,
    read({ shared, personal }) {
      const topic = shared?.interests[0];
      const interest = personal?.interests?.[0];
      if (interest) return '“I enjoy ' + interest + '. What’s something you love doing in your spare time?”';
      return topic ? '“I noticed we both like ' + topic + '. What got you into it?”'
        : '“What’s a small thing you did recently that you’d happily do again?”';
    },
  },
  preferences: {
    description: 'Help the member clarify what they want before changing Discover.',
    direct: /^(?:help me )?(?:refine my matches|improve my matches|define my dating preferences)[.!?]?$/i,
    read: ({ personal, shared }) => {
      const topic = personal?.interests?.[0];
      if (shared) return 'This is a connection chat. Use personal chat to review your own Discover settings.';
      const prompt = topic ? 'You saved ' + topic + ' as a personal interest. If you also want that in Discover, type “Find me someone who enjoys ' + topic + '”.' :
        'What would you enjoy doing together? Type “Find me someone who enjoys” followed by the interests you want to share.';
      return prompt + ' I’ll show you a preview before changing Discover.';
    },
  },
  repair: {
    direct: /^(?:help me apologi[sz]e|draft an apology|how do i say sorry)[.!?]?$/i,
    mood: 'Neutral',
    description: 'Offer a non-blaming conversation draft for ordinary disagreements. Avoid prescribing reconciliation.',
    read: () => 'If they’re open to hearing from you, try “I’m sorry I ___. I can see how that affected you. Next time I’ll ___. Is there something I missed?” Offer a pause and give them room to decide when to respond.',
  },
} satisfies Record<string, ReadTool>;

export type ReadRegistry = Readonly<Record<string, ReadTool>>;

export function lookup(registry: ReadRegistry, name: unknown, context: ToolContext) {
  if (typeof name !== 'string' || !Object.hasOwn(registry, name)) throw new Error('Unknown read tool');
  return registry[name]!.read(context).slice(0, 1600);
}
