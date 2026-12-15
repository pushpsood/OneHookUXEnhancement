# Geography snapshot

GeoNames data, downloaded 15 December 2026 from the [GeoNames export](https://www.geonames.org/export/) and adapted under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The [source definitions](https://download.geonames.org/export/dump/readme.txt) describe the population threshold, administrative exceptions and alternate names. [Feature codes](https://www.geonames.org/export/codes.html) describe the venue categories.

The application uses a read-only local index. Build and runtime require no access to the download site. Only a resolved city centre goes to MET Norway for a dated forecast. Coordinates are rounded to four decimal places. A public landmark record cannot establish access, accessibility, cost, opening hours or availability.

## Refresh

1. Download `cities500.zip`, `allCountries.zip`, `countryInfo.txt` and `admin1CodesASCII.txt` from the same [daily dump](https://download.geonames.org/export/dump/) to a private scratch directory.
2. From backend run `python3 scripts/refresh-geography.py /path/to/dump`. This streams the global export, keeps populated places and selected venue categories, filters deprecated features, drops unneeded columns and writes the compressed TSV and manifest with SHA-256 checksums.
3. Check row counts and source changes. Run `npm test` with Node 24. The release build verifies the snapshot digest, indexes names, coordinates and region codes in SQLite and distributes only the database.
4. Review the snapshot and manifest together. Update the date above. The previous Git revision contains the rollback snapshot.

Refresh is an explicit data release. Do not download or parse the entire worldwide feed on a member request or at app startup. Forecast updates and data refresh have separate lifetimes.
