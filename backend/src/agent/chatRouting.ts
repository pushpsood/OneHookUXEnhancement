import type { ChatNextStep } from '../generated/mrOneHookModels';

// Route by the requested work. Message length alone misses short, high-stakes questions.
// These decisions never grant a read, change a plan or bypass local safety checks.
export type ChatWork = 'advisor' | 'quick';
const opener = /\b(?:headlights?|headlines?|profile (?:tagline|one-liner)|ice[ -]?breakers?|opening (?:lines?|messages?)|openers?|conversation starters?|break the ice|micro[ -]?chats?)\b/i;
const shortDraft = /\b(?:quick|short|one[ -]line|brief|snappy|playful|funny|flirty|witty)\b.{0,36}\b(?:reply|message|response|text|greeting|line|invites?|invitations?)\b/i;
const advice = /\b(?:apolog\w*|reconnect|argument|fight|grief|abuse|lonely|anxi\w*|upset|hurt|consent|boundar\w*|break[ -]?up|divorc\w*|conflict|trust|pressure|reject\w*|jealous\w*|afraid|space|coerc\w*|check[ -]?in|relationship advice|no contact)\b/i;
const matching = /\b(?:find (?:me )?(?:a |an )?(?:match|partner|someone)|matchmak\w*|discover|dating preferences|compatib\w*|refine (?:my )?matches)\b/i;
const ongoing = new Set(['checkIn', 'repair', 'reflection', 'loneliness', 'grounding', 'rejection', 'boundaries', 'commonGround',
  'discover', 'refine', 'preferences', 'datePlan', 'celebration']);

export function chatWork(agent: string, question: string, step: ChatNextStep | undefined, paired: boolean): ChatWork {
  if (agent === 'support' || advice.test(question) || matching.test(question)) return 'advisor';
  if (opener.test(question) || shortDraft.test(question)) return 'quick';
  if (agent === 'product' || agent === 'public') return 'quick';
  if (step?.kind === 'opener' && /^(?:make it|shorter|longer|more |another|try again|less |revise|rewrite)/i.test(question)) return 'quick';
  if (agent === 'relationship' || agent === 'matching' || agent === 'dates' || (step && ongoing.has(step.kind))) return 'advisor';
  if (/\b(?:wife|husband|spouse|girlfriend|boyfriend|our relationship|dating|couples?|feelings?|my partner|marriage|how should i)\b/i.test(question)) return 'advisor';
  if (/^(?:hi|hey|hello|thanks|thank you|good (?:morning|night)|how are you)\b[?!. ]*$/i.test(question)) return 'quick';
  return paired || question.length > 240 ? 'advisor' : 'quick';
}
