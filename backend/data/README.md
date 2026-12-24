# Geography snapshot

GeoNames data, downloaded 15 December 2026 from the [GeoNames export](https://www.geonames.org/export/) and adapted under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The [source definitions](https://download.geonames.org/export/dump/readme.txt) describe the population threshold, administrative exceptions and alternate names. [Feature codes](https://www.geonames.org/export/codes.html) describe the venue categories.

## What ships with the API

The [manifest](manifest.json) records the checksums and row counts for the committed `geography.tsv.gz`. This snapshot contains **237,748 populated places**, 3,865 administrative regions, 252 country or territory records and 138,261 selected landmarks. Counts describe this snapshot only.

The [index builder](../scripts/index-geography.mjs) verifies the compressed file’s SHA-256 and the row count for every record type. It creates `dist/data/geography.db` during `npm run build`. Both the deployed API and the [isolated feedback replay](../../automation/review/reproduce.sh) can use the index offline. The replay builds the database from the base revision and reuses it on the candidate.

## From a typed city to a date plan

1. [City lookup](../src/knowledge/geography.ts) accepts a typed name, alternate names and comma-separated qualifiers such as `Pune, Maharashtra, India`. Ambiguous or partial names can return up to four options. If none fits, ask for a region, country or nearby town. The member can type a correction.
2. [Date planning](../src/knowledge/outings.ts) considers the current request, exclusions and available shared or personal interests. An explicit request such as pottery can override a saved interest. A venue category can guide a suggestion while the reply retains the specific recognized interest. The local lookup searches nearby places within 8 km by default.
3. [Weather lookup](../src/knowledge/forecast.ts) is separate from the snapshot. For a timed plan or forecast it sends only the resolved city centre coordinates rounded to four decimal places to MET Norway. It checks the city’s time zone and the requested hour. A missing, malformed or stale forecast leaves that hour unverified. A landmark entry cannot establish accessibility, cost, opening hours or availability.

### City, time and forecast decisions

The [planner](../src/knowledge/forecast.ts) uses the current question and recent turns. The lookup and planning steps work locally. Only weather or a timed request needs a forecast.

```mermaid
flowchart TD
  accTitle: Resolve a city and decide whether to use a forecast
  Input[Typed place and prior details] --> Lookup[Resolve names in SQLite]
  Lookup -->|Missing or unknown| Ask[Ask for a city or region]
  Lookup -->|Ambiguous| Choices[Offer choices or accept a correction]
  Lookup -->|Resolved| Clock[Resolve time in the city zone]
  Clock -->|Invalid| When[Ask for an upcoming local time]
  Clock -->|Untimed date| Plan[Choose an activity and nearby options]
  Clock -->|Weather or timed plan| Forecast[Look up the requested hour]
  Forecast -->|Fresh hour| Verified[Use temperature and precipitation]
  Forecast -->|Unavailable| Gap[Say the hour is unverified]
  Verified --> Kind[Use request type]
  Gap --> Kind
  Kind -->|Timed date| Plan
  Kind -->|Weather only| Reply[Reply with sources]
  Plan --> Reply
```

For a timed date, the planner also chooses an activity. It can suggest shelter when the verified forecast indicates rain, heat or cold. The time of day can affect the plan even if weather is unavailable. A weather-only question skips venue planning.

### Forecast cache and outages

```mermaid
sequenceDiagram
  accTitle: Reusing city forecasts and handling provider limits
  autonumber
  participant Plan as Planner
  participant Cache as Process cache
  participant MET as MET Norway
  Plan->>Cache: Rounded city coordinates
  alt Valid cache entry or request in flight
    Cache-->>Plan: Reuse the shared result
  else Backoff active or start limit reached
    Cache-->>Plan: Forecast unavailable
  else New lookup
    Cache->>MET: Fetch hourly forecast
    alt Provider throttled or unavailable
      MET-->>Cache: HTTP 429 or 503
      Cache->>Cache: Set backoff using Retry-After
    else Response received
      MET-->>Cache: Report and expiry
      Cache->>Cache: Validate size and parse hours
    end
    Cache-->>Plan: Parsed forecast or unavailable
  end
  Plan->>Plan: Check report age and requested hour
```

Each process starts at most four lookups per second, stores up to 512 entries and sets a 2.4-second request timeout. A completed lookup is reused for at least one minute, longer when the provider expiry permits. A report older than nine hours or more than one minute ahead of the local clock fails the freshness check.

From `backend/` with dependencies installed and Node.js 24, run these offline checks. The forecast tests supply simulated weather responses.

```sh
npm run build
node --test dist/__tests__/forecast.test.js
```

## Refresh

1. Download `cities500.zip`, `allCountries.zip`, `countryInfo.txt` and `admin1CodesASCII.txt` from the same [daily dump](https://download.geonames.org/export/dump/) to a private scratch directory.
2. From backend run `python3 scripts/refresh-geography.py /path/to/dump`. This streams the global export, keeps populated places and selected venue categories, filters deprecated features, drops unneeded columns and writes the compressed TSV and manifest with SHA-256 checksums.
3. Check row counts and source changes. Run `npm test` with Node 24. The release build indexes names, coordinates and region codes in SQLite. A digest or count mismatch fails the build.
4. Review the snapshot and manifest together. Update the date above. The previous Git revision contains the rollback snapshot.

Refresh is an explicit data release. Do not download or parse the entire worldwide feed on a member request or at app startup. Forecast updates and data refresh have separate lifetimes.
