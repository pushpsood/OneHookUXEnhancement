import { PAID_SUBSCRIPTION_TIERS, SUBSCRIPTION_TIERS } from 'onehook-api-client/membership';

// Matching checks paid membership. The chat plan is independent and can be purchased separately.
const saving = PAID_SUBSCRIPTION_TIERS.map(tier => tier.displayName).join(' or ');
const included = SUBSCRIPTION_TIERS.filter(tier => tier.includesMrOneHookPro).map(tier => tier.displayName).join(' and ');
const pro = included + ' includes Mr OneHook Pro. A separate Pro subscription upgrades chat only.';
export const saveRule = 'Saving for Discover requires ' + saving + '.';
export const discoverDenied = 'I couldn’t save these interests. ' + saveRule + ' ' + pro;
export const planRules = saveRule + ' ' + pro +
  ' Super does not include Pro. Browsing profiles on the web requires Infinity. In the mobile apps you can browse without saving.';

export const myPlan = /^(?:what(?: is|['’]s) my (?:mr\.?\s*onehook )?plan|am i (?:on )?pro)[?.!]?$/i;

/** Only product questions. A person who likes superheroes or a date on a budget isn't a billing request. */
export function planAnswer(question: string): string | undefined {
  const q = question.trim();
  if (!q || q.length > 280 || /^(?:find|match|show|suggest) me (?:someone|people|a match)\b/i.test(q)) return;
  if (/\bplan (?:a |my |our |the )?(?:date|trip|night|evening|weekend)\b/i.test(q)) return;
  const specific = /\b(?:mr\.?\s*onehook pro|onehook pro|onehook (?:membership|subscription|plans?))\b/i.test(q);
  const feature = /\b(?:pro|super|infinity|discover|matching|files?|attachments?|saved chats?|messages?|chat limit|onehook)\b/i.test(q);
  const billing = /\b(?:subscription|membership|plans?|upgrad\w*|price|cost|pay|paid|free|buy|purchas\w*|subscrib\w*|include[ds]?|unlock\w*|separate(?:ly)?|standalone)\b/i.test(q);
  const proAccess = /\bpro\b/i.test(q) && /\b(?:need|unlock|require)\w*\b/i.test(q) && /\b(?:discover|attachments?|files?|chat|matching)\b/i.test(q);
  const comparison = /\b(?:super|infinity)\b/i.test(q) && /\b(?:pro|super vs|infinity vs|discover|mr\.?\s*onehook)\b/i.test(q);
  if (!(specific || proAccess || comparison || (feature && billing))) return;
  if (!/^(?:can|do|does|is|are|what|which|why|how|where|when|will|would|should|could|tell me|compare|explain|buy|upgrade|subscribe|show me|i (?:want|need|have)|mr\.?\s*onehook pro|onehook (?:pro|plans?|membership)|super vs|infinity vs)\b/i.test(q)) return;
  if (/\b(?:refund|cancel|charg\w*|renew\w*|receipt|payment failed|pause)\b/i.test(q)) return;
  if (!specific && !comparison && !/\b(?:super|infinity|onehook|discover|matching|pro|saved chats?)\b/i.test(q)) return;
  const extra = /\b(?:price|how much|cost|buy|purchase|subscribe)\b/i.test(q)
    ? ' Check the plan page for current prices and availability.' : '';
  return 'Mr OneHook Pro gives you more chat features, including file uploads. ' + planRules + extra;
}
