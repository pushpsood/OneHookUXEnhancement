"""Rebuild the offline geography snapshot from the GeoNames data dump (CC BY 4.0).
Run outside the release build. See data/README.md for sources and verification.
"""
from collections import Counter
from pathlib import Path
import gzip
import hashlib
import json
import sys
import zipfile

source = Path(sys.argv[1])
out = Path(__file__).resolve().parents[1] / 'data'
types = {'GDN', 'LIBR', 'MUS', 'PRK', 'PRMN', 'THTR', 'MKT', 'OPRA', 'BCH', 'ZOO', 'AMUS'}
counts = Counter()
archive = out / 'geography.tsv.gz'
files = ['admin1CodesASCII.txt', 'countryInfo.txt', 'cities500.zip', 'allCountries.zip']

def write(handle, *values):
    handle.write(('\t'.join(values) + '\n').encode())
    counts[values[0]] += 1

with gzip.GzipFile(str(archive) + '.partial', 'wb', mtime=0, compresslevel=6) as output:
    divisions = {}
    for line in (source / files[0]).read_text(encoding='utf8').splitlines():
        key, name, ascii_name, gid = line.split('\t')
        divisions[gid.encode()] = ('region', key, name, ascii_name)
    for line in (source / files[1]).read_text(encoding='utf8').splitlines():
        if line and not line.startswith('#'):
            iso, iso3, _, _, country, *_ = line.split('\t')
            divisions[line.split('\t')[16].encode()] = ('country', iso, country, iso3)
    with zipfile.ZipFile(source / files[2]) as cities, cities.open('cities500.txt') as data:
        for row in data:
            id, name, ascii_name, aliases, lat, lon, _, kind, cc, _, region, _, _, _, pop, _, _, tz, _ = row.decode().rstrip('\n').split('\t')
            if tz and cc and kind not in {'PPLH', 'PPLQ', 'PPLW'}:
                write(output, 'city', id, name, ascii_name, aliases, cc, region, lat, lon, pop, tz)
    keep = {key.encode() for key in types}
    with zipfile.ZipFile(source / files[3]) as all_places, all_places.open('allCountries.txt') as data:
        for row in data:
            fields = row.split(b'\t', 9)
            if fields[0] in divisions:
                write(output, *divisions.pop(fields[0]), fields[3].decode())
            if fields[7] in keep and fields[8]:
                id, name, _, _, lat, lon, _, kind, cc = (x.decode() for x in fields[:9])
                if len(name) <= 90 and '://' not in name and not any(s in name.lower() for s in ['(historical)', '(abandoned)', 'private', 'closed permanently']):
                    write(output, 'place', id, name, kind, cc, lat, lon)
    for entry in divisions.values():
        write(output, *entry, '')
if counts['city'] < 180000 or counts['place'] < 10000:
    raise ValueError('Unexpected data loss')
Path(str(archive) + '.partial').replace(archive)
def digest(file):
    with file.open('rb') as stream:
        h = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(chunk)
        return h.hexdigest()
manifest = {'rows': dict(counts), 'sha256': {name: digest(source / name) for name in files}, 'snapshot': digest(archive)}
(out / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
print(counts)
