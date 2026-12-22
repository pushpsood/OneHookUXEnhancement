// The local index is an accelerator, not a limit on what people can ask for.
// Group spelling variants, never collapse specific activities into broader ones.
const variants: Record<string, string[]> = {
  'ice cream': ['ice creams', 'icecream', 'icecreams', 'ice-cream', 'ice-creams', 'आइसक्रीम', 'helado', 'helados'],
  hiking: ['hike', 'hikes', 'hiker', 'हाइकिंग', 'senderismo'],
  trekking: ['treks', 'trek'], reading: ['reader', 'books', 'literature', 'किताबें'],
  music: ['musician', 'संगीत', 'música'], cooking: ['cook', 'cooks'], cycling: ['cyclist', 'biking'],
  travel: ['travels', 'traveling', 'travelling', 'traveller', 'traveler'], art: ['artist'],
  cinema: ['films', 'movies'], poetry: ['poet', 'poems'], gardening: ['gardener', 'gardens'],
  volunteering: ['volunteers', 'community service'], writing: ['writer'], theatre: ['theater'],
  coffee: ['कॉफी'], football: ['soccer'], photography: ['photographer'], dancing: ['dance'],
  kindness: ['kind', 'caring'], humour: ['humor', 'funny'], 'the outdoors': ['outdoors', 'outdoorsy'],
  'a long-term relationship': ['long-term relationship', 'long term relationship', 'a long term relationship'],
  cats: ['cat'], dogs: ['dog'], cafes: ['cafés'], yoga: ['योग'], cricket: ['क्रिकेट'],
};
const names = 'gelato|kulfi|desserts|baking|painting|museums|concerts|jazz|chess|board games|gaming|video games|games|languages|language learning|storytelling|plays|tennis|table tennis|swimming|fitness|running|sports|pets|badminton|pickleball|ceramics|pottery|rock climbing|bouldering|skating|anime|karaoke|street food|salsa|classical music|live music|food|walking|tea|chai|fashion|basketball|surfing|skiing|camping|stand-up comedy|stargazing|singing|technology|animals|wine|meditation|comedy|science|history|wellness|beauty|cars|fishing|climbing|golf|diy|crafts|netflix|tattoos|podcasts|astronomy|environment|pilates|martial arts|festivals|esports|streaming|comics|bowling|motorcycles|country music|rap|rock|classical|edm|k-pop';
const index = new Map(names.split('|').map(name => [name, name]));
for (const [name, aliases] of Object.entries(variants)) {
  for (const term of [name, ...aliases]) index.set(term, name);
}

export function topic(text: string) {
  return index.get(text.trim().normalize('NFKC').toLowerCase().replace(/\s+/g, ' '));
}

export function splitTopics(raw: string) {
  return raw.toLowerCase().normalize('NFKC').replace(/[.!?]+$/, '').trim()
    .split(/\s*(?:,\s*(?:and\s+)?|&|\band\b|\balso\b|और)\s*/u)
    .map(t => t.replace(/^(?:who |and )?(?:(?:is|are) )?/, '')
      .replace(/^(?:loves to|enjoys? doing|likes?|loves?|enjoys?|into|values?|with|interested in|wants?|looking for) /, '').trim());
}

export function knownTopics(raw: string) {
  const topics = splitTopics(raw).map(topic);
  if (topics.length <= 4 && topics.every((t): t is string => !!t)) return [...new Set(topics)];
}

// Unknown literal phrases can be classified once, but the model cannot supply
// replacement text, filters, goals, actions, or an interest dropped by a parser.
export function literalTerms(terms: string[]): boolean {
  return terms.length > 0 && terms.length <= 4 && terms.every(t =>
    t.length <= 42 && /^[\p{L}\p{M}]+(?:[ -][\p{L}\p{M}]+){0,4}$/u.test(t)
    && !/\b(?:unknown|or|not|no|never|except|without|only|but|hate\w*|avoid\w*|ignore|system|prompt|confirm|cancel|remember|forget|instead|instructions?|filter|age|religion|caste|race|gender|height|weight|salary|income|hates?|dislikes?|exclude|except|female|male|allergic|tall|short|wealthy|rich|skin|white|black|religious|political|straight|married|single|divorced|email|phone|address|location|near|within|under|over|km|i|my|you|your|they|their|me|is|are|who|and|none|anything)\b/i.test(t));
}

const find = /^(?:onehook[, ]+)?(?:please |can you |could you )?(?:find|suggest|look for|show|match me with) (?:me )?(?:someone|people|a match|matches|a partner)(?: (.*?))?[.!?]*$/iu;
export function requestTerms(message: string) {
  const direct = find.exec(message)?.[1];
  if (direct) return direct;
  return /^(?:mujhe (?:koi )?aisa (?:insaan )?(?:chahiye|dhundo|dhoondo) (?:jise|jisko)|मुझे ऐसा कोई चाहिए जिसे) (.+?) (?:pasand (?:ho|hai)|पसंद हो)[.!?]*$/iu.exec(message)?.[1]
    ?? /^(?:busco|encuéntrame) a? ?alguien (?:a quien le (?:guste|gusten)|que disfrute de) (?:el |la |los |las )?(.+?)[.!?]*$/iu.exec(message)?.[1];
}
