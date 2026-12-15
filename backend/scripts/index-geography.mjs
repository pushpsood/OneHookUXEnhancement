// Offline release build. Rebuild the same read-only indexes before every test and release.
import { DatabaseSync } from 'node:sqlite';
import { createReadStream, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { normalizeName } from '../dist/knowledge/geography.js';

const file = 'data/geography.tsv.gz';
const manifest = JSON.parse(readFileSync('data/manifest.json', 'utf8'));
if (manifest.snapshot !== createHash('sha256').update(readFileSync(file)).digest('hex')) throw Error('Invalid GeoNames snapshot');
mkdirSync('dist/data', { recursive: true });
const index = 'dist/data/geography.db';
rmSync(index, { force: true });
const db = new DatabaseSync(index);
db.exec('PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; BEGIN;' +
  'CREATE TABLE cities(id INTEGER PRIMARY KEY, name TEXT, country TEXT, region TEXT, lat REAL, lon REAL, pop INTEGER, zone TEXT);' +
  'CREATE TABLE names(name TEXT, id INTEGER, canonical INTEGER, PRIMARY KEY(name,id)) WITHOUT ROWID;' +
  'CREATE TABLE places(id INTEGER PRIMARY KEY, name TEXT, kind TEXT, country TEXT, lat REAL, lon REAL);' +
  'CREATE TABLE qualifiers(code TEXT, term TEXT, PRIMARY KEY(code,term)) WITHOUT ROWID;' +
  'CREATE TABLE divisions(code TEXT PRIMARY KEY, name TEXT, alias TEXT) WITHOUT ROWID;');
const insert = table => db.prepare('INSERT INTO ' + table);
const division = insert('divisions VALUES (?,?,?)');
const qualifier = db.prepare('INSERT OR IGNORE INTO qualifiers VALUES (?,?)');
const city = insert('cities VALUES (?,?,?,?,?,?,?,?)');
const alias = db.prepare('INSERT OR IGNORE INTO names VALUES (?,?,?)');
const place = insert('places VALUES (?,?,?,?,?,?)');
const counts = {};
const lines = createInterface({ input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity });
for await (const line of lines) {
  const [type, id, name, ...rest] = line.split('\t');
  counts[type] = (counts[type] || 0) + 1;
  if (type === 'city') {
    const [ascii, others, code, region, lat, lon, pop, zone] = rest;
    city.run(+id, name, code, region, +lat, +lon, +pop, zone);
    const seen = new Set();
    for (const value of [name, ascii, ...others.split(',')]) {
      const key = normalizeName(value);
      if (key && key.length <= 90 && !seen.has(key)) {
        alias.run(key, +id, Number(value === name || value === ascii));
        seen.add(key);
      }
    }
  } else if (type === 'place') {
    const [kind, code, lat, lon] = rest;
    place.run(+id, name, kind, code, +lat, +lon);
  } else {
    division.run(id, name, rest[0]);
    for (const word of (rest[1] || '').split(',')) {
      const key = normalizeName(word);
      if (key.length >= 2 && key.length <= 90) qualifier.run(id, key);
    }
  }
}
if (JSON.stringify(counts) !== JSON.stringify(manifest.rows)) throw Error('Incomplete GeoNames snapshot');
db.exec('CREATE INDEX nearby ON places(country,lat,lon); COMMIT; PRAGMA optimize;');
db.close();
console.log('Indexed GeoNames', counts);
