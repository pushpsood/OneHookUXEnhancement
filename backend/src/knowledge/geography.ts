import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { existsSync } from 'node:fs';

export type City = {
  id: number; name: string; country: string; nation: string; region: string; division: string; zone: string;
  lat: number; lon: number; pop: number; canonical: number; iso: string;
};
export type Place = { id: number; name: string; kind: string; km: number };
export type Resolution = { city: City } | { options: string[] };

export function normalizeName(text: string): string {
  // Strip Latin diacritics without dropping vowels and other significant marks in Indic scripts.
  return text.normalize('NFKD').toLowerCase().replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .normalize('NFC').replace(/[.’'ʼ-]/g, '').replace(/\s+/g, ' ').trim();
}

const fields = 'SELECT c.*, n.canonical, country.name AS nation, country.alias AS iso, coalesce(region.name,\'\') AS division ' +
  'FROM names n JOIN cities c ON c.id=n.id JOIN divisions country ON country.code=c.country ' +
  "LEFT JOIN divisions region ON region.code=c.country||'.'||c.region ";
function open() {
  const file = join(__dirname, '../data/geography.db');
  const db = new DatabaseSync(existsSync(file) ? file : join(__dirname, '../../dist/data/geography.db'), { readOnly: true });
  db.exec('PRAGMA query_only=ON; PRAGMA cache_size=-4096;');
  return {
    countryNames: (db.prepare("SELECT code, name FROM divisions WHERE instr(code, '.')=0").all() as { code: string; name: string }[])
      .filter(row => row.name.length > 3).sort((a, b) => b.name.length - a.name.length),
    qualifier: db.prepare('SELECT 1 FROM qualifiers WHERE code IN (?,?) AND term=? LIMIT 1'),
    find: db.prepare(fields + 'WHERE n.name=? ORDER BY n.canonical DESC, c.pop DESC, c.id LIMIT 256'),
    prefix: db.prepare(fields + 'WHERE n.name>=? AND n.name<? AND n.canonical=1 LIMIT 40'),
    places: db.prepare('SELECT id,name,kind,lat,lon FROM places WHERE country=? AND lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?'),
  };
}
let index: ReturnType<typeof open> | undefined;
const db = () => index ??= open();
export const label = (c: City) => [...new Set([c.name, c.division, c.nation].filter(Boolean))].join(', ');
const countryAliases: Record<string, string> = {
  uk: 'gb', england: 'gb', britain: 'gb', usa: 'us', 'united states of america': 'us', uae: 'ae',
};
function qualifies(c: City, qualifiers: string[]) {
  const keys = [c.country, c.nation, c.iso, c.division, c.region].map(normalizeName);
  return qualifiers.every(entry => keys.includes(entry) || keys.includes(countryAliases[entry] ?? '!') ||
    !!db().qualifier.get(c.country, c.country + '.' + c.region, entry));
}

export function resolveCity(input: string): Resolution {
  const none = { options: [] };
  if (input.length > 165 || !/^[\p{L}\p{M}\p{N} ,.ʻʼ'’()-]+$/u.test(input)) return none;
  const [name, ...qualifiers] = input.split(',').map(normalizeName);
  if (!name || !/\p{L}/u.test(name) || qualifiers.length > 3 || qualifiers.includes('')) return none;
  let rows = db().find.all(name) as City[];
  // Some location providers concatenate country and locality in country-first locales.
  // Require a full country name, word boundary in the original label and a matching city.
  if (!rows.length && !qualifiers.length) {
    for (const { name: nation, code } of db().countryNames) {
      if (!input.startsWith(nation) || !/^[\p{Lu}\p{Lo}]/u.test(input.slice(nation.length))) continue;
      const candidate = normalizeName(input.slice(nation.length));
      const exact = (db().find.all(candidate) as City[]).filter(c => c.country === code);
      if (exact.length) { rows = exact; break; }
    }
  }
  const matches = rows.filter(row => qualifies(row, qualifiers));
  const choices = (list: City[]) => ({ options: [...new Set(list.map(label))].slice(0, 4) });
  if (!matches.length) {
    if (name.length < 3 || qualifiers.length > 0) return none;
    const nearby = (db().prefix.all(name, name + '\uffff') as City[]).sort((a, b) => b.pop - a.pop);
    return choices(nearby);
  }
  // Treat aliases of the same urban area as one choice. Never select the largest of two
  // similarly named towns on different continents solely by sort order.
  const city = matches[0]!;
  const other = matches.find(row => row.country !== city.country || Math.abs(row.lat - city.lat) + Math.abs(row.lon - city.lon) > 0.25);
  if (other && !(label(city) === label(other) && city.pop >= 8 * other.pop) && !(city.pop > 500000 && city.pop >= 8 * other.pop) &&
    !(city.canonical && !other.canonical && city.pop > 10000 && city.pop >= other.pop)) return choices(matches);
  return { city };
}

export function localPlaces(city: City, radius = 8): Place[] {
  const dy = radius / 110;
  const scale = Math.max(0.01, Math.cos(city.lat * Math.PI / 180));
  const dx = dy / scale;
  const rows = db().places.all(city.country, city.lat - dy, city.lat + dy, city.lon - dx, city.lon + dx);
  return rows.map(row => ({
    name: String(row.name), kind: String(row.kind), id: Number(row.id),
    km: Math.hypot(Number(row.lat) - city.lat, (Number(row.lon) - city.lon) * scale) * 111.2,
  })).filter(row => row.km <= radius && !/[\p{Cc}\p{Cf}<>]|(?:university|elementary|school|hospital|cemetery|prison|military|residential|mobile home|industrial|business) (?:park|library)/iu.test(row.name))
    .sort((a, b) => a.km - b.km);
}
