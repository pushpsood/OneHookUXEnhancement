import type { ChatSessionMessage } from '../plaintextChatSessionStore';
import { resolveCity, type Resolution } from './geography';

export interface DateRequest {
  kind: 'date' | 'weather';
  city?: Resolution;
  details: string;
  turns: number;
}

const cityPart = /^(?:in|near|around|for|at)\s+/i;
const detail = /\s*[,–—]?\s+(?=(?:vegetarian\b|vegan\b|without\b|no (?:alcohol|walking)\b|alcohol[- ]free\b|(?:total )?budget\b|(?:(?:for|on) )?(?:this|next) weekend\b|for (?:today|tomorrow|tonight|this|a |two|under)|now\b|right now\b|tonight\b|tomorrow\b|today\b|this (?:evening|afternoon|morning)|at \d|with\b|where\b|on (?:a |the |a budget)|under\b|around \d|but\b|indoors?\b|outdoors?\b|we\b|i\b|and (?:i|we)\b|that\b))|[;:!?]|\s*[,–—]\s*(?=we\b|i\b|quiet\b|no\b|with\b|under\b|indoors?\b|outdoors?\b|budget\b|romantic\b|low.cost\b|free\b|art\b|music\b|books\b|hiking\b|(?:this|next) weekend\b|tomorrow\b|tonight\b|today\b)/i;
const weather = /^(?:(?:can you (?:check|tell me)|what(?: is|['’]s)|how(?: is|['’]s))\s+)?(?:the )?(?:current |hourly )?(?:weather|forecast)(?: like)?\b/i;
const date = /^(?:(?:please |can you |could you |help me |let['’]s )*(?:(?:plan|suggest|recommend|give|find|organize|arrange)(?: us| me)? )?(?:(?:a|an|our|some|my|the) )?(?:(?:first|second|alcohol[- ]free|sober|cheap|free|quiet|romantic|indoor|outdoor|low[- ]cost|budget|creative|fun|rainy day|art|painting|pottery|ceramics|cycling|reading|photography|music|coffee|dinner|vegetarian|vegan) )*(?:date(?: night)?(?: ideas?| plans?)?|anniversary(?: ideas?)?)|where (?:can|should|could) we (?:meet|go)(?: for (?:a |our )?(?:first )?date)?)\b/i;
const adjustment = /^(?:how about|what about|instead|another (?:idea|option|one)|something (?:else|cheaper|quiet|indoors?|outdoors?)|make (?:it|that)|(?:we|i) (?:like|love|enjoy|prefer|want)|try |no (?:walking|alcohol)|without alcohol|alcohol[- ]free|sober|indoors?|outdoors?|quiet|cheaper|free|(?:not |no |without |avoid )?(?:vegetarian|vegan|(?:total )?budget)\b|under \S+|tomorrow|tonight|today|(?:(?:for|on) )?(?:this|next) weekend\b|this (?:evening|morning|afternoon)|at \d|same city|there\b)/i;
const timing = /\b(?:now|today|tonight|tomorrow|(?:this|next) weekend|this (?:morning|evening|afternoon)|at \d)\b/i;

function standalone(raw: string): DateRequest | undefined {
  const text = raw.trim().replace(/[?.!]+$/, '');
  const header = weather.exec(text) ?? date.exec(text);
  if (!header || /\b(?:date of birth|date format|date of |date range|update|online date|virtual date)\b/i.test(text)) return;
  const kind = weather.test(text) ? 'weather' : 'date';
  const rest = text.slice(header[0].length).trim();
  const after = /(?:^|\s)(?:in|near|around)\s+(.+)$/iu.exec(rest);
  const candidate = after?.[1]?.split(detail, 1)[0]?.trim();
  if (!candidate) {
    if (rest && !timing.test(rest) && !/^(?:indoors?|outdoors?|for (?:us|two)|on a budget)$/i.test(rest)) return;
    return { kind, details: text, turns: 0 };
  }
  return { kind, city: resolveCity(candidate), details: text.replace(candidate, ''), turns: 0 };
}

/** Only consecutive, same-session member turns may supply planning details. Never parse assistant
 * text, filenames, model outputs, a partner's messages or other sessions as a destination. */
export function planningRequest(raw: string, history: ChatSessionMessage[]): DateRequest | undefined {
  const direct = standalone(raw);
  if (direct?.city) return direct;
  const messages: string[] = [];
  for (const turn of history.slice(-10).reverse()) {
    if (turn.role !== 'user') continue;
    if (turn.attachments?.length || !turn.content) break;
    messages.unshift(turn.content);
    if (standalone(turn.content)) break;
  }
  let plan = messages.length ? standalone(messages[0]!) : undefined;
  if (!plan) return direct;
  for (const next of [...messages.slice(1), raw]) {
    if (!plan) return direct;
    const text = next.trim().replace(/[?.!]+$/, '');
    // A change to the activity belongs to this plan, even while the city is unknown.
    // Preserve the user's exact constraint in the chat, never in profile preferences.
    if (plan.kind === 'date' && /^make (?:it|that)\b/i.test(text) && !/\b(?:in|near|around)\s+\p{L}/iu.test(text)) {
      plan = { ...plan, turns: plan.turns + 1, details: plan.details + '\n' + text };
      continue;
    }
    const city = text.replace(/^(?:what about |how about |try |instead )/i, '').replace(cityPart, '').split(detail, 1)[0]!;
    const pending: string[] = plan.city && 'options' in plan.city ? plan.city.options : [];
    // If we asked for a region, try it against those cities before looking for a
    // new town. Some region names are also aliases of unrelated localities.
    const names = [...new Set(pending.map(choice => choice.split(',')[0]))];
    const regional = names.length === 1 && !city.includes(',') ? resolveCity(names[0] + ', ' + city) : undefined;
    const resolved = regional && 'city' in regional ? regional : resolveCity(city);
    const canChangeCity: boolean = !plan.city || 'options' in plan.city || cityPart.test(text) || /^(?:what about |how about |try )/i.test(text);
    const changed: boolean = canChangeCity && ('city' in resolved || (!plan.city && resolved.options.length > 0)
      || /^(?:(?:what about |how about |try |instead )?(?:in|near|around|at) )\p{L}/iu.test(text));
    if (!changed && !adjustment.test(text) && !standalone(text)) return direct;
    const previous: DateRequest = plan;
    plan = { kind: standalone(text)?.kind ?? previous.kind, turns: previous.turns + 1,
      details: previous.details + '\n' + (changed ? text.replace(city, '') : text),
      ...(changed ? { city: resolved } : previous.city && { city: previous.city }) };
  }
  return plan;
}
