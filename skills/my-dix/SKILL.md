---
name: my-dix
description: Answer questions about disaster impacts (deaths, missing, injured, affected, displaced people, damaged and destroyed houses, crops, roads and other assets, economic loss, Disaster Severity Index) by country, admin unit, hazard and period, with the OSSO DIX MCP servers my-dix-damages, my-dix-geography, my-dix-references and my-dix-reports (dix.osso.org.co). Use it whenever a question is about recorded disasters or hazards (floods, landslides, earthquakes, droughts, epidemics...), their trends, per-capita or Sendai Framework rates (A-1, B-1), comparisons between places or periods, or reference data such as population, GDP or land cover used to normalise them - even if the user does not name DIX or the servers.
---

# OSSO DIX: disaster impact data

DIX holds national disaster loss databases (DesInventar and other sources, about 1.1 million
records in 89 regions) classified by the UNDRR-ISC Hazard Information Profiles (HIPs). Four
read-only MCP servers expose it:

| Server | What it answers |
| --- | --- |
| `my-dix-geography` | regions, admin levels, admin units (`geo_id`), place search, point lookup |
| `my-dix-damages` | records, hazards (HIPs), totals and breakdowns (`analyze`, `summarize_impacts`) |
| `my-dix-hazards` | hazardous events (GDACS and entered by hand): HIP, period, source, severity, countries, footprint |
| `my-dix-references` | population, economy, vulnerability, land cover, rainfall... per admin unit and year |
| `my-dix-reports` | trends, Sendai A-1/B-1 rates, per-capita rates (`run_analysis`), formula functions, reports |

Tool descriptions explain each parameter; this skill is about choosing the calls and reading the
numbers correctly. Field ids and indicator codes are in `references/ids.md`.

## Workflow

1. **Region.** Every call takes `reg_id` (ISO3: `COL`, `ETH`, `LAO`...). Always pass it: a call
   without it silently uses the server's default region (Colombia). `list_regions` (geography)
   lists the regions with geography; a region with no records returns empty results, not an error.
2. **Place** (if the question names one): `search_geography(query, reg_id)` -> `geo_id`.
   Take the match with the right `level` and `fullname` (a name like "Antioquia" also matches
   municipalities such as "Santafé de Antioquia"). A `geo_id` filter includes all its sub-units.
3. **Hazard** (if named): `search_hips(query)` -> `id` (`hips210_...`). Pick the level that matches
   the question: a hazard filter includes everything below it, so for "floods" use the cluster
   **Water-related** `hips210_1072` (all flood types), not one specific flood type. `get_hip` shows
   a hazard's path and children when unsure. Search in English (the catalogue's own names); `lang`
   (below) only changes the names returned.
4. **Totals**: `analyze` (see below) or `summarize_impacts` for a quick overview.
5. **Rates and trends**: `run_analysis` on my-dix-reports (always with an explicit `population_ref`).
6. **Answer** with the scope stated (see "Presenting results").

## analyze: the main tool

`analyze(target, reg_id, ...)` returns `{total_count, columns, rows:[{parts, value, ids}]}`,
largest first, `limit` 50 by default (`offset` pages; `total_count` says how many groups exist).

Group by any mix of:
- `hazard_level`: 1 Type (e.g. Meteorological and Hydrological), 2 Cluster (Water-related),
  3 Specific Hazard (Flash Flooding);
- `geo_level`: 0 country, 1 first admin level, 2 second... (`analysis_options(reg_id)` names them,
  e.g. COL: 1 Department, 2 Municipality);
- `temporal_bucket`: `year`, `year_month`, `year_pentad` (`2015-P14`: 72 pentads a year, six a month -
  days 1-5 ... 26-end - as CHIRPS rainfall), `year_month_day`, `decade`, `quinquennium`; seasonal buckets `monthly`,
  `quarterly`, `pentad`, `day_of_year` pool all years (e.g. which month has most floods).

With none of them it groups by the smallest admin unit. Filters: `hips_ids`, `geo_ids` (lists, with
descendants), `date_from` / `date_to` (`YYYY-MM-DD`).

Targets and what `value` means:

| target | value | notes |
| --- | --- | --- |
| `human` | people | **Pass `humaneff_ids`** for one indicator (deaths `a2a_tot`). Without it, value adds every headline effect together (deaths + injured + affected + evacuated...): rarely what a question means. |
| `assets` | units of one asset | needs `asset_ids` (one asset, e.g. houses `C4`) and `metric`: `damaged`, `destroyed`, `damaged_destroyed` (the two added up), `economic`, or `total` (the source's own total column, often empty: a row with no `value` means none recorded; prefer `damaged` and `destroyed`) |
| `economic` | loss in `currency` | `usd` (default) or `lcu` (local currency, one region only) |
| `records` | number of records | a record is one event in one place, not one disaster: a flood across 30 municipalities is ~30 records |
| `sectors` | days of service disruption | |
| `dsi` | Disaster Severity Index, 0-1 | **relative to the groups in the same answer** (1 = worst of them); compare DSI only within one call |

## Recipes

**Impact of a hazard in a place and period** ("deaths from floods in Antioquia since 2010"):
```
search_geography("Antioquia", reg_id="COL")            -> 0004600001 (level 1)
search_hips("flood")                                   -> cluster Water-related hips210_1072
analyze(target="human", humaneff_ids=["a2a_tot"], reg_id="COL", geo_ids=["0004600001"],
        hips_ids=["hips210_1072"], date_from="2010-01-01", hazard_level=3)
   -> Flash Flooding 196, Flooding 50 (sum the rows for the total: 246)
```

**Ranking places**: `analyze(target="human", humaneff_ids=["a2a_tot"], reg_id="COL", geo_level=1, limit=10)`.

**Time series**: add `temporal_bucket="year"` (rows come largest first: sort by `parts` for a series).

**Several indicators at once**: `summarize_impacts(group_by="year"|"hazard"|"geography", reg_id, year_from, year_to, hip_id, geo_id, level)`
gives records, deaths, missing, injured, directly/indirectly affected, displaced, assets destroyed/damaged and
`economic_usd` per group in one call (hazard groups at `level` 1 by default).

**Trend**: `run_analysis(method="impact_trend", params={metric:"deaths", reg_id, year_from, year_to, hip_id, geo_id})`
-> yearly series plus an OLS slope and r². Read r²: a slope with r² near 0 is no trend.

**Per-capita and Sendai rates** - population first:
1. `references_with_data(reg_id, geo_ids=[...], year_from, year_to)` and pick a population reference
   covering the place and years: `worldpop_population` (2015-2030, admin levels 1-2, most countries),
   `codps_population` (OCHA COD-PS), `rpop_dane` (Colombia, municipalities only), `unpop_population`
   (UN WPP, national).
2. `run_analysis(method="sendai_rates", params={reg_id, year_from, year_to, geo_id, hip_id, population_ref:"worldpop_population"})`
   -> A-1 (deaths + missing) and B-1 (directly affected) per 100,000 by year.
   `run_analysis(method="normalized_by_unit", params={reg_id, metric:"deaths", level:1, year_from, year_to, population_ref:"worldpop_population"})`
   -> per 100,000 for every unit of a level.
   **Always pass `population_ref`**: the default (`population`) does not exist, and the answer then has
   counts but no population and no rates.

**A reference value**: `get_reference_value(ref_id, geo_id, year)` finds the place or its nearest
*ancestor* with data and the nearest year (`geo_match`, `year_match` say which). It does not add up
sub-units: for a reference stored only at a lower level (e.g. `rpop_dane`, municipalities), use
`aggregate_reference(ref_id, year, level=1, reg_id)`, which sums the children. `null` = no data.

**Individual records**: `list_records(reg_id, geo_id, hip_id, year_from, year_to, limit)` (newest first,
`total` = how many), then `get_record(rec_uuid)` for one record's damages and effects.

**Hazardous events** (`my-dix-hazards`: GDACS earthquakes, cyclones, floods, volcanoes, droughts, wildfires,
and events entered by hand): `list_hazard_events(reg_id, country, hip_id, date_from, date_to, severity)`, then
`get_hazard_event(event_id)`; these are hazard events, not losses. Severity is yellow / orange / red (GDACS
alert levels Green / Orange / Red); an event may give only its year (date_from..date_to then cover the year).

**Cascades between hazards**: `hips_network` (causal links of the HIPs catalogue) and `get_hip(...).related`.

## Reading the numbers

- **Headline totals do not double count.** Deaths, missing and injured are at least the sum of
  their sex or age breakdowns; never add `*_male`, `*_female`, `*_children`... to a total.
  "Living in destroyed / damaged dwellings" (`b4_tot`, `b3_tot`) and "livelihoods affected" (`b5_tot`)
  only count what exceeds the directly / indirectly affected they overlap with.
- **Coverage differs by region and period.** Sources start in different years, some regions record
  only certain hazards, and recent years may be incomplete. Before comparing countries or decades,
  check what exists (`summarize_impacts(group_by="year")`) and say so when coverage explains a difference.
- **Missing is not zero.** Many records hold only some indicators (often no economic loss); a total
  of 0 economic loss usually means "not recorded". Zero rows are left out of answers.
- **Dates may be approximate.** A record with only a year or month gets a mid-period date
  (missing month -> June, missing day -> 15th; no valid year -> 1900); monthly or daily patterns
  from such data are rough, and a 1900 spike is undated records, not a disaster.
- **"hazard not specified" / "location not specified"** groups hold records without that information;
  report them rather than dropping them silently.
- **Region-specific fields** (asset ids like `COL=...`) carry the source's own names and language.
- Large regions (Colombia, ~290,000 records) take a few seconds per call; filters make calls faster.

## Presenting results

- State the scope: region, place, hazard filter, period, indicator and the source of the data
  (disaster loss database of the region; population reference used for rates).
- Answer in the user's language. Pass `lang` (`es` for Spanish) to the my-dix-damages tools
  (`analyze`, `summarize_impacts`, `search_hips`, `get_hip`, `hips_network`, `list_records`, `get_record`,
  `list_events`, `get_event`) and to `list_references`, `references_with_data`, `describe_reference`:
  hazard, sector, asset and reference names then come translated (English where no translation
  exists; ids never change). Place names stay as recorded. Give units (people, houses, USD
  current values, hectares...).
- When `total_count` exceeds the rows returned, say the list is partial or page with `offset`.
- Rates: say per 100,000 population, which population reference and year.
- Round sensibly; DSI to two decimals and always as a relative index.

## Limits

- Read-only: the servers cannot add or correct records (that needs a token on the DIX site).
- `my-dix-reports` reports and scenarios are user-authored: cite them as such.
- Data portal for people: https://dix.osso.org.co (maps and charts of the same data).
