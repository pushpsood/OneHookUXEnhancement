import { observed, execution } from '../feedback/execution';
import { span, recordStatus } from '../telemetry';
import type { ToolContext } from '../agent/capabilities';
import type { ChatSessionMessage } from '../plaintextChatSessionStore';
import { planningRequest } from './dateIntent';
import { label, type City } from './geography';
import { activityFor, outing } from './outings';

const hour = 3600000;
const endpoint = 'https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=';
type Reader = (city: City) => Promise<Response>;
function coordinates(city: City) {
  if (!Number.isFinite(city.lat) || !Number.isFinite(city.lon) || Math.abs(city.lat) > 90 || Math.abs(city.lon) > 180) {
    throw Error('Invalid city centre');
  }
  return city.lat.toFixed(4) + '&lon=' + city.lon.toFixed(4);
}

export async function requestCity(city: City, transport: typeof fetch = fetch) {
  return transport(endpoint + coordinates(city), {
    headers: { 'User-Agent': 'MrOneHook/1.0 https://onehook.club/', Accept: 'application/json' },
    redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(2400),
  });
}

interface Hour { at: number; degrees: number; rain: number }
interface Forecast { updated: number; hours: Hour[]; expires: number }
const fields = (v: unknown): Record<string, unknown> => v && typeof v === 'object' ? v as Record<string, unknown> : {};
const timestamp = (value: unknown) => typeof value === 'string' ? Date.parse(value) : NaN;
function parse(data: unknown, expires: number): Forecast {
  const { meta, timeseries } = fields(fields(data).properties);
  const units = fields(fields(meta).units);
  if (units.air_temperature !== 'celsius' || units.precipitation_amount !== 'mm' || !Array.isArray(timeseries)) {
    throw new Error('Invalid forecast');
  }
  const hours: Hour[] = [];
  for (const item of timeseries.slice(0, 52)) {
    const at = timestamp(fields(item).time);
    const row = fields(fields(item).data);
    const degrees = fields(fields(row.instant).details).air_temperature;
    const rain = fields(fields(row.next_1_hours).details).precipitation_amount;
    if (typeof degrees === 'number' && degrees >= -90 && degrees <= 65 && typeof rain === 'number' && rain >= 0 && rain < 500) {
      hours.push({ at, degrees, rain });
    }
  }
  return { updated: timestamp(fields(meta).updated_at), hours, expires };
}

async function read(response: Response) {
  if (!response.ok || !response.body || !response.headers.get('content-type')?.includes('application/json')) {
    await response.body?.cancel();
    throw new Error('Forecast unavailable');
  }
  const reader = response.body.getReader();
  const bytes = new Uint8Array(192 * 1024);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes.set(value, length);
      length += value.length;
    }
    return parse(JSON.parse(new TextDecoder().decode(bytes.subarray(0, length))), timestamp(response.headers.get('expires')));
  } finally {
    await reader.cancel().catch(() => {});
  }
}

// Select hourly samples by local calendar, including half-hour zones and DST transitions.
function target(details: string, zone: string, now: number) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const local = (epoch: number) => {
    const values = Object.fromEntries(parts.formatToParts(epoch).map(p => [p.type, Number(p.value)]));
    return Date.UTC(values.year!, values.month! - 1, values.day!, values.hour!, values.minute!);
  };
  const current = local(now);
  const when = details.toLowerCase().match(/\b(?:today|tonight|tomorrow|now)\b/g)?.at(-1);
  const at = [...details.matchAll(/\bat (\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/gi)].at(-1);
  const period = details.toLowerCase().match(/\b(?:morning|afternoon|evening|night|tonight)\b/g)?.at(-1);
  if (!at && !period && (!when || when === 'now' || when === 'today')) return { epoch: now, localHour: new Date(current).getUTCHours() };
  const h = at ? Number(at[1]) : period === 'morning' ? 10 : period === 'afternoon' ? 15 : period ? 19 : 12;
  const minutes = Number(at?.[2] ?? 0);
  if (h > 23 || minutes > 59 || (at?.[3] && (h > 12 || h < 1))) return;
  const localHour = at?.[3] ? h % 12 + (at[3].toLowerCase() === 'pm' ? 12 : 0) : h;
  const day = 24 * hour;
  const expected = current - (current % day) + (when === 'tomorrow' ? day : 0) + localHour * hour + minutes * 60000;
  let epoch = now + expected - current;
  epoch += expected - local(epoch);
  if (local(epoch) !== expected || epoch < now - 60000) return;
  return { epoch, localHour };
}

export class CityForecast {
  private cache = new Map<string, { until: number; result: Promise<Forecast | undefined> }>();
  private starts: number[] = [];
  private backoff = 0;
  constructor(private readonly load: Reader = requestCity, private readonly now = Date.now) {}

  private current(city: City) {
    const key = coordinates(city);
    const cached = this.cache.get(key);
    const now = this.now();
    if (cached && now < cached.until) return cached.result;
    this.starts = this.starts.filter(value => value > now - 1000);
    // Cap outbound traffic and memory per worker. A saturated provider degrades the forecast alone.
    if (this.backoff > now || this.starts.length >= 4) return;
    this.starts.push(now);
    if (this.cache.size >= 512) this.cache.delete(this.cache.keys().next().value!);
    const result = span('forecast.fetch', () => this.load(city).then(response => {
      recordStatus(response.status);
      if (response.status === 429 || response.status === 503) {
        const delay = response.headers.get('retry-after');
        this.backoff = Math.max(this.backoff, this.now() + 60000,
          (delay && /^\d+$/.test(delay) ? this.now() + +delay * 1000 : timestamp(delay)) || 0);
      }
      return read(response);
    })).catch(() => undefined);
    const item = { until: Infinity, result };
    this.cache.set(key, item);
    void result.then(report => { item.until = Math.max(this.now() + 60000, report?.expires || 0); });
    return result;
  }

  async plan(context: ToolContext, history: ChatSessionMessage[]) {
    const request = planningRequest(context.question, history);
    if (!request) return;
    const { kind, turns, details } = request;
    if (!request.city) {
      const preference = kind === 'date' ? activityFor(details, context) : undefined;
      const lead = preference?.reason ? preference.reason + '. ' : '';
      return { turns, reply: lead + 'Which city or town should I use? You can include the region, time and anything you want to avoid.' };
    }
    if ('options' in request.city) {
      const choices = request.city.options;
      return { turns, reply: choices.length ? 'Which place did you mean? Reply with the city and region.\n\n' + choices.join('\n') :
        'I couldn’t identify that location. Try a city or town with its region and country, or a nearby larger town. I haven’t checked a forecast.' };
    }
    const city = request.city.city;
    // A weekend is a range, not an hourly forecast. Keep it until the member
    // chooses a different day, even when a later turn only changes the venue.
    const day = details.toLowerCase().match(/\b(?:(?:this|next) weekend|today|tonight|tomorrow|now|this (?:morning|afternoon|evening))\b/g)?.at(-1);
    const weekend = day?.endsWith('weekend') ? day : undefined;
    if (weekend && kind === 'weather')
      return { turns, reply: 'For ' + city.name + ' ' + weekend + ', which day and local time should I check?' };
    const moment = target(weekend ? '' : details, city.zone, this.now());
    if (!moment) return { turns, reply: 'What upcoming local time in ' + city.name + ' should I use? Try “tomorrow at 6 pm”.' };
    const timed = !weekend && (kind === 'weather' || /\b(?:now|tonight|today|tomorrow|at \d|this evening|this morning|this afternoon)\b/i.test(details));
    const report = timed ? await this.current(city) : undefined;
    const slot = report?.hours.find(h => h.at <= moment.epoch && moment.epoch < h.at + hour);
    const fresh = slot && report && report.updated <= this.now() + 60000 && this.now() - report.updated <= 9 * hour;
    if (timed) observed('forecast', fresh ? 'verified' : 'unavailable');
    const trace = execution();
    if (trace && fresh) trace.forecast = {localHour:moment.localHour, rainMm:slot.rain, degreesC:slot.degrees};
    const time = new Intl.DateTimeFormat('en-GB', { timeZone: city.zone,
      day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    const sky = fresh ? 'Hourly forecast from ' + time.format(slot.at) + ' local time. ' + Math.round(slot.degrees)
      + '°C and ' + slot.rain + ' mm of precipitation forecast over the hour.'
      : timed ? 'I couldn’t verify the forecast for that hour.' : '';
    const night = timed && (moment.localHour >= 21 || moment.localHour < 6);
    const shelter = !!fresh && (slot.rain >= 0.5 || slot.degrees >= 32 || slot.degrees < 8);
    const plan = kind === 'date' ? outing(city, details, context, shelter, night) : '';
    // The request URL contains coordinates. Cite the public product page so
    // neither location parameters nor arbitrary query strings enter chat.
    const credit = 'GeoNames · https://www.geonames.org/' + city.id +
      (fresh ? '\nAdapted from MET Norway · updated ' + time.format(report.updated) + ' local time\nhttps://api.met.no/weatherapi/locationforecast/2.0/documentation' : '') +
      '\nCC BY 4.0 · https://creativecommons.org/licenses/by/4.0/';
    return { turns, reply: [[label(city), weekend, sky].filter(Boolean).join(' · '), plan, credit].filter(Boolean).join('\n\n') };
  }

  async answer(question: string) {
    return (await this.plan({ question, shared: undefined }, []))?.reply;
  }
}
