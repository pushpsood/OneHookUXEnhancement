import { topic } from '../agent/topics';
import type { ToolContext } from '../agent/capabilities';
import { localPlaces, type City } from './geography';
import { dateReference } from './dates';

type Activity = { topic: string; test: RegExp; kinds: string[]; idea: string; seated: string };
const activities: Activity[] = [
  { topic: 'pottery', test: /\b(?:pottery|ceramics?|clay modelling|clay modeling)\b/i, kinds: [],
    idea: 'Bring some air-dry clay and shape a small keepsake for each other. Swap pieces and tell the story behind each one.',
    seated: 'At a public table where crafts are allowed, try shaping a tiny bowl from air-dry clay. Swap pieces halfway and finish each other’s design.' },
  { topic: 'cycling', test: /\b(?:cycling|biking|bike ride)\b/i, kinds: ['PRK', 'PRMN'],
    idea: 'Choose a short cycling route together, check local bike access and pick a stop for a drink.',
    seated: 'Trace a dream cycle route together on a map and choose the first stop you would visit.' },
  { topic: 'painting', test: /\b(?:painting|watercolou?rs?)\b/i, kinds: ['GDN', 'PRK'],
    idea: 'Bring pocket watercolours and paint the same view for ten minutes. Trade pictures and compare the details you noticed.',
    seated: 'Try painting small postcards for one another at a table where art materials are allowed.' },
  { topic: 'reading', test: /\b(?:reading|books?|poetry|literature|novels?)\b/i, kinds: ['LIBR', 'GDN', 'PRK'],
    idea: 'Choose a book for each other from the title alone. Find a spot to sit and explain the choice.',
    seated: 'Bring a favourite paragraph each and read it aloud over tea. What made you save that passage?' },
  { topic: 'art', test: /\b(?:art|gallery|galleries|museums?|history)\b/i, kinds: ['MUS', 'GDN'],
    idea: 'Choose one detail each that the other person might miss. Meet again in ten minutes and compare your finds.',
    seated: 'Bring a postcard or a picture you love. Take turns sketching it from your partner’s description.' },
  { topic: 'music', test: /\b(?:music|concerts?|jazz|singing|songs?|dancing)\b/i, kinds: ['THTR', 'OPRA', 'PRMN', 'PRK'],
    idea: 'Each pick a song that reminds you of this city. Share the memory behind it before playing the song.',
    seated: 'Swap a song from a meaningful year over a drink. Tell the story first and let the other person guess the song.' },
  { topic: 'photography', test: /\b(?:photos?|photography|camera)\b/i, kinds: ['GDN', 'PRMN', 'PRK', 'BCH'],
    idea: 'Pick one colour together. Each take three photos of it, then compare the details you noticed.',
    seated: 'Each bring three photos of everyday places you love. Tell the story behind one you rarely share.' },
  { topic: 'food', test: /\b(?:food|foodies?|dinner|cooking|baking|markets?|brunch)\b/i, kinds: ['MKT'],
    idea: 'Choose one ingredient each within a shared spending limit. Invent a dish together before buying anything.',
    seated: 'Meet somewhere with a menu you can check in advance. Each pick a dish and trade a memory it brings back.' },
  { topic: 'the outdoors', test: /\b(?:hiking|trekking|outdoors?|gardening|nature|walking|running|gardens?|parks?|yoga)\b/i,
    kinds: ['GDN', 'PRK', 'PRMN', 'BCH'], idea: 'Pick a short public route with a place to pause. Each find a detail you would come back to see in another season.',
    seated: 'Bring a photo of a favourite outdoor place. Compare what you each like about it and sketch a short route for a future visit.' },
  { topic: 'cinema', test: /\b(?:cinema|films?|movies?|theatre|theater)\b/i, kinds: ['THTR', 'MUS'],
    idea: 'Imagine this as the opening scene of a film. Each invent an ending and see where your stories meet.',
    seated: 'Trade two favourite film scenes and explain which character you related to most.' },
  { topic: 'games', test: /\b(?:games?|puzzles?|chess)\b/i, kinds: ['PRK', 'GDN'],
    idea: 'Bring a short card game you can teach in five minutes. Play a round each, then decide together whether to stay.',
    seated: 'Bring a short two-player game to a quiet public table and trade who teaches the next round.' },
];
const insideTypes = new Set(['LIBR', 'MUS', 'THTR', 'OPRA']);
export function activityFor(details: string, context: ToolContext) {
  const excluded = new Set<Activity>();
  let explicit: Activity | undefined;
  // A later preference takes priority. A negative phrase removes the activity from
  // both the current request and profile fallback, including multiple exclusions.
  for (const line of details.split('\n')) {
    for (const fragment of line.split(/\b(?:but|however|with|instead,)\b/iu)) {
      const negatives = fragment.split(/\b(?:no|not|instead of|rather than|without|avoid|don['’]?t (?:like|want)|hate)\b/iu);
      const positive = negatives.shift()!;
      for (const activity of activities) {
        if (activity.test.test(positive)) { excluded.delete(activity); explicit = activity; }
        if (negatives.some(part => activity.test.test(part))) {
          excluded.add(activity);
          if (explicit === activity) explicit = undefined;
        }
      }
    }
  }
  if (explicit) return { activity: explicit, reason: 'You asked for ' + explicit.topic };
  for (const scope of ['shared', 'personal'] as const) {
    for (const text of context[scope]?.interests ?? []) {
      // A venue category can group different interests. Use a recognized name for the
      // reply, and the category only to choose the activity. Never repeat arbitrary profile text.
      const activity = activities.find(a => a.test.test(text));
      if (activity && excluded.has(activity)) continue;
      const interest = topic(text) ?? activity?.topic;
      if (!interest) continue;
      return { activity: activity ?? generic, reason: scope === 'shared'
        ? 'You both mentioned ' + interest : 'You saved ' + interest + ' as an interest' };
    }
  }
  return { activity: generic, reason: '' };
}
const generic: Activity = {
  topic: '', test: /$^/, kinds: ['GDN', 'PRMN', 'MUS', 'PRK', 'LIBR'],
  idea: 'Take turns choosing one thing you would show a friend visiting the city. Leave time to hear the story behind each choice.',
  seated: 'Pick a quiet public table. Each bring one picture of a place that feels like home and tell the other person why.',
};

export function outing(city: City, details: string, context: ToolContext, shelter: boolean, night: boolean) {
  const alcoholFree = /\b(?:no alcohol|without alcohol|alcohol[- ]free|sober|avoid alcohol|non[- ]alcoholic)\b/i.test(details);
  // “Free” in a dietary or access condition is not a spending limit.
  const budgetDetails = details.replace(/\b(?:alcohol|step|gluten|dairy|nut|smoke|sugar)[- ]free\b/gi,'');
  const limited = /\b(?:no walking|cannot walk|can['’]?t walk|wheelchair|limited mobility|step[- ]free|seated|accessible)\b/i.test(details);
  let diet = '';
  let cap = '';
  let lowCost = false;
  const constraints = /\b(?:(no longer|no|not|without|avoid|instead of|rather than|don['’]?t want|non)[ -]+(?:a )?)?(?:(vegetarian|vegan)\b|(?:under|(?:total )?budget(?: of| is|:)?|spending (?:limit|cap)(?: of| is|:)?)\s*([₹$£€]?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)(?![\w:]|[.,]\d|\s*(?:a\.?m\.?|p\.?m\.?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?|people|persons?|guests?|km|miles?|meters?|metres?|steps?|degrees?)\b)|(budget|free|cheap|cheaper|low[ -]cost|affordable)\b)/gi;
  for (const line of budgetDetails.split('\n')) {
    for (const match of line.matchAll(constraints)) {
      const [, negative, food, amount, preference] = match;
      if (food) {
        const next = food.toLowerCase();
        if (!negative) diet = next;
        else if (diet === next) diet = '';
      } else if (amount) {
        const next = amount.replace(/\s/g, '');
        if (!negative) cap = next;
        else if (cap.replace(/,/g, '') === next.replace(/,/g, '')) cap = '';
      } else if (preference) {
        lowCost = !negative;
        if (negative && preference.toLowerCase() === 'budget') cap = '';
      }
    }
  }
  lowCost = lowCost || !!cap;
  const quiet = /\b(?:quiet|calm|low[- ]key|not crowded)\b/i.test(details);
  const indoor = shelter || limited || night || /\b(?:indoors?|inside|no outdoors?|avoid the sun)\b/i.test(details);
  const anniversary = /\banniversary\b/i.test(details);
  const { activity, reason } = activityFor(details, context);
  const guide = city.country === 'IN' || city.country === 'GB' ? dateReference(city.name) : undefined;
  const kindOrder = lowCost ? ['LIBR', 'PRK', 'PRMN', 'GDN'] : quiet ? ['LIBR', 'GDN', 'MUS', 'PRK'] : activity.kinds;
  const alternatives = localPlaces(city).filter(p => kindOrder.includes(p.kind) && (!indoor || insideTypes.has(p.kind))
    && (!quiet || !['MKT', 'THTR', 'OPRA'].includes(p.kind)) && (!lowCost || !['OPRA', 'THTR', 'AMUS'].includes(p.kind)));
  alternatives.sort((a, b) => kindOrder.indexOf(a.kind) - kindOrder.indexOf(b.kind) || a.km - b.km);
  const attempt = details.match(/another (?:idea|option|one)|something else/gi)?.length ?? 0;
  const retry = attempt > 0;
  const spot = limited || night ? undefined : alternatives[attempt];
  const useGuide = guide && !retry && !indoor && !quiet && !lowCost && !activity.topic && !anniversary;
  const where = useGuide ? guide.name : spot?.name;
  const source = useGuide ? guide.url : spot ? 'https://www.geonames.org/' + spot.id : '';
  const setting = (quiet ? 'quiet ' : '') + (indoor ? 'indoor ' : '') + 'public spot';
  const plan = useGuide ? guide.idea : anniversary ? 'Each bring a photo from your first year together and one wish for the next. Trade stories before opening the wishes.'
    : retry && !spot ? 'Try a different format. Each pick a ' + (activity.topic || city.name) + ' memory and bring one clue. Take turns telling the story behind it.'
    : indoor || !spot ? activity.seated : activity.idea;
  const pace = /\b(?:short|quick|first date|30 min)/i.test(details) ? '30 minutes' : '45 minutes';
  const lead = (reason ? reason + '. ' : '') + (shelter ? 'I’d stay indoors given the forecast. ' : night ? 'It’s late locally, so I’d plan an indoor meeting. ' : '');
  const destination = where ? 'Consider ' + where + ' for ' + pace + '. ' : ('Choose ' + (indoor && !quiet ? 'an ' : 'a ')) + setting + ' in ' + city.name + ' for ' + pace + '. ';
  const check = limited ? 'Confirm step-free access, seating and facilities directly before choosing a venue.'
    : where ? 'Check public access, hours and admission before going.' : 'I don’t have a verified stop for these preferences.';
  const food = diet ? ' Each choose a ' + diet + ' snack for the other and share the story behind your choice. Confirm ingredients and availability before ordering.' : '';
  const drinks = alcoholFree ? ' Keep it alcohol-free. Bring tea or choose a café and check the drinks list together.' : '';
  const cost = drinks + food + (cap ? ' Keep the total under ' + cap + '. Verify the full cost, including travel, food and any fees, before committing.'
    : lowCost ? ' Agree on a spending cap first and check for any fees.' : '');
  const invitation = '“Would you be up for ' + (where ? 'meeting at ' + where : 'a short date in ' + city.name) + '? We could keep it to ' + pace + '.”';
  return [lead + destination + plan, check + cost + (source ? ' ' + source : ''), invitation].join('\n\n');
}
