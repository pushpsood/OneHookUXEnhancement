import { span } from '../telemetry';
import { planAnswer } from './plans';

// Approved product basics from OneHookClient/CRUX.md, section 1. Prices,
// availability and member-specific questions always use the full flow.
const basics = [
  {
    match: /^(?:(?:can|could|do|will|would) (?:you|mr\.?\s*onehook) (?:read|see|use|access|view|look at)|(?:does|can) mr\.?\s*onehook (?:read|see|use|access)|(?:do you|does mr\.?\s*onehook) have access to) (?:all )?(?:of )?(?:(?:my|our|the|private|past|previous|old|entire|full|saved) )*(?:(?:chat|message|conversation) history|chats|messages)(?: with (?:my |a |the )?(?:match|hook|partner|connection|other members?))?[.?!]?$/i,
    reply: 'I can use the messages in this Mr OneHook conversation. Your private chats with a match stay separate. I can only use messages you review and confirm for one answer, and only if your match allows it. Those shared messages aren’t saved by Mr OneHook.',
  },
  {
    match: /^(?:(?:how|what|can|could|will|if|does|do|is|where|when|would|should|please)\b|pause\b|disable\b|turn\b)(?=.{0,155}$)(?=.*\b(?:discover(?:y)?|matching)\b)(?=.*\b(?:paus(?:e|ing)|turn(?:ing)? (?:off|(?:my )?(?:matching|discover(?:y)?) off)|disabl(?:e|ing)|switch(?:ing)? off|stop(?:ping) matching)\b)/i,
    reply: 'Discovery pauses automatically when your hook slots are full. In Settings, turning matching off starts a different process. It will erase your matching profile, photos, likes, roses and discovery data. Existing hooks and chats stay. If you only want a break, leave matching enabled and skip Discover. You may still appear to others while you have a free slot.',
  },
  {
    match: /^(?:what (?:happens (?:when|if) (?:i|we|they) unhook|does unhook(?:ing)? (?:mean|do))|does unhooking (?:delete|erase) (?:my |our )?(?:chat|messages|(?:chat |message )?history))[?.!]?$/i,
    reply: 'Unhooking ends the connection and deletes its messages, media and call history. Turning matching off keeps existing hooks and chats, but erases matching data.',
  },
  {
    match: /^(?:how (?:do|can) i (?:join|sign up|register|get started)(?: (?:on |with )?onehook)?)[?.!]?$/i,
    reply: 'Create your account in the OneHook mobile app using your phone number and a one-time code. Once you have an account, you can also sign in on the web.',
  },
  {
    match: /^(?:what(?: is|['’]s) onehook|tell me about onehook|how does onehook work)[?.!]?$/i,
    reply: 'OneHook is a dating and chat app that starts you with one active connection, called a hook. You can focus on getting to know each other in private chat or calls, and choose when to turn matching on.',
  },
  {
    match: /^(?:can i (?:use onehook (?:for (?:chat|messaging) only|without matching)|just chat)|is matching optional)[?.!]?$/i,
    reply: 'Yes. You can use OneHook just for chat. Turn matching on when you want to be discovered.',
  },
  {
    match: /^what(?: is|['’]s) a hook(?: on onehook)?[?.!]?$/i,
    reply: 'A hook is an active connection with another member. You start with one slot. When your slots are full, discovery pauses so you can focus on your current connections.',
  },
];

export function productAnswer(question: string): string | undefined {
  return planAnswer(question) ?? basics.find(item => item.match.test(question.trim()))?.reply;
}

/** Select relevant sections locally. Only the public product guide is cached. */
const terms = (text: string) => new Set((text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])
  .filter(word => !['the','and','does','how','what','for','onehook','with','can','you','this','from','that'].includes(word)));

function indexGuide(text: string) {
  // The shared overview also contains engineering notes. Drop those sections
  // together with their nested headings before indexing public material.
  const publicText = text.split(/(?=^## )/m)
    .filter(section => !/^## (?:\d+\.\s*)?(?:repositories|architecture|engineering|infrastructure|internal)\b/i.test(section))
    .join('');
  const parts = publicText.split(/(?=^#{1,4} )/m).flatMap(section => section.match(/[\s\S]{1,2400}/g) ?? []);
  const rows = parts.map((part, i) => ({ part, i, words: terms(part), title: terms(part.split('\n', 1)[0] ?? '') }));
  return (query: string) => {
    const keys = [...terms(query)].slice(0, 40);
    return rows.map(({ part, i, words, title }) => ({
      part, score: keys.reduce((sum, k) => sum + (title.has(k) ? 4 : words.has(k) ? 1 : 0), i === 0 ? 0.5 : 0),
    })).filter(row => row.score > 0).sort((a, b) => b.score - a.score).slice(0, 5).map(row => row.part).join('\n').slice(0, 9600);
  };
}

export function productGuide(load: () => Promise<string>, now = Date.now) {
  let read: ReturnType<typeof indexGuide> | undefined;
  let nextRefresh = 0;
  let expires = 0;
  let inflight: Promise<void> | undefined;
  return async (query: string) => {
    if (now() >= expires) read = undefined;
    if (now() >= nextRefresh) {
      inflight ??= span('product.refresh', () => load().then(text => {
        if (!text.trim()) throw new Error('Empty guide');
        read = indexGuide(text);
        expires = now() + 24 * 3600_000;
        nextRefresh = now() + 600_000;
      })).catch(() => {
        nextRefresh = now() + 30_000;
        console.warn('Product guide refresh unavailable');
      }).finally(() => { inflight = undefined; });
      if (!read) await inflight;
    }
    return read?.(query) ?? 'Product guide unavailable. Say what you cannot verify. Never invent product features or prices.';
  };
}
