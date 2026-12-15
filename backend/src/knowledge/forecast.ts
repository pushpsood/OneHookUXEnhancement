import { dateReference } from './dates';

// The only keys that can cross the public data boundary. City centres are
// constants. Never derive a request from device coordinates or profile fields.
const locations = {
  Delhi: '28.6139&lon=77.209', Mumbai: '19.076&lon=72.8777', Bengaluru: '12.9716&lon=77.5946',
  Hyderabad: '17.385&lon=78.4867', London: '51.5072&lon=-0.1276', Chennai: '13.0827&lon=80.2707',
  Pune: '18.5204&lon=73.8567', Kolkata: '22.5726&lon=88.3639', Jaipur: '26.9124&lon=75.7873',
  'New York': '40.7128&lon=-74.006', Singapore: '1.3521&lon=103.8198', Dubai: '25.2048&lon=55.2708',
};
type City = keyof typeof locations;
const zones: Partial<Record<City, string>> = {
  London: 'Europe/London', 'New York': 'America/New_York', Dubai: 'Asia/Dubai', Singapore: 'Asia/Singapore',
};
const hour = 3600000;
const endpoint = 'https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=';
type Reader = (city: City) => Promise<Response>;

export async function requestCity(city: City, transport: typeof fetch = fetch) {
  if (!Object.hasOwn(locations, city)) throw new Error('Unsupported city');
  return transport(endpoint + locations[city], {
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
  for (const item of timeseries.slice(0, 24)) {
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

export class CityForecast {
  private cache = new Map<City, { until: number; result: Promise<Forecast | undefined> }>();
  constructor(private readonly load: Reader = requestCity, private readonly now = Date.now) {}

  private current(city: City) {
    const cached = this.cache.get(city);
    if (cached && this.now() < cached.until) return cached.result;
    const result = this.load(city).then(read).catch(() => undefined);
    const item = { until: Infinity, result };
    this.cache.set(city, item);
    void result.then(report => {
      item.until = Math.max(this.now() + 60000, report?.expires || 0);
    });
    return result;
  }

  async answer(question: string) {
    const request = /^(?:(?:(?:what(?: is|['’]s) (?:the )?)?(?:weather|forecast)(?: like)? in (.+?)(?: (?:right )?now)?)|(?:plan (?:a |our )?date in (.+?) (?:right )?now))[.?!]?$/i.exec(question.trim());
    if (!request) return;
    const target = (request[1] ?? request[2])!.toLowerCase().replace(/^new delhi$/, 'delhi').replace(/^bangalore$/, 'bengaluru');
    const city = (Object.keys(locations) as City[]).find(key => key.toLowerCase() === target);
    if (!city) return;
    const report = await this.current(city);
    const now = this.now();
    const slot = report?.hours.find(h => h.at <= now && now < h.at + hour);
    const inside = 'Try an indoor café date. Each pick a favourite song and share the story behind it.';
    if (!slot || !report || !(report.updated <= now + 60000 && now - report.updated <= 9 * hour)) {
      return 'I couldn’t verify the current forecast for ' + city + '. ' + (request[2] ? inside : 'Please check a local weather service.');
    }
    const time = new Intl.DateTimeFormat('en-GB', { timeZone: zones[city] ?? 'Asia/Kolkata',
      day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    const reference = dateReference(city);
    const idea = slot.rain >= 0.5 || slot.degrees >= 32 || slot.degrees < 8 ? inside
      : reference ? reference.name + ' — ' + reference.idea + ' Check access and hours. ' + reference.url
        : 'Consider a short walk in a public park and swap stories about your favourite places.';
    return city + ' · Hourly forecast from ' + time.format(slot.at) + ' local time. ' + Math.round(slot.degrees)
      + '°C and ' + slot.rain + ' mm of precipitation forecast over the hour.'
      + (request[2] ? '\n\n' + idea : '') + '\n\nAdapted from MET Norway · updated ' + time.format(report.updated)
      + ' local time\n' + endpoint + locations[city] + '\nCC BY 4.0 · https://creativecommons.org/licenses/by/4.0/';
  }
}
