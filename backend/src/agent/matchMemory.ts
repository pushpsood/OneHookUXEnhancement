import { topic } from './topics';

export type Act = 'editor' | 'recommender' | 'chitchat';
export type Response = 'answered' | 'ignored' | 'switched' | 'engaged' | 'passive' | 'rejected';
export type Strategy = 'narrow' | 'pause' | 'stayClose' | 'changeAngle';
export type RoleAdvice = Partial<Record<Act, Strategy>>;
export type Question = 'interest' | 'permission' | 'none';
export interface DeliveredAct {
  act: Act;
  topics: string[];
  question: Question;
  result: 'cards' | 'question' | 'acknowledged' | 'empty' | 'unavailable';
  reaction?: Response;
}
export interface Reflection {
  pattern: Response | 'repeated' | 'empty';
  after: Act;
  guidance: Strategy;
  next: Act;
  advice?: RoleAdvice;
  expires?: number;
  goal?: string;
}
interface Impression {
  receipt: string;
  target: string;
  tags: string[];
  until: number;
  reaction?: 'open' | 'dwell' | 'skip';
  pendingSkip?: boolean;
}
export interface MatchMemory {
  turns?: DeliveredAct[];
  liked: string[];
  avoided: string[];
  height?: 'taller' | 'shorter';
  scores: Record<string, number>;
  impressions: Impression[];
  outcomes: Response[];
  lessons: Reflection[];
  focus: string[];
  last?: Act;
  scope?: string;
  until?: number;
  revision?: string;
}

export function emptyMemory(): MatchMemory {
  return { liked: [], avoided: [], scores: {}, impressions: [], outcomes: [], lessons: [], focus: [] };
}

// A receipt is random, bound to a server-selected card in this member's own state and short lived.
// Replace weaker observations instead of repeatedly crediting opens or a retried turn.
export function observe(state: MatchMemory, events: string[], now: number, standalone = false) {
  state.impressions = state.impressions.filter(i => i.until > now);
  const weight = { open: 1, dwell: 2, skip: -3 };
  let skipped = 0, opened = 0;
  for (const event of events) {
    const [receipt, action] = event.split('.');
    const item = state.impressions.find(i => i.receipt === receipt);
    if (!item || (action !== 'open' && action !== 'dwell' && action !== 'skip')) continue;
    const prior = item.reaction ? weight[item.reaction] : 0;
    if (Math.abs(prior) >= Math.abs(weight[action])) continue;
    item.reaction = action;
    if (action === 'skip') {
      skipped++;
      // Let the next planner turn reflect on a separately delivered skip exactly once.
      if (standalone) item.pendingSkip = true;
    }
    else opened++;
    for (const tag of item.tags) {
      const key = topic(tag);
      if (key) state.scores[key] = Math.max(-6, Math.min(6, (state.scores[key] ?? 0) + weight[action] - prior));
    }
  }
  state.scores = Object.fromEntries(Object.entries(state.scores).sort((a,b) => Math.abs(b[1])-Math.abs(a[1])).slice(0, 16));
  return { skipped, opened };
}

export function remember(state: MatchMemory, likes: string[], avoids: string[]) {
  state.liked = [...new Set([...likes, ...state.liked])].filter(t => !avoids.includes(t)).slice(0, 8);
  state.avoided = [...new Set([...avoids, ...state.avoided])].filter(t => !likes.includes(t)).slice(0, 8);
}
