<!-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
     Description: dix overview, setup, run and current status. -->

# dix - Disaster Information X, version 6

dix 6 is the consolidated DIX: the DIX_4 analytics module rebuilt as five services over one
PostgreSQL/PostGIS database, plus the analytics dashboard, the DIX_ETL middleware towards DTS/DELTA
and the data loaders. It takes over from DIX_5 (copied from it on 2026-11-27; DIX_5 is no longer
developed) and is now the main DIX project (`my-dix` database).

- **API in Rust** (root `Cargo.toml`, `api/<svc>`): each service is one binary, its own process on its
  own port, serving its REST API, its MCP server (`/mcp`, or `--stdio`), `/health` and OpenAPI docs
  (`/docs`) together. REST paths, JSON answers and MCP tools are those of the Python services they
  replace, checked case by case (`docs/RUST_PORT.md`).
- **Python** (uv workspace) keeps the DIX_ETL, the data loaders (`dix-ref-*`, `dix-dmg-*`, `dix-dsm-*`),
  the migrations (`dix-migrate`), `dix-token` and the Reference dasymetric worker. The services' former
  Python versions were retired (archived outside the repo, `..\DIX_6_archive`).
- **Browser** (`api/dash/ui`): the dashboard, served by `dix-dash`.

| Service | Binary | Port | REST | Schema | Depends on |
| --- | --- | --- | --- | --- | --- |
| Reference | `dix-ref` | 9001 | `/ref/v1` | `ref` | Geography (required) |
| Damages | `dix-dmg` | 9002 | `/dmg/v1` | `dmg` | Geography (required) |
| Reports | `dix-rpt` | 9003 | `/rpt/v1` | `rpt` (+ read-only `geo`, `ref`, `dmg`) | all optional |
| Geography | `dix-geo` | 9004 | `/geo/v1` | `geo` | none |
| Dasymetric | `dix-dsm` | 9005 | `/dsm/v1` | `dsm` (+ read-only `geo`) | none (the database and its H3 grids) |
| Hazards | `dix-haz` | 9006 | `/haz/v1` | `haz` (+ read-only HIPs in `dmg`, `geo.region`) | none |
| Dashboard | `dix-dash` | 9000 | proxies all six | - | the services (`DASH_*_URL`; Dasymetric and Hazards optional) |
| DIX_ETL | `uv run dix-etl` (CLI) | - | - | `etl` (+ writes `geo`, `dmg` directly) | the database only (no DIX service), DesInventar API, DTS/DELTA |

Architecture proposal and team decisions: the "dix - Microservices Architecture Proposal" doc.

## Licence and credits

dix is free software under the GNU General Public License, version 3 or (at your option) any
later version (GPL-3.0-or-later, see `LICENSE`). Designed by Mario Yandar.

| Part | Credits |
| --- | --- |
| Geography, Reference, Damages, Reports, Dashboard, `dix_common`, examples | Copyright OSSO Foundation 2026 |
| DIX_ETL (`services/etl`, Delta importation middleware) | Copyright UNDRR 2026 |

Every source file states its credit and licence in its first line; applied database migrations
keep their original header, because `dix-migrate` checksums them.

## Layout

```
dix/
├── Cargo.toml                # Rust workspace: the API
├── api/
│   ├── common/               # dix-common: settings, db, auth, MCP, OGC + CQL2, validation, app
│   ├── geo/ ref/ dmg/ rpt/ dsm/ haz/   # one binary each: src/queries.rs, routes, MCP tools; mcp.json, openapi.json
│   ├── dash/                 # dix-dash: proxy + static app, /instance
│   │   └── ui/               # the dashboard (index.html, css/, js/: app, map, charts, refvar, tsanalysis, ...)
│   └── ref/ui/               # the Reference module (embedded in the dashboard)
├── pyproject.toml            # uv workspace (Python 3.12+; 3.13 recommended)
├── .env.example              # copy to .env (both workspaces read it)
├── packages/dix_common/      # settings, DB pool, dix-token, dix-migrate
│   └── src/dix_common/migrations/001..026_*.sql
├── services/
│   ├── etl/src/dix_etl/      # DIX_ETL: cli.py, records.py, effects.py, hazards.py, geography.py, delta.py, dix.py, ...
│   ├── reference/src/dix_ref/    # loaders (acaps, unpop, wb360, fao, worldpop, chirps, codps), dasymetric worker
│   ├── damages/src/dix_dmg/      # loaders (rud, ungrd)
│   ├── hazards/src/dix_haz/      # GDACS importer (dix-haz-gdacs)
│   └── dasymetric/src/dix_dsm/   # grids and layers (lulc, build, regions, opera, ghsl)
├── db/                       # dix_schema.sql (empty structure), seeds/
├── docs/                     # HANDOFF.md, DATABASE.md, RUST_PORT.md, reviews/
├── skills/my-dix/            # skill for AI clients of the MCP servers
├── scripts/                  # run_all.ps1, run_all.sh, create_dix_db.ps1, make_verify_db.sh, mcp_smoke.py
├── tests/                    # unit + integration (pytest)
├── deploy/                   # server set-up (systemd, nginx)
└── Dockerfile, docker-compose.yml, docker/db.Dockerfile   # optional containers
```

## Setup (Windows, local PostgreSQL)

Requires [uv](https://docs.astral.sh/uv/), [Rust](https://rustup.rs/) (stable, edition 2024) and
PostgreSQL 16 with PostGIS (pgvector optional, for the Reports retrieval index).

```
cd C:\Users\mayan\DEVEL\DIX_6
uv sync                      # creates .venv with Python and every package (ETL, loaders, migrations)
cargo build --release        # target\release\dix-geo.exe, dix-ref, dix-dmg, dix-rpt, dix-dsm, dix-dash
copy .env.example .env       # then edit DB_*, JWT_SECRET, DIX_INSTANCE and DIX_TITLE
```

`DIX_INSTANCE` names the installation (`<instance>-dix`: database, MCP servers, JWT issuer) and
`DIX_TITLE` is the project title in the dashboard's top bar (default `DIX`); the settings menu shows
the instance and the version.

### New empty database (structure only)

`db/dix_schema.sql` holds the full dix structure - schemas `geo`, `ref`, `dmg`, `rpt`,
`dsm`, `etl`, `sys`, roles and grants - with no data and without the DIX_4 compatibility views. It
records migrations 001-022 as applied, so `dix-migrate` continues from 023. Diagrams and data
dictionary of the database: `docs/DATABASE.md`.

```
powershell -ExecutionPolicy Bypass -File scripts\create_dix_db.ps1     # creates my-dix, sets DB_NAME=my-dix in .env
uv run dix-migrate --status
```

It refuses to run if the database already exists. PostGIS is required; the snapshot builds
`rpt.rp_embeddings` with `real[]` embeddings (migration 005), so pgvector is not needed.

### Migrating an existing DIX_4 database in place

The migration moves every DIX_4 table from `public` into `geo`, `ref`, `dmg`, `rpt`,
renames `ref_functions` / `ref_func_details` to `rpt.rp_functions` / `rpt.rp_function_inputs`,
and leaves updatable views with the old names in `public`, so **DIX_4 and the DiX ETL keep
working unchanged**. Try it on a copy first:

```
createdb -U postgres -T DIX my-dix          # copy of the DIX_4 database
# set DB_NAME=my-dix in .env
uv run dix-migrate --status
uv run dix-migrate
```

| Migration | What it does |
| --- | --- |
| 001_service_schemas | Schemas, table moves, compatibility views, roles (`dix_geo`, `dix_ref`, `dix_dmg`, `dix_rpt`, `rpt_reader`) and grants, report-chain FKs with cascade, validation of old `NOT VALID` FKs (failures listed in `sys.unvalidated_constraints`) |
| 002_new_tables | `sys.api_keys`, `ref.ref_regions`, `rpt.rp_report_regions` (from the free-text `regions`), `rp_calculators`, `rp_analysis_runs`, `rp_sources`, `rp_source_cache`, `rp_ai_runs` |
| 003_embeddings | pgvector + `rpt.rp_embeddings` (skipped with a notice if pgvector is not installed) |
| 004_damages_impacts | `dmg.record_impacts` materialized view: headline impacts per record, Sendai disaggregations excluded |
| 005_reports_authoring | `rpt.rpsections."order"` (kept if DIX already has it); `rpt.rp_embeddings` without pgvector (`real[]`), optional embedding, full-text column |
| 006_records_date_statistics | Planner statistics on the cleaned event date of `dmg.records` (date-filtered analyses went from ~21 s to under 0.2 s) |
| 007_records_comments | `dmg.records.comments` (datacard comments, written by the ETL) |
| 008_etl_schema | Schema `etl` (role `dix_etl`): regions with their DTS/DELTA endpoint, DELTA ids, runs, transfer log, translation cache; filled from DIX's ETL state on an in-place migration |
| 009_hazard_events | `dmg.events`: hazardous events from external sources (GDACS) with HIP, dates, alert, severity and regions (moved to `haz` by 026) |
| 010_headline_standard_effects | Headline totals from the standard human effects only (no `<REG>=var`) |
| 011_asset_kind | `dmg.assets.kind`: physical asset or metadata, money, indicator, people, relief, response; headline totals count assets only |
| 012_headline_overlaps | Headline human totals without overlaps: deaths / missing / injured at least their breakdowns, b3/b4/b5 only above victims |
| 013_reference_series | `ref.ref_series`: sub-yearly reference values (CHIRPS pentads) |
| 014_geography_indexes | Indexes on `geo.layer_data` (units by layer and level, children) |
| 015_etl_direct_access | Role `dix_etl` may write `geo.region`, `geo.layers`, `geo.layer_data` and is a member of `dix_dmg`: DIX_ETL works on the database directly |
| 016_record_dsi | Disaster Severity Index indicators precomputed per record |
| 017_translations | `dmg.translation`, `ref.translation`: names of sectors, assets and references in other languages |
| 018_translation_hazards | HIPs names in `dmg.translation` |
| 019_dasymetric_schema | Schema `dsm` (role `dix_dsm`): land cover sources, H3 grids and their cells, weighted layers |
| 020_dsm_source_dates | Dates a dasymetric source covers (land cover year, observation window) |
| 021_etl_geo_aliases | `etl.geo_aliases`: DesInventar place codes merged into another unit keep resolving |
| 022_housekeeping | Duplicate geometry index dropped, schema comments, DIX_4's `dmg.transfer_log` dropped when empty (superseded by `etl.transfer_log`) |
| 023_users | `sys.users` and roles (administrator, analyst) |
| 024_user_passwords | Email + password sign-in, lockout, one-use reset links (`sys.user_tokens`) |
| 025_rpt_published | `rpt.rp_published`: published reports as web pages |
| 026_hazards_schema | Schemas `haz` (events) and `hfp` (footprints, moved to `haz` by 028), role `dix_haz`: the Hazards service; GDACS events and footprints moved from `dmg.events` and the `<REG>_haz` layers, which are dropped |
| 027_haz_service_role | `dix_haz` joins `dix_service` (token checks against `sys`) |
| 028_haz_one_schema | `hfp.footprints` -> `haz.footprints`, schema `hfp` dropped: Hazards owns one schema |
| 029_haz_reads_countries | Hazards reads `geo.layer_data` (repository searches by region, countries of imported footprints) |
| 032_region_access | `geo.region.access`: `public` (default) or `private` (administrators only) |

After each data import, refresh the view and statistics: `POST /dmg/v1/admin/refresh-views`
(`dix-etl` does it itself after `datacards` and `reclassify`).

## Run

The Rust binaries, from the project folder (they read `.env` there; Geography first):

```
target\release\dix-geo      # 9004
target\release\dix-ref      # 9001 (its dasymetric estimate runs the Python worker, REF_DASYMETRIC_CMD)
target\release\dix-dmg      # 9002
target\release\dix-rpt      # 9003
target\release\dix-dsm      # 9005 - optional: hexagon layers for the thematic map
target\release\dix-haz      # 9006 - hazardous events (the Hazardous events menu)
target\release\dix-dash     # 9000 - the dashboard: http://localhost:9000
```

All seven at once: `scripts\run_all.ps1` (Windows, one window each) or `scripts/run_all.sh` (logs in
`logs/`); the Dockerfile and `deploy/` (systemd) start the same binaries. To rebuild a binary that is
running, stop it first (Windows locks the .exe).

Open `http://localhost:9004/docs` (and 9001-9003, 9005, 9006) for the REST docs; `GET /health` shows
database and peer status; `GET http://localhost:9000/instance` the installation name and title.

## DIX_ETL (`dix-etl`) - Delta importation middleware

DIX_ETL 5.0.0 (Copyright UNDRR 2026, designed by Mario Yandar, licensed GPL-3.0-or-later, see `services/etl/LICENSE`)
imports DesInventar (DI.net) data into DIX **once** and uploads DIX records to DTS/DELTA. After
the import, DIX is where records are collected; DesInventar is not imported again. DIX_ETL runs
**independently of the DIX services**: it reads and writes the database directly (`DB_*` /
`DATABASE_URL`; schemas `geo` and `dmg`, SQL in `dix_etl/dix.py`) and keeps its own state in schema
`etl`, so neither Geography nor Damages has to be running and it needs no service token. Its
writes keep the checks of the service endpoints they replace (guuid = parent + 5 digits under
Geography's advisory lock, records validated against Geography, HIPs and the effect dimensions,
one transaction per record). With a login that is not a superuser, give it role `dix_etl`
(migration 015). Running services answer MCP calls from memory for `MCP_CACHE_SECONDS`, so an
import shows up there that much later.

```
uv run dix-etl --version
uv run dix-etl -c COL --register [--di-country col]                   # add a region (checked in DesInventar)
uv run dix-etl -c COL --setup URL=https://delta.example/api/,KEY=abc   # region's DTS/DELTA endpoint
uv run dix-etl -c COL -d geography        # country + admin levels (+ geometries from ETL_MAPS_DIR/<REG>.zip, in WGS84)
uv run dix-etl -c COL -d effects          # region effects (names translated with LibreTranslate)
uv run dix-etl -c COL -d hazards          # HIPs join rules for the region's hazard codes
uv run dix-etl -c COL -d datacards        # records, once: cards already in DIX are never sent again
uv run dix-etl -c COL -d reclassify [--dry-run]   # re-match records after HIPs rules change
uv run dix-etl -c COL -u geofiles [--dry-run]   # DTS geography files, zipped and uploaded (--dry-run or no DELTA URL: zip only)
uv run dix-etl -c COL -u setup            # assets to DELTA, DELTA asset and division ids
uv run dix-etl -c COL -u disrecords       # upload published records not in DELTA yet, or incomplete (--limit N)
uv run dix-etl -c COL -u resendDR         # upsert the uploaded records again (place, date, status), no sub-items
uv run dix-etl -c COL -u deleteDR | syncDR
```

A new region goes, in order: `--register`, `-d geography`, `effects`, `hazards`, `datacards`; then
`--setup URL=...,KEY=...`, `-u geofiles`, `-u setup` (always after geofiles: it reads the DELTA division
ids), `-u disrecords`. Settings (`.env`): `ETL_DI_URL` (DesInventar API), `ETL_MAPS_DIR` (DesInventar
maps zips), `ETL_REPORTS_DIR`, `ETL_WORKERS`, `LIBRETRANSLATE_URL`.

- A region must be registered first; region ids are ISO3 codes. Without `-c` every registered
  region runs. Two runs never work on the same region at once (PostgreSQL advisory lock); a run
  killed mid-way is closed as interrupted by the next one.
- **Shared DesInventar databases**: when DesInventar's level 0 lists the region's own ISO3 code (the
  Pacific database: 23 countries, 1,320 cards, served for any Pacific code), the database is split by
  country: `geography` adds only the country unit (the other countries are not admin units) and
  `datacards` takes only the cards whose `geo_cod0` is the region (the rest count as
  `other_countries`). The 21 Pacific countries with cards were imported this way on 2026-12-11 (1,311
  records; the 9 East Timor cards, coded ETM, were left out: TLS has its own database).
- `datacards` learns the hazard rules first. A card whose hazard has no HIPs rule gets the
  **Societal** type; new rules come from the English hazard name (LibreTranslate) found in the
  HIP names or keywords (best score, not the first hit); a code found only in descriptions gets
  no rule and is left for a person to map. A name with a DesInventar code prefix (Pacific
  `FL - Flood`) first takes the HIP of the exact global rule of the bare name (`=FLOOD`), then is
  scored without the prefix; the rule stored is still `REG=FL - FLOOD`. Matching: an exact own-region rule (`REG=CODE`) beats
  an exact global one (`=CODE`); a cause rule (`?EVENT>cause1,cause2`, never for a blank cause)
  classifies a card no event rule matches and refines an event matched at a more general HIP of
  the same type (an epidemic whose cause names the disease). Records keep the DesInventar code in
  `grp_info` (`event:..,cause:..,magnitude=..,label=CODE`).
- `reclassify` re-matches a region's records with the current rules (a wrong rule is removed
  with Damages `DELETE /dmg/v1/hips/{id}/join-rules?rule=`); `--dry-run` lists the moves in the run's stats
  (`etl.runs`). A record whose event is not in the DesInventar hazards list keeps its HIP. The
  2026-11-02 review is in `docs/reviews/`. An import that finished
  (all pages, no failed card) refuses to run again; an interrupted one resumes with the missing
  cards. Names and texts are kept as DesInventar has them; counts are rounded to integers.
- Uploads never send anything twice: every object DELTA accepts is recorded in `etl.delta_ids`,
  a record whose sub-items are not all in DELTA stays "incomplete" and the next run sends only
  what is missing. A date DELTA would reject (month 13, Feb 30) is sent as a safe date (year or
  year-month), the record stays published and the original goes to `legacyData.ORIGINAL_DATE`.
- `deleteDR` deletes in DELTA only the records DIX_ETL uploaded (ids in `etl.delta_ids`).
- Shapefiles: the `.prj` projection is converted to WGS84 (pyproj); a shapefile without one is
  accepted only when its coordinates are longitude/latitude. DTS GeoJSON files follow RFC 7946.
- Runs are recorded in `etl.runs`; upload reports go to `ETL_REPORTS_DIR`. Translation uses only
  a LibreTranslate server (`LIBRETRANSLATE_URL`); without it, original names are used.

## ACAPS references (`dix-ref-acaps`)

Imports ACAPS datasets (https://api.acaps.org, free account; set `ACAPS_USER` / `ACAPS_PASSWORD`
in `.env`) as Reference datasets. Every run replaces the values of the references it imports.

```
uv run dix-ref-acaps                         # all datasets (~10 min: ACAPS allows 60 requests a minute)
uv run dix-ref-acaps -d severity,access      # severity, access, events, indicators, risks
uv run dix-ref-acaps -d events --dry-run     # fetch and match, write nothing
```

| Dataset | References | Place, period |
|---|---|---|
| severity | `acaps_isi` INFORM Severity Index + category, impact, conditions, complexity, people in need | country, year |
| access | `acaps_access` Humanitarian access score + pillars P1-P3 | country, year |
| events | `acaps_access_events` number of humanitarian access events (sum) | admin 1 and country, year |
| indicators | `acaps_country_indicators` group: CPI, Gini, Rule of Law, Gender Inequality, ... | country, year (or period) |
| risks | `acaps_risks` number of risks entered, each risk in `categories` | country, year |

- Severity and access are monthly per crisis: the country's value is the crisis ACAPS flags
  `country_level` (the single crisis or the "Multiple crises in ..." aggregate), else the most
  severe one. References hold one value per year, so a year keeps its latest month (`months`)
  and the whole monthly series in `categories.monthly`.
- Places: ACAPS ISO3 -> the region's country unit; admin 1 names matched like the CSV import
  (name or code, accents ignored, one match only). Unmatched places are listed at the end.

## UN population references (`dix-ref-unpop`)

Imports the UN Population Division's World Population Prospects 2024 (the data of
https://population.un.org/dataportal) as Reference datasets per country and year. It reads the
two open WPP CSV files (medium variant; no account needed - the Data Portal API itself needs a
token), downloads them once into `.cache/unpop` and replaces the values of every reference it
imports.

```
uv run dix-ref-unpop                          # both datasets, 1950-2050 (~1 min after download)
uv run dix-ref-unpop -d ages --from 2000 --to 2030
uv run dix-ref-unpop --refresh --dry-run      # download again, match, write nothing
```

| Dataset | References | Notes |
|---|---|---|
| indicators | `unpop_population` (+ `_male`, `_female`, `unpop_pop_density`); group `unpop_indicators`: median age, growth rate, sex ratio, TFR, crude birth / death rates, births, deaths, life expectancy (both sexes, male, female), infant and under-5 mortality, net migration and its rate | counts in persons (WPP thousands x 1000), sum; rates as published, not aggregated |
| ages | `unpop_pop_0_4`, `_0_14`, `_15_64`, `_65plus`, `_80plus` (children of `unpop_population`); total, child and old-age dependency ratios | from the 5-year age groups |

- Values up to 2023 are estimates, later ones medium-variant projections (`options` of each
  reference records the split). Countries go to the region's country unit; WPP areas with no DIX
  region (ABW, PRI, TWN, ...) are listed at the end. National data only: `get_reference_value` on a
  province climbs to the country value, so use it for rates, not for provincial counts.

## World Bank economic references (`dix-ref-wb360`)

Imports 22 World Development Indicators from the World Bank Data360 API
(https://data360.worldbank.org, no key) as Reference datasets per country and year, group
`wb_economic_indicators`. Every run replaces the values of the references it imports (~2 min).

```
uv run dix-ref-wb360                          # all indicators, 1960 to this year
uv run dix-ref-wb360 -i wb_gdp_usd,PA.NUS.FCRF --from 2000
uv run dix-ref-wb360 --list                   # ref_ids and WDI codes
```

| Area | References (WDI code) |
|---|---|
| Output | `wb_gdp_usd` (NY.GDP.MKTP.CD), `wb_gdp_const_usd` (2015 US$), `wb_gdp_per_capita_usd`, `wb_gdp_per_capita_ppp`, `wb_gdp_growth`, `wb_gni_per_capita_atlas` |
| Prices | `wb_inflation_cpi`, `wb_gdp_deflator`, `wb_exchange_rate` (local currency per US$) |
| Structure | agriculture / industry / services % of GDP, gross capital formation, government expense |
| Flows | `wb_oda_received_usd`, `wb_remittances_gdp` |
| Vulnerability | `wb_poverty_international`, `wb_poverty_national`, `wb_gini`, `wb_unemployment`, `wb_agriculture_employment`, `wb_urban_population_pct` |

- US$ totals (GDP, ODA) aggregate by sum; ratios and per-capita values are not aggregated.
  Values are scaled by `UNIT_MULT`; only annual, all-population series are kept.
- Use them to normalise losses: loss / `wb_gdp_usd` (Sendai C-1 as % of GDP), local-currency
  losses / `wb_exchange_rate`. Poverty and Gini are survey years: `get_reference_value` returns the
  nearest year (`year_match: nearest`). Country level only, like the UN references.

## FAOSTAT agriculture references (`dix-ref-fao`)

Imports FAOSTAT agriculture data (https://www.fao.org/faostat) as Reference datasets per country
and year, group `fao_agriculture`: the values a damage and loss assessment needs for agriculture.
Reads the open bulk files "Production: Crops and livestock" and "Value of Agricultural
Production" (the FAOSTAT API needs a token), kept in `.cache/fao` (~65 MB); FAO's UN M49 country
codes are mapped to ISO3 with the UN WPP location list (`.cache/unpop`).

```
uv run dix-ref-fao                     # ~30 s after download
uv run dix-ref-fao --from 1990 --refresh
```

| Reference | Value |
|---|---|
| `fao_agri_production_value`, `fao_crops_production_value`, `fao_livestock_production_value` | gross production value, current US$ (sum) |
| `fao_crop_area_harvested` | ha of all primary crops; `categories` ha per crop |
| `fao_crop_value_per_ha` | crop production value / area harvested, US$ per ha; `categories` US$/ha and t/ha per crop |
| `fao_cereal_production`, `fao_cereal_yield` | cereals, t and t/ha |
| `fao_livestock_heads` | cattle, sheep, goats, camels (sum); `categories` heads per species incl. equines, chickens, pigs |
| `fao_livestock_value_per_head` | meat value per slaughtered animal, herd-weighted; `categories` per species |
| `fao_livestock_output_per_head` | livestock production value / ruminant heads, US$ per head and year |

Values per hectare and per head are derived (value of production / area or animals), not market
prices: FAOSTAT producer prices are too sparse (Ethiopia stops in 2018).

## WorldPop gridded population references (`dix-ref-worldpop`)

Imports WorldPop's gridded population (University of Southampton, https://hub.worldpop.org, no key,
CC BY 4.0) as yearly references per admin unit, at every admin level with boundaries (country and
subnational; `-l` to choose). WorldPop publishes GeoTIFFs per country and year (people per ~1 km cell,
country totals adjusted to UN WPP), cached in `.cache/worldpop`; every DIX admin unit with a boundary
gets the sum of the cells whose centre is inside it. A unit smaller than a cell gets the cell under a
point inside it, scaled by its share of the cell. Needs `rasterio` and `numpy` (Reference
dependencies); rasterio's own PROJ data is used even when `PROJ_LIB` points at PostGIS's.

```
uv run dix-ref-worldpop -c COL                       # all series, every level with boundaries
uv run dix-ref-worldpop -c COL,YEM -s r2025a --from 2020
uv run dix-ref-worldpop -c ETH -s agesex --from 2025 --to 2025 --dry-run
uv run dix-ref-worldpop -c ALL --resume                 # every region with boundaries, skip what is done
```

| Reference | Series | Value |
|---|---|---|
| `worldpop_population` | `r2025a` 2015-2030 (R2025A v1, constrained; 2025-2030 projected) | total population |
| `worldpop_population_2000` | `gp2000` 2000-2020 (Global Project, unconstrained) | total population |
| `worldpop_population_male`, `_female` | `agesex` 2015-2030 (R2025A v1) | by sex; `categories` = age pyramid (`0` under 1, `1` 1-4, `5`...`85` 5-year groups, `90` 90+) |
| `worldpop_population_0_4`, `_0_14`, `_15_64`, `_65plus`, `_80plus` | `agesex` | age groups, both sexes |
| `worldpop_women_15_49` | `agesex` | women of childbearing age |

All are sums (aggregate `sum`); age and sex references have `worldpop_population` as parent and add up
to it (COL 2020: 50,117,028 against 50,116,969). `agesex` downloads 40 grids per country and year
(male and female by age group, ~95 MB, about 4 minutes) and deletes them once summed unless
`--keep-files`. Each country and year is written as soon as it is summed; a failed country is reported and the
run goes on. Downloads run in parallel (`--workers`, default 4) and retry when WorldPop answers 503/429. `r2025a` and `gp2000` are separate references: their methods differ and they disagree
in 2015-2020 (COL 2020: 50.1 M and 50.6 M; DANE 50.4 M). A unit's value follows its own boundary, so
where DIX boundaries are incomplete the unit is short (COL: Cartagena's boundary is 20 km2, so Bolivar
is -46% against DANE; the San Andres department outline covers only Providencia). Each run replaces
the imported countries' values for the years imported.

## CHIRPS rainfall references (`dix-ref-chirps`)

Imports CHIRPS v3 rainfall (UCSB Climate Hazards Center, https://data.chc.ucsb.edu/products/CHIRPS/v3.0,
no key; Funk et al. 2026, doi:10.1038/s41597-026-07096-4): a 0.05 degree (~5.5 km) grid of mm per pentad
(days 1-5, 6-10, 11-15, 16-20, 21-25, 26-end of month; 72 a year), 1981 to near real time, satellite
blended with stations (IDEAM for Colombia). v3 because v2 stops in December 2026; pentads because CHIRPS
daily values are pentads split by ERA5 / IMERG. The Latin America subset (3.6 MB a pentad) is used when
the region fits in it, else the global grid (20 MB); grids are cached in `.cache/chirps` and deleted
once averaged unless `--keep-files`.

Values are computed only for the region's most detailed units (units with a boundary and no child with a
boundary: municipalities in Colombia), as the mean of the cells whose centre is inside the unit (a unit
smaller than a cell takes the cell under a point inside it).
- `chirps_precip_pentad` (update_frequency `pentad`): mm per unit and pentad in **`ref.ref_series`**
  (migration 013: `ref_id, geogra_id, date_ini, days, value`). Read with
  `GET /ref/v1/references/{ref_id}/periods?geo_id=&date_from=&date_to=` (MCP `get_reference_periods`):
  the place's own values, else its units' area-weighted average per period.
  In the dashboard it is offered as a Reference marked "per period" and drawn in the **Time Series only**
  (not the map or By Geography): pentads are spread over their days and regrouped into the chart's
  Temporality - added up per bucket (`options.time_aggregation = sum`; else averaged), seasonal buckets,
  decades and quinquennia averaging their years (e.g. Monthly = mean total of each calendar month).
- Per complete year, in `ref.ref_items` (aggregate `average`, parent `chirps_precip_annual`):
  `chirps_precip_annual` (total mm), `chirps_pentad_max` (wettest pentad, mm), and, once every base year
  (`--base`, default 1991-2020) is imported, `chirps_precip_anomaly` (% of the base mean),
  `chirps_wet_pentads` / `chirps_dry_pentads` (pentads above the 90th / below the 10th percentile of the
  same calendar pentad in the base years).

```
uv run dix-ref-chirps -c COL --from 2010                 # one year (~3.5 minutes, 80,568 values)
uv run dix-ref-chirps -c COL --from 1981 --to 2026       # the whole series (~2.5 hours)
uv run dix-ref-chirps -c COL --from 1981 --to 2026 --yearly-only   # recompute yearly indicators only
```

## Dasymetric estimate over footprints with land cover (`dix-ref-dasymetric`)

How much of a count known per admin unit (people, houses, crop production: any reference with
`aggre_function = sum`) lies inside a footprint that does not follow admin boundaries - a basin, a hazard
event footprint (its GeoJSON from Hazards, `GET /haz/v1/events/{id}`), a polygon drawn by the user. Each unit's value is spread over its
Sentinel-2 10 m land use / land cover (Esri / Impact Observatory / Microsoft, the product behind the
`lulc_*_ha` references) in proportion to a weight per class, then summed inside each footprint:

    estimate(t) = sum over units u touching t of value(u) * W(u n t) / W(u),   W = sum of weight(class) x pixel area

A unit with no weighted pixel falls back to its area share (`method: area`); the plain areal-weighting
estimate comes along for comparison. Numerator and denominator are read from the same grid (10 m, coarser for
big units so a unit stays under `REF_LULC_MAX_PIXELS`, default 16 M), so the pieces of a unit add up to its value.
Values are taken at the deepest admin level with data that year (or `level`).

Weights (`GET /ref/v1/dasymetric/presets`): `population` (built area 1, crops 0.05, rangeland 0.02, bare 0.01,
trees and flooded vegetation 0.005), `built`, `crops`, `agriculture` (crops 1, rangeland 0.5), `livestock`,
`forest`, `land` (areal weighting without water); or `{class: weight}` with water, trees, flooded_vegetation,
crops, built_area, bare_ground, snow_ice, rangeland. The presets are starting points to tune per country.

Land cover: by default Microsoft Planetary Computer (STAC `io-lulc-annual-v02`, Cloud-Optimized GeoTIFFs read
by window with an anonymous SAS token, no key; the nearest year with data when the year has none). Offline or for
speed set `REF_LULC_PATH` to a GeoTIFF / VRT / folder, with `{year}` when there is one per year
(e.g. `D:\lulc\{year}` holding the UTM tiles of that year).

```powershell
# REST (read scope): footprints from a layer, or a GeoJSON in the body
curl -X POST localhost:9001/ref/v1/references/worldpop_population/dasymetric -H "Content-Type: application/json" `
     -d '{"year": 2020, "reg_id": "COL", "lay_id": "COL_basins", "geo_ids": ["..."], "weights": "population"}'
# a whole layer to CSV (one row per footprint: estimate, areal estimate, hectares per class)
uv run dix-ref-dasymetric -r worldpop_population -y 2020 --reg COL --layer COL_basins -o basin_population.csv
uv run dix-ref-dasymetric -r fao_crop_area_harvested -y 2020 --geojson flood.geojson -w crops
```

MCP (`my-dix-references`): `dasymetric_estimate` (50 footprints per call; REST 200; the command has no limit).

## Dasymetric service: H3 hexagon layers from land cover (`dix-dsm`, port 9005)

The thematic map fills admin units; a municipality's deaths or affected houses are painted over its
whole area, forest and paramo included. The Dasymetric service spreads such a value over H3 hexagons
in proportion to the land cover that holds it (people and houses -> built area, crop losses -> crops),
so the map shows where inside the unit the value most likely lies. Schema `dsm` (migration 019), reads
`geo`; no other service is needed.

- **Grid** (`dsm.grids`, `dsm.grid_cells`): a land cover GeoTIFF summarised once per H3 resolution. Every
  pixel gets its hexagon and the finest admin unit painted on it (units go coarse to fine; a finer unit
  only takes pixels of its own ancestors), so a grid row is one hexagon x admin unit piece with the
  hectares of each class (water, trees, flooded_vegetation, crops, built_area, bare_ground, snow_ice,
  clouds, rangeland - the Esri / Impact Observatory Sentinel-2 10 m classes; ESA WorldCover maps onto them).
- **Layer** (`dsm.layers`): a grid plus a weight per class. Presets: `population` (built area 1, crops 0.05,
  rangeland 0.02, bare 0.01, trees and flooded vegetation 0.005), `built`, `crops`, `agriculture`,
  `livestock`, `forest`, `land` (areal weighting); or `POST /dsm/v1/layers` with `{class: weight}` (no
  raster work: weights are applied in SQL).
- **Distribution** (`POST /dsm/v1/layers/{id}/distribute`, `{values: [{geo_id, value}], mode}`): each
  value goes to the pieces whose geo_id starts with the unit's guuid (any admin level, mixed levels
  allowed), in proportion to the piece's weight; a unit with no weighted land falls back to its area
  share, a unit with no hexagon of its own to its nearest ancestor (both reported). `spread` divides counts
  (the hexagons add up to the input); `assign` gives each hexagon the weight-averaged value (indices,
  rates: the dashboard uses it for the DSI). Answer: GeoJSON hexagons + per unit how it was spread.

```powershell
# 1. an example land cover GeoTIFF over Colombia: Esri Sentinel-2 LULC from the Planetary Computer (no key),
#    resampled to 100 m, EPSG:4326, colour table, overviews - ~8 min, 21 MB (data/ is not in git)
uv run dix-dsm-lulc --reg COL -y 2023 --res 100            # -> data/lulc/COL_lulc_2023_100m.tif
# 2. the grids (H3 5, 6, 7) and their layers (population, built, crops, agriculture, land)
uv run dix-dsm-build --tif data/lulc/COL_lulc_2023_100m.tif --reg COL --res 5 6 7
uv run dix-dsm                                              # 9005; the dashboard proxies /dsm
```

Every region at once (`dix-dsm-regions`): per region the TIFF (`data/lulc/<REG>_lulc_2023_100m.tif`, only the
chunks over its land parts - no ocean between a country and its far islands, units stored in projected metres
left out) and its grids H3 5, 6, 7 with the five layers. Resumable (regions with every grid are skipped;
`--rebuild` redoes them), regions in parallel (`-j`, default 3), one JSON line per region on stdout:

```powershell
uv run dix-dsm-regions -j 5 > logs\dsm-regions.jsonl 2> logs\dsm-regions.log
uv run dix-dsm-regions --regions PER,ECU --rebuild
```

Any other GeoTIFF / VRT works (`--scheme esa-worldcover` for ESA WorldCover; any CRS, read through a WGS84
warp); H3 resolutions up to 10, but a pixel should stay well under a hexagon (100 m pixels: 7 at most).

**Vegetation disturbance** (`dix-dsm-opera`): layers from OPERA DIST-ALERT (NASA JPL, HLS 30 m, new
observations every 2-4 days) that spread a value over where vegetation was lost, e.g. the damage of a
landslide, flood or fire. NASA CMR finds the granules over the region; their VEG-DIST-STATUS and
VEG-DIST-DATE layers come from LP DAAC with an Earthdata Login token (free account at
urs.earthdata.nasa.gov > Generate Token, valid 60 days) set as `EARTHDATA_TOKEN` in `.env`. Per MGRS tile a
pixel takes its newest observation of the last `--lookback` days (clouds are filled from older granules);
with `--since` only disturbance first detected from that day on counts (an event's footprint). Classes
(scheme `opera-dist`): `undisturbed`, `dist_low_prov`, `dist_low_conf`, `dist_high_prov`, `dist_high_conf`
(< 50 % / >= 50 % vegetation loss, provisional / confirmed). Layers: `disturbance`, `disturbance_confirmed`,
`disturbance_severe` and `observed_land` (areal over observed vegetation); a unit without disturbance is
spread by area. Downloads are cached in `data/opera/cache` (a rerun reads them from disk).

```powershell
uv run dix-dsm-opera --reg COL                          # current alerts, granules of the last 30 days
uv run dix-dsm-opera --reg COL --since 2026-11-01 --until 2026-11-27 --res 6 7
```

**Population** (`dix-dsm-ghsl`): layers from GHS-POP R2023A, the population grid of the Global Human
Settlement Layer (European Commission JRC, Copernicus Emergency Management Service,
human-settlement.emergency.copernicus.eu; CC BY 4.0): people per ~90 m pixel (3 arcsec), census counts
spread over the built-up volume, epochs 1975-2030 every five years (`--epoch`, default 2025, projected).
Its 10 x 10 degree tiles come from the JRC open data server (no key) into `data/ghsl/cache/<epoch>` and are
copied, not resampled, into `data/ghsl/<REG>_pop_<epoch>.tif`. A quantity raster (scheme `ghs-pop`,
`lulc.QUANTITY_SCHEMES`): each pixel adds its people to the class `people` (a count, left out of the
pieces' area) and its hectares to `inhabited` or `uninhabited`. Layers: `ghs_population` (in proportion to
the people) and `ghs_inhabited` (areal over inhabited land); a unit without people is spread by area.

```powershell
uv run dix-dsm-ghsl --reg COL                           # 2025, H3 5 6 7
uv run dix-dsm-ghsl --reg COL --epoch 2020 --res 6
```

**Resolution by area** (`POST /dsm/v1/regions/{reg}/distribute` with `preset` and `max_res`): among the
preset's layers of the region, the finest H3 resolution up to `max_res` whose hexagons under the places
(their area) stay within `DSM_MAX_CELLS` (60,000), else the coarsest; the answer's `auto` lists the cells
counted per resolution. (Not used by the dashboard, which lists every layer; for API and MCP clients.)

**Dashboard**: the Classification box has a "Spatial concentration" list: Admin units (the values fill
the units), Dasymetric or Heatmap. Without the Dasymetric service only Admin units is offered; with it, Dasymetric
and Heatmap appear (disabled when the region has no hexagon layer yet). The last two show "Distribute by": the
region's weight presets, grouped by classification (land cover, vegetation disturbance). Under it, the picked layer's source, the date of its data (land cover year or
observation dates) and the publication of its classification, with links to the paper and the data
(`/dsm/v1/meta` `publications`). The map legend shows the period of the figures (From / To) and the layer
with the date of its data. Both spread the values over the layer's hexagons (`distribute`) and draw the
boundaries of the selected geography level over them (same units as the admin map; not hoverable,
unaffected by Transparency):
- **Dasymetric**: the hexagons themselves, with the same classification, ranges and colour as the admin
  map; three icons pick their size: big (H3 5), medium (H3 6) or small (H3 7), the preset's layer at that
  resolution (kept in the browser). The spatial analysis window works on the hexagons too.
- **Heatmap**: the preset's H3 6 hexagons, one point each, weighted by its value over the values' 98th
  percentile, drawn as an OpenLayers heatmap in the standard heatmap colours (blue to red; the Color
  control turns it into a ramp of one colour); no size icons, classification or ranges. The radius follows
  the zoom (the hexagons' spacing on screen) so neighbours blend into one surface. The legend is a
  low-to-high bar with the value per hexagon it saturates at.

In both, the tooltip shows the hexagon under the pointer: its value, land and the places it came from.
The reference circles stay on admin units. If the service fails, the admin map is drawn with a
note in the legend.

REST: `GET /dsm/v1/meta | sources | grids | layers[?reg_id=] | layers/{id} | layers/{id}/cells[?geo_id=]`
(the layer's own weights as hexagons) `| layers/{id}/cells/{h3}` (a hexagon's pieces); `POST
/dsm/v1/layers/{id}/distribute`, `POST /dsm/v1/regions/{reg}/distribute` (by preset); `POST /dsm/v1/layers`, `DELETE /dsm/v1/layers/{id}` (`dsm:write`).
MCP (`my-dix-dasymetric`): `list_dasymetric_layers`, `distribute_values`, `distribute_values_auto` (by preset, resolution by area), `dasymetric_cell`, `dasymetric_presets`.

## Dashboard top bar and Reference menu

- **Cross views** (a list at the start of a graph's title row; the title stays centred): By Geography
  **× Hazards** (stacked bars, the hazards of every unit) and the Time Series **× Geography** or
  **× Hazards** (one line per unit or hazard, in the unit of time). They follow the query and the
  Totalization (geographic level, Hazards level - Specific Hazard with none, as the By Hazard pie, which
  follows it too - and Temporality): the 10 largest units or hazards, the rest in Other, what is recorded
  above the geographic level in Not disaggregated. A hazard keeps its pie colour, a unit its bar colour.
  The Time Series analysis works on the crossed lines as on any series. Damages
  `GET /dmg/v1/analysis/{target}/cross?dims=geography,time|hazard,time|geography,hazard&top=10`.
- **Targets** (left panel): under the chosen asset, **Total** and **Economic** are each exclusive;
  **Damaged** and **Destroyed** exclude them but can be checked together, and are then added up
  (Damages metric `damaged_destroyed`). One asset at a time, except with **Economic**: then several
  assets can be checked and their losses are added up. Choosing **Human Effect** with nothing selected
  selects the first effect of the list; one effect at a time, unless **Sum values** (above the list) is
  checked: then several are added into one value. Both sums ask Damages for `combine=true`
  (by-geography, by-hips, timeseries: one row per group instead of one per item); a report query with
  several effects, or several assets with Economic, is replayed the same way.
- **Top bar**: the project title (`DIX_TITLE`, default `DIX`) next to the logo, and one centred
  **Totalization** section: the level at which values are grouped by hazard (type, cluster, specific
  hazard), by geographic level and by temporality, and the AI Prompt. Values are always added up (Sum). The settings menu ends with the installation
  (`DIX_INSTANCE`) and the version. The Options panel's **Hazards** links to the UNDRR glossary of
  Hazard Information Profiles.
- **Reference** (icon next to the guide's **?**; `api/dash/ui/js/refvar.js`): a reference variable
  (population, GDP, rainfall...) read beside the damages, with its year. Its map mode:
  - **Multivariate** (default, only for a reference with subnational values): the thematic map keeps
    the damage variable and each unit gets a **circle** sized by its reference value (square-root
    scale); the legend adds the circle key, the units without a value and the correlation (Pearson r,
    Spearman ρ).
  - **Thematic**: the damage map alone. A national-only reference always uses it.
  - By Geography and the Time Series draw the reference on a second axis, in the colour of the circles;
    the Time Series analysis window reads it in its Reference step.
- **Period** (query panel): a two-handle slider over the region's first..last event date, by months
  when the span is over two years, else by days. The magnifier zooms the slider to the period picked
  (zoom again to go further), the back arrow returns to the complete period; the picked dates stay.
  A period set from elsewhere (Reset, a saved or AI view) outside the zoom returns to the whole.
- The map's control, layer and legend boxes fold with their header arrow (small screens start with the
  control boxes folded).

## Dashboard working space: query | map | graphs

A movable separator between the map and the graphs (`api/dash/ui/js/layout.js`; drag it, use the arrow
keys, double click to reset) gives either side the room its own tools need; the share is
remembered. Each graph has a focus button that gives it the whole graphs column (again, or Esc,
to return); focusing the Time Series opens its analysis window.

## Reports (dashboard)

**Reports** (top bar) writes a report beside the live dashboard: the dashboard's map and graphs on the
left, the report on the rest of the screen, edited in place (`api/dash/ui/js/reports.js`); every form opens
inside the report, under what it edits, and **+ New Report** shows its form as the report area.
Every text (report title, author, summary, kicker, headline; section title and text; query name and
description; result title and note; callouts; citations and their URLs) is edited only where it is,
never in a form, and saved automatically (after a pause in typing and on leaving the field; Escape
restores the text the field had). Pointing at a block shows its tools (move, size small / wide / full,
options ⚙, delete); ⚙ opens a form with only the choices that are not text (report status, presentation,
theme, update mode; result type and recaptured style; callout style), which saves as you type. A query
keeps the dashboard's region (`reg_id`); one stored before falls back to the report's regions. The
report keeps its stored structure: each section shows its texts, then each query (name, filters and
description; tools to add a result, load it into the dashboard, delete) with its results, then its
scenarios (run, edit, delete; "+ Scenario"), the author's citations (edited in place; "+ Citation") and, for an automatic
report, Sync on the header. In Reports the map side leaves out the OGC API URL. Each section ends with **+ Current view** (the dashboard's filters become
the block's query, shared by the views of the same filters, and the chosen view - map, a graph, the
table or a **headline figure**, the query's total from Damages `/analysis/{target}/total`), **+ Headline
figure** and **+ Text** (a callout: note, alert or quote). The presentation switch picks Document,
**Infographic** (a themed header with kicker and headline, blocks as cards) or JSON; **Preview** hides the
editing tools. Export: PDF (print), PNG image (html2canvas, loaded on demand) and the server's HTML,
Markdown, CSV and JSON.

Stored with the report: `options.design` {kicker, headline, theme}, each section's `layout` {order,
sizes, callouts}; a headline figure is a result of `style.kind = "figure"` (Reports computes it, and its
HTML / Markdown exports show it and the callouts).

## Geography from the map (dashboard)

The icon next to the Geography filter's title (`api/dash/ui/js/geopick.js`) turns the map into a picker:
only the boundaries of the units at the top bar's **Geographic levels** (Department,
Municipality...) are shown, and a toolbar draws a **circle** or a **square** (drag from the centre)
or a **free polygon** (click the corners, double-click to finish; hold Shift to draw freehand), or
clicks units on and off. Every unit a shape touches, even partly (a shared border alone does not
count), is matched by Geography `POST /geo/v1/geography/intersecting` (PostGIS; MCP tool
`units_intersecting`) and checked in the Geography tree: the selection is the query's own filter,
applied to the map, graphs, table and records at once. Clear empties it; Done gives the map back.

## Time Series analysis window (dashboard)

The Time Series chart zooms on its time axis: the mouse wheel or a pinch zooms, dragging pans,
and the `+` / `−` / `↺` buttons at the card's top right zoom in, out and back to the whole period
(chartjs-plugin-zoom 2.0.1 with hammer.js, from the CDN; never past the series' own ends, at least
3 periods in sight). The zoom stays on the same periods when the analysis redraws the chart.

The icon right of the Time Series chart title opens a floating, draggable window
(`api/dash/ui/js/tsanalysis.js`) that reworks the query's series in
the browser, without querying again (only its Temporality, a mirror of the top bar's, queries
again). It works in four steps, one tab each (the fourth with a reference variable):

1. **View** - how the series is shown: the series is always complete, every period of the query's
   From - To dates, and a period without data is left blank (a gap in the line; the subtitle counts them)
   or, by choice, counted as 0; regroup into a coarser
   period (year-pentad, year-month, year, quinquennium, decade) by sum, mean, maximum, minimum or count of
   periods with values (edge groups the query covers only in part are named in the chart
   subtitle); show all periods or the last 12 / 24 / 60 / 120; combine the series into one
   total; values as they are, cumulative, moving average, change and % change, % of the total,
   index, z-score; lines, areas, bars or stacked bars; logarithmic scale. Summary statistics,
   largest periods with their empirical return period ((n + 1) / rank), Pearson and Spearman
   correlation with the selected Reference.
2. **Patterns** - one analysis pattern at a time, from an additive decomposition
   (series = trend + seasonality + cycle + noise, whose shares are always shown):
   **trend** (least-squares line, Mann-Kendall test, Sen's slope), **seasonality** (monthly
   periods: seasonal profile, strength, 12-month autocorrelation), **cyclical** (main period
   from a periodogram, Fisher's g test, turning points), **noise** (Ljung-Box test, anomalies
   beyond 3 robust deviations, marked on the chart) and **stationarity** (ADF and KPSS tests,
   moving mean and deviation band). The chart draws the chosen pattern; a plain-language
   verdict heads its figures.
3. **Forecast** - forecasting models with 80-99% prediction intervals: historical mean, naive,
   drift, seasonal naive, linear trend, exponential smoothing, Holt with damped trend and
   Holt-Winters (seasonal ones need monthly periods); "Automatic" takes the model with the
   lowest error in a backtest of all of them on the last periods (RMSE, MAE). Parameters are
   fitted on a grid by least squares.

4. **Reference** - with a reference variable picked (the Reference menu, next to the guide's **?**): **series per reference**, a rate per 1 to 1,000,000 that the chart, Patterns and
   Forecast then read (e.g. deaths per 100,000 people); the line **the reference explains**
   (regression) drawn over the series; **correlation** (Pearson and Spearman with p) on the
   values and on the changes between periods, which tells a real relation from a shared trend;
   **correlation by lag** (which one comes first, and by how many periods; the verdict allows
   for the number of lags tried); **regression** of the series on the reference (slope, R²,
   elasticity, Durbin-Watson); **Granger precedence** both ways. The first reference line is
   used when several are drawn. Lags and Granger need periods that follow each other.

- **Export CSV** of what the chart shows; **Reset** returns to the plain query.

**Year-Pentad** (Temporality, `temporal_bucket=year_pentad`, labels `2015-P14`) is a period kind: 72
pentads a year, six a month (days 1-5, 6-10, 11-15, 16-20, 21-25, 26 to the month's end), the pentads of
CHIRPS rainfall, so damages and `chirps_precip_pentad` line up period by period. It is gap-filled,
regrouped (to year-month, year...), decomposed with a 72-pentad season (seasonal profile by pentad) and
forecast like the other periods. The seasonal "5-Day (pentad)" counts 73 pentads of the day of year and
pools the years.

Seasonal temporalities (quarterly, monthly, pentad, day of year) are cycles: only the transforms
and summary statistics apply. The icon is highlighted while any operation is active.

## Spatial analysis window (dashboard)

The icon right of the By Geography chart title, the same icon on the map, or the chart's focus
button open a floating, draggable window (`api/dash/ui/js/spatial.js`)
that analyses the map's units and values in the browser, without querying again. While it is
open its result is drawn on the map and / or in the By Geography graph ("Draw on"); closing it
puts both back. Units of one admin level only (the most common on the map), with a value. A
click on a unit of the map picks it. Three steps, one tab each:

1. **Proximity** - distances from one unit (the origin: the largest value, or the one picked):
   **Euclidean** (straight line between centroids, km) and **network** distances, in km and in
   borders crossed. No road network is stored, so the network is the one of neighbouring units:
   centroid to centroid through units that touch. Mean, value-weighted and farthest distance,
   rank correlation between distance and value (do the values fall with distance?), the values
   by distance band, the nearest units. Map: units by distance band, the origin and the routes
   to the five nearest; graph: the nearest units' values with their distance.
2. **Weights** - who is whose neighbour: **contiguity** by border or corner (queen) or shared
   border only (rook), **k nearest neighbours**, **distance band** (automatic: the shortest
   that leaves no unit alone) and **inverse distance**, row-standardised or not. Links, density,
   neighbours per unit, units without neighbours, connected groups, symmetry; the picked unit's
   neighbours and weights. Map: the links and the number of neighbours; graph: units by number
   of neighbours, or each value beside its neighbours' mean (spatial lag).
3. **Correlation** - with those weights: global **Moran's I**, **Geary's C** and **Getis-Ord G**
   (z and p from 999 permutations; Moran also under randomisation), a plain-language verdict
   (clustered, dispersed, no pattern), and a local map: **local Moran clusters (LISA)**, with
   conditional permutations, or **Getis-Ord Gi\*** hot and cold spots. Values as they are or
   log(1 + x). Graph: the Moran scatterplot.

With a **reference variable** on the map, "Analyse" picks what the three steps read: the
target, the reference, **target per reference** (a rate, per 1 to 1,000,000) or **target net of
the reference** (the residual of the target's regression on it). The Correlation step then also
gives the relation between the two, unit by unit (Pearson, Spearman, slope, R²) with **Moran's
I of the residuals** (is the spatial pattern still there once the reference is taken out?), and,
on request, the **bivariate Moran's I** with its local clusters: each unit's variable against
its neighbours' other variable. Units without a reference value are left out of those.

**Export CSV** gives the current step: the distances, the weights' links or the local statistics.
Contiguity is read from the simplified geometries the map already holds: borders closer than
0.0012 degrees (about 130 m) are in contact, and a contact shorter than about 500 m counts as
a corner (queen only). Units stored as points have no borders.

## Multi-hazard analysis window (dashboard)

The icon right of the By Hazard chart title, or the chart's focus button, opens a floating,
draggable window (`api/dash/ui/js/multihazard.js`) over the **causal
network of the HIPs hazards**: `dmg.groups_edges` (source causes target, 1,160 links between the
238 specific hazards), served by Damages `GET /dmg/v1/hips/network` (MCP tool `hips_network`).
The query's value by specific hazard is laid over it, and the graph takes the By Hazard card
while the window is open. The query's hazard filter applies to the network too: with hazards picked,
only those specific hazards (a type or cluster brings its own) and the links between them are analysed;
with none, the whole catalogue. The mechanism follows the HIPs multi-hazard viewer
(<https://khawkins98.github.io/hips-multihazard/>); the damages layer is DIX's. Four steps:

1. **Network** - "the web": hazards on a circle by type and cluster, causal links bundled through
   the hierarchy (bundling slider); circles grow with the damages; hovering or clicking a hazard
   lights what it causes (orange) and what causes it (blue). Figures: links, density, links per
   hazard, most connected, links between types, two-way pairs, hazards in feedback loops, and how
   much of the damages is **in a cascading context**.
2. **Centrality** - rankings: degree, hazards it causes / that cause it, betweenness, PageRank,
   closeness; and with the damages: own, **downstream**, **upstream** and **driver score**.
3. **Cascade** - one hazard: what can cause it (left) and what it can cause (right), 1 to 4 steps,
   with the damages along the way; a click moves to another hazard; shortest causal path to any
   other hazard.
4. **Flows** - type-to-type matrix (rows cause, columns are caused) of causal links or of the
   damages they carry; a click on a cell lists its links.

How the damages are read: no records are linked to each other, so cascades come from the
catalogue's links. **Downstream** damages of a hazard = the value recorded for the hazards it can
cause within the chosen steps. A hazard's damages are **in a cascading context** when a hazard
that can cause it directly also has damages in the query; they are then shared equally among
those possible causes, which gives each link its load and each cause its **driver score**. It is
an allocation, not an attribution. "Causal links: between hazards with damages" keeps only the
links at work. Values recorded above the specific hazard (type or cluster) cannot be placed and
are reported apart. **Export CSV** gives every hazard with its measures, and every link.

## Embedded guide (dashboard)

The **?** button left of the settings gear opens a guided tour (`api/dash/ui/js/tutorial.js`,
English and Spanish): it lights up each area of the dashboard in turn (targets, hazards, geography,
dates, totalization, AI prompt, reference, map and its classification, layers, OGC link, records,
the three graphs, the table, reports) and explains it in plain words, then explains the advanced
options of the Time series, Multi-hazard and Spatial analysis windows. Each analysis window has its
own **?**, which opens the guide at the tab being used.

## Subnational population references (`dix-ref-codps`)

Imports OCHA's Common Operational Datasets on population statistics (COD-PS, national statistics
offices' figures published on the Humanitarian Data Exchange, https://data.humdata.org, no key)
as references per admin unit: the subnational population UN WPP lacks, for impact rates per
person by region. For each country it reads the HDX dataset `cod-ps-<iso3>`, takes the newest CSV
per admin level (`*adm1*`, `*adm2*`...) and its year from the file name, cached in `.cache/codps`.

```
uv run dix-ref-codps -c ETH                   # admin levels 1 and 2
uv run dix-ref-codps -c ETH,COL --dry-run     # match only, print what did not match
uv run dix-ref-codps -c ETH -l 1,2,3 --alias "Awsi /Zone 1=Zone 1"
```

| Reference | Value |
|---|---|
| `codps_population` | total population, persons (sum) |
| `codps_population_male`, `codps_population_female` | by sex (sum) |
| `codps_population_0_14`, `codps_population_65plus` | children and older people (sum) |

HDX units are matched to DIX units by name (or label) under their matched parent: exact after
normalising (accents, case, punctuation, bracketed tags such as "(TG)"), then `--alias`, then for
levels 1-2 the closest spelling (difflib ratio >= 0.8). Level 3 takes exact names only (wereda-like
names are too alike to guess). Units sharing a name are told apart by code. Each run merges: only
the imported countries' values for the file's year are replaced. The output lists the unmatched
names per level.

## UNGRD RUD damnificados (`dix-dmg-rud`)

Imports UNGRD's Registro Único de Damnificados consolidated reports ("Reporte consolidado de
afectación", the .xlsx the RUD portal exports) as Colombia records, source `UNGRD-RUD`. One record
per row (municipality x event date x event):

| RUD column | DIX |
| --- | --- |
| personas | human effect `victims` (Directly affected) |
| familias | human effect `COL=ext_eef004` (Familias afectadas) |
| viviendas_destruidas / viviendas_averiadas | asset `C4` (houses) destroyed / damaged |
| viviendas_habitables / viviendas_no_habitables | `eff_other` text (another axis than destroyed/damaged) |
| evento | HIP, the one COL's DesInventar records of the same event use (`rud.EVENTS`); INCENDIO = wildfire, INCENDIO ESTRUCTURAL = technological fire |

```
uv run dix-dmg-rud .cache\rud\*.xlsx --dry-run     # read, match places, compare with DIX; no writes
uv run dix-dmg-rud .cache\rud\*.xlsx               # import (then refreshes dmg.record_impacts)
uv run dix-dmg-rud FILE.xlsx --keep-existing        # add new rows only, leave records already in DIX
```

Record ids are uuid5 of source, place, date and event, so a newer report of the same events updates
the records (rows with the same figures are skipped). Places: department + municipality name
(accents/case ignored, `rud.ALIASES` for DANE names DIX spells differently); a municipality DIX does
not have (Guachené, created 2006) is linked to its department with the name in `location`. The file's
TOTAL row is checked against the rows. Before `uv sync` registers the command:
`uv run python -m dix_dmg.rud ...`.

## UNGRD yearly emergency reports (`dix-dmg-ungrd`)

Imports UNGRD's "Consolidado de atención de emergencias" (one .xls per year, 1998-2025 imported; 2013 and 2014 are
.xlsx files named .xls, read with the standard library,
https://portal.gestiondelriesgo.gov.co/Paginas/Consolidado-Atencion-de-Emergencias.aspx, sheet
REPORTE DE EMERGENCIAS) as Colombia records, source `UNGRD-EMERGENCIAS`, one record per row.
Columns are found by header name (they move between years); the AFECTACIÓN block is used.

| Report column | DIX |
| --- | --- |
| MUERTOS / HERIDOS / DESAPA. | `a2a_tot` / `b2_tot` / `a3a_tot` |
| PERSONAS / FAMILIAS | `victims` (directly affected, as `dix-dmg-rud`) / `COL=ext_eef004` |
| VIV.DESTRU. / VIV.AVER. | `C4` destroyed / damaged |
| HECTAREAS, C. SALUD, C.EDUCAT. | `C2C`, `C5A`, `C5B` totals |
| VIAS, PTES.VEHIC., PTES.PEAT., ACUED., ALCANT., C.COMUNIT. | `COL=ext_eef107`, `005`, `006`, `007`, `095`, `008` (as COL's DesInventar UNGRD cards) |
| OTROS (text), RUD block (FAMILIAS / PERSONAS before MUERTOS, 2022-2023) | `eff_other` |
| COMENTARIOS | `comments`, with file, row and the original event name |
| EVENTO | HIP: `rud.EVENTS` plus `ungrd.EVENTS` (accidents -> Technological HIPs; two events in one cell -> the first); a bare INCENDIO is Wildfires only with burnt hectares or vegetation words in the text, else Fire (buildings, vehicles, landfills); unknown ones (CASO FORTUITO, OTROS, INMERSION / IMERSION, VARIOS, EMERGENCIA SOCIAL) -> Societal, as DesInventar cards no HIPs rule matches |

```
uv run dix-dmg-ungrd .cache\ungrd\*.xls --dry-run   # read, match, compare with DIX; no writes
uv run dix-dmg-ungrd .cache\ungrd\*.xls             # import (then refreshes dmg.record_impacts)
```

Places by DIVIPOLA code, then by name as `dix-dmg-rud`, then a municipality name unique in the
country; rows abroad are skipped. A row whose date, municipality and HIP match a COL record of
another source (the DesInventar UNGRD cards, to 2018) is skipped. Reports before 2017 (the DesInventar DPAD / DGR
cards were built from them) also skip a row when a card of the same municipality lies within 15 days with the same
deaths (any HIP), or with the same HIP or both rain-related (flood, landslide, spate, avalanche, rain) and the row has
no figures or the same persons or families (same = within 1 or 5%); rows dated in the 5 years before the file's year (support paid later to an older event)
are skipped. Old spellings and DIX's misspelt names are matched by DIVIPOLA code (`ungrd.Units.CODES`). Record ids are uuid5 of the file
year, date, place, event and occurrence, so re-importing a newer copy of a year updates it. Files
saved with Excel's default write protection are decrypted with that default key (`msoffcrypto-tool`;
`.xls` read with `xlrd`).

## Hazards service: hazardous events (`dix-haz`, port 9006)

Hazardous events have their own service and schema `haz`: `haz.events` (the attributes) and
`haz.footprints` (the spatial footprints, one geometry per event), written only by Hazards (migrations 026 and 028, which moved
the GDACS events out of `dmg.events` and their footprints out of Geography's `<REG>_haz` layers). An event has:

- **HIP** (required): a hazard type, cluster or specific hazard of the HIPs catalogue - at least the type;
  lists filtered by a HIP include everything under it.
- **Start** (the year at least; month and day optional) and **end** (optional). `date_from` / `date_to`
  are the first and last day they cover: "2024" is 2024-01-01 to 2024-12-31, no end is the start's period.
- **Source** (required), **description**, **severity** (yellow, orange, red; optional), **affected
  countries** (ISO3; those that are DIX regions become its `regions`), an optional name and an optional
  **footprint** (any GeoJSON geometry, Feature or FeatureCollection, WGS84).

**Repositories** (`api/haz/src/repos.rs`): GDACS, USGS earthquakes (ComCat) and NASA EONET, searched live
and imported on demand. `GET /haz/v1/repositories` lists them; with `haz:write`, `GET
/haz/v1/repositories/{gdacs|usgs|eonet}/events?reg_id=&date_from=&date_to=&types=&severity=&min_magnitude=&limit=`
returns their records as candidate events (nothing stored; each marked `stored`: new, imported, edited) and
`POST /haz/v1/repositories/{repo}/import {"event_ids": [...]}` (1-100) reads each again with its footprint and
stores it: refreshed when imported before, kept when edited here. Ids are `<repository>:<type>:<source id>`
(the same as `dix-haz-gdacs`). Records without countries (USGS, EONET) get the DIX regions their footprint
touches (within 0.25 degrees). Mapping: GDACS alert and USGS PAGER alert -> severity (green -> yellow); EONET
categories -> HIPs (severe storms: tropical cyclone when the name says so, else the convective cluster).

REST `/haz/v1`: `GET /events` (filters `reg_id`, `country`, `hip_id`, `date_from`, `date_to` (overlap),
`severity`, `source`, `q`, `footprint=with|without`, `footprint_or_manual`, `lang`), `GET /events.geojson`
(the same with footprints, `simplify` in degrees), `GET /events/{id}` (footprint, its area in km², source
record), `GET /sources`, and with `haz:write` `POST /events`, `PUT /events/{id}` (replaces the fields;
`footprint` absent keeps it, null removes it), `DELETE /events/{id}`. OGC API Features: collection
`hazevents` at `/haz/v1/ogc` (events with a footprint). MCP: `list_hazard_events`, `get_hazard_event`.
Reading is open like any service; analysts and administrators edit (role scopes: analysts got `haz:write`).

In the dashboard, the **Hazardous events** icon (the triangle left of the Reference one,
`api/dash/ui/js/hazevents.js`) lists the region's events that have a footprint or were entered by hand.
One or more selected are drawn on the map (which zooms to them), over the user's own query. With **Use in
the query** checked (off by default) they also set the query's places (the units their footprints touch at
the totalization's Geographic level, matched again when it changes, POST `/geo/v1/geography/intersecting`,
checked in the Geography tree) and period (the first start to the last end, extended by "Period after the
event": 3 months by default, or none, 1, 6 or 12). An event without a footprint selects no unit (only its
period counts). Clear, unselecting all or unchecking "Use in the query" gives back the whole period and no
place filter (only when the events had set them); Reset unselects them. The button beside each event opens
it (read-only when signed out); editors edit or delete it there (delete asks a second click) and add
events with **+ New event**: hazard type / cluster / specific hazard, name, start and end, severity,
countries (the region by default), source (suggested from those in use), description and the footprint,
drawn on the map (one or more polygons; Done / Undo last / Cancel) or loaded from a GeoJSON file.

In **Reports**, the **Hazardous events** button (beside References and Functions,
`api/dash/ui/js/reports-hazards.js`) lists the region's events (search, severity, source, years), shows one
with its footprint (or its centre) on a map and its fields, and lets editors add, edit and delete them, and
**Import from repositories**: choose GDACS, USGS earthquakes or NASA EONET, the region (or worldwide), dates,
types, severities (USGS: minimum magnitude); the records found are drawn on a map and listed with whether
they are new, imported or edited in DIX; the ones checked (new ones by default) are imported.

GDACS events are imported by `dix-haz-gdacs` (Python, writes `haz` directly): each type mapped to
its HIP, the alert level as the severity (Green -> yellow, Orange -> orange, Red -> red), the magnitude as
`intensity`, the affected countries, and the footprint (GDACS alert / intensity polygons, else the centre)
for events that touched a DIX region. An event edited in the dashboard is never overwritten by an import.

```
uv run dix-haz-gdacs                               # every type, every year, then footprints
uv run dix-haz-gdacs --footprints no               # event list only
uv run dix-haz-gdacs --footprints only --alerts Orange,Red   # resume footprints, these alerts
uv run dix-haz-gdacs -t TC,FL --from 2020 --limit 200
```

## Built-in tokens

`AUTH_MODE=off` (default) accepts everything for development. With `AUTH_MODE=on`, every
REST and MCP call needs `Authorization: Bearer <token>` or `X-API-Key: <key>` with the
service's read scope; writes need `<service>:write`. `AUTH_MODE=public` lets anyone read without a
token, except Reports (reports, functions, the AI prompt, its MCP): always a token
(`auth::PRIVATE_SERVICES`). In every mode, a service's `<prefix>/public/...` paths need no token:
Reports serves there its **published** reports: `GET /rpt/v1/public/reports?reg_id=COL` and
`GET /rpt/v1/public/reports/{rep_id}`, the web page stored when the report was published (any other report
answers 404). Every report with status Published is listed and readable without signing in: until its
web page is stored, the page is built on the fly (texts, figures and tables, results recomputed), and an
editor opening the report in the dashboard stores the page with images. A stored page older than the
report's last change is never shown (the page built now is, instead), and the dashboard stores it again a
few seconds after each edit of a published report. Publishing (report options: Status Published, or Export > Publish as a web page, which also
updates it) makes the dashboard draw the report as readers see it, with every graph and map as an image,
and store that page (`PUT /rpt/v1/reports/{rep_id}/published`, `rpt.rp_published`, migration 025); Draft
removes it. The page is served sandboxed (no scripts, no access to the dashboard's sign-in). Signed out,
the dashboard's **Reports** button lists the current country's published reports and opens one as that
web page. Scopes: `geo:read`, `ref:write`,
`dmg:*`, `*`.

```
uv run dix-token issue-key --name dashboard --scopes geo:read,dmg:read      # stored hashed in sys.api_keys
uv run dix-token issue-jwt --sub mario --scopes "*" --days 30               # signed with JWT_SECRET
uv run dix-token list
uv run dix-token revoke <key_id>
```

### Users

People sign in on the dashboard (Settings > **Login**, one option: signing in, then the account, Change password, Sign out and, for administrators, users and API keys; **Reports** open only when signed in) with
**e-mail and password**: Create an account, Sign in, Change password (`dix-dash` `/auth`,
`api/dash/src/users.rs`; settings in `.env.example`: `DIX_PUBLIC_URL`, `DIX_ADMIN_EMAILS`). No
e-mail is sent: for a forgotten password an administrator makes a one-use reset link (Settings >
Users > Reset link, valid one hour) and hands it over; on the server,
`target\release\dix-dash reset-link <e-mail>` prints one (for a locked-out last administrator). The account is kept in
`sys.users` (migrations 023, 024: Argon2id password hash), disabled until an administrator enables
it. Roles:

- **administrator**: everything, plus Settings > **Users**: enable / disable users, set their role,
  and create / revoke API keys for MCP clients (the key is shown once; only its hash is stored).
- **analyst**: reads every service and manages reports, functions (`rpt:write`) and references
  (`ref:write`).

**Private regions** (migration 032): an administrator sets a region's access to *public* or *private*
in Settings > Users > **Regions** (Geography `PUT /geo/v1/regions/{reg_id}/access`, needs
`sys:admin`). A private region is left out of the region lists (Geography, Damages) for everyone but
administrators, and every service answers 403 to a request that names it - in the path
(`/regions/<id>/...`), the query (`reg_id`, `region_id`, `region`, `country`, `countries`) or a JSON body
(MCP tool calls, Reports analyses) - unless the caller is an administrator. The list of private
regions is cached 15 seconds per service. Requests that name no region (e.g. all records, all
hazardous events, all references) still include a private region's data.

A sign-in gives the browser a token naming the user and session (`user:<id>:<gen>`,
`USER_TOKEN_HOURS`, default 12); each service reads the user's role, enabled flag and session
generation on every request (cached one minute), so disabling a user, a role change or a password
change / reset (which signs out the other sessions) applies within a minute. The first
`DIX_ADMIN_EMAILS` address to register while no enabled administrator exists starts as an enabled
administrator (register it right after installing); later registrations wait like any other. Five
wrong passwords in a row lock the account for 15 minutes. The last enabled administrator cannot be
disabled or demoted.

## MCP

Every service serves MCP (Streamable HTTP) at `http://localhost:<port>/mcp`.

| Service | Tools |
| --- | --- |
| Geography | `list_regions`, `get_region_levels`, `search_geography`, `get_geography`, `get_children`, `get_ancestors`, `locate_point`, `units_intersecting` |
| Reference | `list_references`, `references_with_data`, `describe_reference`, `get_reference_value`, `get_reference_values`, `aggregate_reference`, `get_reference_periods`, `top_reference_values` |
| Damages | `search_hips`, `get_hip`, `list_records`, `get_record`, `summarize_impacts`, `analysis_options`, `analyze` |
| Reports | `list_reports`, `get_report`, `report_markdown`, `result_data`, `run_scenario` (its table), `search_reports`, `list_functions`, `evaluate_function`, `list_calculators`, `run_calculator`, `list_analysis_methods`, `run_analysis` |
| Dasymetric | `list_dasymetric_layers`, `distribute_values`, `distribute_values_auto`, `dasymetric_cell`, `dasymetric_presets` |
| Hazards | `list_hazard_events`, `get_hazard_event` |

Every tool with a `reg_id` takes one region or several: `"COL"`, `"COL,ECU"` or `["COL", "ECU"]` (Hazards'
`country` too; Reports' `run_analysis` in `params.reg_id`). Lists, searches, records, impacts, analyses and
reference values come back combined; `references_with_data`, `dasymetric_estimate`, `distribute_values_auto`
and `run_analysis`, computed per region, give one result per region keyed by region id.

How the tools answer (`dix_common/mcp_tools.py`, the `@tool()` decorator of every `mcp_server.py`):

- One text block of compact JSON per call: no indentation, fields without a value left out, whole
  numbers without `.0`. There is no `structuredContent` copy; parse the text.
- A result over `MCP_MAX_CHARS` (default 40,000 characters, about 10,000 tokens) keeps the rows that
  fit and adds `"truncated": {"field", "returned", "available", "hint"}`; a result that is a list
  then arrives as `{"items": [...], "truncated": {...}}`. Lists carry the fields needed to choose a
  row (`list_references` has no citation or source record; `describe_reference` has them).
- An identical call is answered from memory for `MCP_CACHE_SECONDS` (default 60; 0 turns it off), so
  an import shows up in MCP answers up to a minute later. Reports tools are not cached, except the
  list of analytics methods.
- Tools are marked read-only (`readOnlyHint`), and the endpoint is stateless with plain JSON answers:
  no session to open or keep, and a restarted service does not break connected clients.

Use `127.0.0.1` rather than `localhost` in the peer URLs (`*_GEO_URL`, `RPT_*_URL`, `DASH_*_URL`) on
Windows: `localhost` tries IPv6 first and every new connection waits about 0.2 s.

Check one: `uv run python scripts/mcp_smoke.py http://127.0.0.1:9004/mcp search_geography "{\"query\": \"Antioquia\"}"`

The servers are named `<instance>-dix-<service>` (`DIX_INSTANCE`, default `my`): `my-dix-geography`,
`my-dix-references`, `my-dix-damages`, `my-dix-reports`, `my-dix-dasymetric` and `my-dix-hazards`
(`ServiceInfo.mcp_service`). The public OSSO installation runs with `DIX_INSTANCE=osso`
(`osso-dix-damages`, ...); there (`deploy/nginx/dix-mcp.conf`) they are at
`https://dix.osso.org.co/mcp/geography`, `/mcp/references`, `/mcp/damages`, `/mcp/reports`, `/mcp/dasymetric` and `/mcp/hazards`
(read-only; no token needed but for `/mcp/reports`, which takes `Authorization: Bearer <token>`), e.g. for Claude Code:
`claude mcp add --transport http osso-dix-damages https://dix.osso.org.co/mcp/damages`.
The skill `skills/my-dix` (`SKILL.md` + `references/ids.md`) teaches AI clients how to use them
(for another installation, copy it as `skills/<instance>-dix` and replace `my-dix` with `<instance>-dix`):
which calls answer which questions, ids of indicators and hazards, and how to read the numbers.
Claude Desktop / claude.ai: zip the `my-dix` folder and upload it (Settings > Capabilities > Skills);
Claude Code: copy it to `.claude/skills/`. Change it together with the tools it describes.

Local AI clients can use stdio instead: every binary serves MCP over stdio with `--stdio`. The
binaries read `.env` from the working directory, which a client such as Claude Desktop does not set,
so give the database settings in `env` (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "my-dix-geography": {
      "command": "C:\\Users\\mayan\\DEVEL\\DIX_6\\target\\release\\dix-geo.exe", "args": ["--stdio"],
      "env": { "DB_HOST": "localhost", "DB_NAME": "my-dix", "DB_USER": "postgres", "DB_PASS": "..." }
    }
  }
}
```

The Python stdio commands (`uv --directory <dix> run dix-geo-mcp-stdio`, `dix-dmg-mcp-stdio`, ...) still
work and read the project's `.env`.

## Tests

```
uv run pytest                                                        # unit tests
set DIX_TEST_DATABASE_URL=postgresql://postgres:postgres@localhost/my-dix
uv run pytest                                                        # + integration tests
```

## Status (version 6)

dix 6 (December 2026) consolidates the work of DIX_5 and the Rust API:

- The five services and the dashboard host run as Rust binaries, with the same REST, JSON and MCP
  contracts as the Python services (parity cases: Geography 80, Reference 86, Damages 171, Reports 199,
  Dasymetric 36; `docs/RUST_PORT.md`). `run_all`, Docker and systemd start the binaries.
- Archived out of the repository (2026-12-08, `..\DIX_6_archive`): the Python dashboard (an old UI
  copy), the parity tooling (`parity.py`, `capture_api_contract.py`, `tests/parity`), the one-off DIX
  database fixes (`db/fixes`), the DI8 SQLite importer and the Claude MCP demo.
- Database `my-dix`: migrations 001-022, brought up to date with DIX_5's last reviews on 2026-12-03
  (`docs/HANDOFF.md` §58). Diagrams and data dictionary: `docs/DATABASE.md`.
- Dashboard: reference circles instead of the bivariate map, one Totalization section, project title
  and installation name (`DIX_TITLE`, `DIX_INSTANCE`), responsive layout down to phones.
- DIX_ETL 5.0.0 uploads to DTS/DELTA; Togo checked end to end on 2026-12-03
  (`reports/etl/TGO_delta_import_2026-12-03.md`).

Still to do: run scripts, Docker image and `deploy/` on the Rust binaries, then retire the Python API
code (`docs/RUST_PORT.md`); the open team questions below.

### What the first increment built

Done and tested against the DIX_4 COL dump (51,304 records):

- Migration step 1 and the new tables; DIX_4 writes still work through the compatibility views.
- Shared package: settings, connection pool, built-in tokens, REST + MCP app factory, health with peer checks.
- Geography: regions, levels, layers, units, children/ancestors (guuid prefix rule), search, point lookup, GeoJSON, admin tree.
- Reference: datasets, values, DIX_4 best-fit lookup, aggregation by admin level (`aggre_function`, `disagg_function=equal`), map GeoJSON, writes with Geography validation.
- Reference CSV import (`/ref/v1/import/preview`, `/import/resolve-geography`, `/references/{id}/import`): long or wide CSVs, places matched by geo_id, code, ISO code or name (accents ignored, optional parent column for repeated names), dry run, merge by place and years. Browser module at `http://localhost:9001/ref/ui/`: reference list and editor, the import wizard, thematic map by level and year, top values, per-place series; embeddable with `?embed=1&ref_id=...&reg_id=...` and a `{type: "dix-token"}` postMessage.
- Damages: latest HIPs catalogue (tree with counts, search, related hazards), dimensions, records (list, read, upsert validated against Geography and HIPs), summaries by year / hazard / admin unit with "location not specified" kept.
- Damages analysis (`/dmg/v1/analysis/{assets|human|sectors|records|economic|dsi}/...`): the six DIX_4 targets by geography, HIPs, time series, paginated table and top-10 distribution, rolled up by hazard level, admin level or any of 10 time buckets; checked case by case against DIX_4 on COL (166 of 172 identical, the rest are DIX_4 bugs fixed: same-name places merged, `top` ranked by the wrong metric). MCP tools `analyze`, `analysis_options`.
- OGC API - Features (shared `api/common/src/ogc.rs` + CQL2-text): Damages `/dmg/v1/ogc` (sectors, assets, human, economic: raw facts, one feature per record x item x place x hazard, CQL `filter`), Hazards `/haz/v1/ogc` (hazevents), Reference `/ref/v1/ogc` (reference: raw values).
  **Map collections** (2026-12-14) give what the dashboard map draws, one feature per admin unit with its
  totals: Damages `map-assets`, `map-human`, `map-sectors`, `map-records`, `map-economic`, `map-dsi` take the
  parameters of `/analysis/{target}/by-geography` (headline rules, `geo_level`, item, hazard and place
  filters, `metric`, `currency`, `agg`, `combine`) with the period as `datetime=YYYY-MM-DD/YYYY-MM-DD`
  (`..` open); with a `geo_level` only that level's units come back, as on the map. **Always by year**:
  one feature per unit, item and year with records, with the JSON-FG `time` member
  (`{"interval": [start, end]}`) and `year`, `time_start`, `time_end` properties (the year clipped to the
  period; QGIS's temporal controller reads them), `value` / `records_count` of that year and
  `period_value` / `period_records_count` of the whole period (the map's value; the years add up to it
  except for DSI, rescaled over all units and years, and max / avg), `target`, `variable` (the item's
  name with the metric or currency; combined items joined with " + "), `period_from`, `period_to` and
  `geo_level`. Reference `map-reference` (`ref_id`, `geo_level`, `year`, `datetime=YYYY[/YYYY]`): one
  feature per unit and year with values, each year totalled as `/references/{ref_id}/aggregate` (the
  dataset's own sum / average rule), with `variable` (the dataset's name) and the same time fields.
  The raw collections carry `time` too: Damages the event date (`{"date": ...}`), Hazards the event's
  interval (its years when it has no dates), Reference the value's years. No CQL
  `filter` on map collections (400); `bbox`, `limit`, `offset` and `/items/{id}` (same parameters) work.
  The dashboard's OGC link opens `map-<target>` with the map's current parameters.
- Reports authoring (`/rpt/v1`): reports, sections (order, move), queries, results, scenarios, citations, automatic mode (`POST /reports/{id}/sync`, next yearly/monthly period cloned with recomputed dates). Result data is never stored: `GET /results/{id}/data` replays the query through the Damages analysis API (Reports calls peers over REST, forwarding the caller's token). A scenario starts from one query of its section, applies a function and, for each `$REF` lookup of the function, the reference dataset chosen to fulfil it: `GET /functions/{id}/scenario-options?qry_id=` offers only datasets with values for the query's places (named like the `$REF` first, then data at or below the places before a higher level's value). It shows only as a table - Date, Place, Value: one row per place and year of the query (Damages table by geography and year), titled by the function and the references; arguments other than `geoid` / `year` take the query's value there, another assets metric of it, or a fixed value. A reference with no value at a place or its ancestors falls back to the Reference rollup of its children.
- Report exports `GET /reports/{id}/export?format=json|markdown|html|csv` (html is standalone and prints to PDF; json re-imports with `POST /reports/import`).
- Section-drafting agent `POST /sections/{id}/draft`: gathers the section's facts (logged as tool calls; `GET /sections/{id}/draft-facts` shows them), drafts with Claude, OpenAI or Ollama, flags numbers the facts do not support; the draft is applied only when a reviewer accepts it (`POST /ai/runs/{id}/review` with `apply`).
- Search `GET /rpt/v1/search?q=` over reports, sections, citations, functions, calculators and reference datasets: semantic with `EMBEDDING_PROVIDER=openai|ollama`, else full-text; `POST /search/reindex`.
- Dashboard AI Prompt: a question about the analysis on screen goes to Reports `POST /rpt/v1/ai/ask`,
  which answers with the model configured for Reports (Claude: `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`;
  or OpenAI / Ollama) using the Geography, Damages and Reference MCP tools (`/mcp`, with the caller's
  token or `RPT_PEER_TOKEN`). The dashboard's regions, target, filters and levels are sent as context;
  an answer may carry a dashboard view (target, hazards, places, dates, levels) that is applied, and the
  panel lists the DIX tool calls behind it. Every run is logged in `rpt.rp_ai_runs` (task `ask`).
  Needs the Reports `ai` extra (`uv sync --extra ai`, Anthropic SDK with MCP support).
- Dashboard: Settings > Regions selects one or several regions, analysed together (Damages `reg_id=ETH,KEN`; local currency only with one region).
- Dashboard `dix-dash` (port 9000): the DIX_4 frontend (map, charts, table, filter trees, report authoring) on dix. It serves the page and forwards `/geo`, `/ref`, `/dmg`, `/rpt` to the services, so the browser sees one origin and one token (Settings > Login, shared with the embedded Reference module). `api/dash/ui/js/api.js` keeps DIX_4's `Api.*` names and response shapes over the dix routes; the rest of the frontend is DIX_4's, plus: References open the Reference module (`/ref/ui`, embedded), Export offers HTML, Markdown, CSV and JSON besides printing, and each section can be drafted with AI (reviewed before it is used).
- ETL `dix-etl` (CLI, schema `etl`): the DIX_4 ETL as its own dix service - DesInventar geography, effects, hazard rules and datacards into Geography and Damages, at first through their APIs (since 2026-11-12 directly in the database, see DIX_ETL above; new write endpoints: Geography regions / units by level / geometries, guuids generated by Geography; Damages effect dimensions, region links, HIPs join rules, record versions), DTS/DELTA setup, upload, delete and sync. Checked on COL against the live DesInventar API: card versions identical to DIX_4's (51,317 cards unchanged in 71 s), records identical except intended fixes; ALB geography identical to DIX.
- Reports in the dashboard: each query's definition is one short paragraph under its name (target and
  indicator, hazards, places, dates), folded to the top-most selections (a department, not its
  municipalities; "279 units in CUNDINAMARCA, SANTANDER, BOYACA +2 more"); the query's description is
  the author's own note. DIX_4's six scenario functions (Future value, Economic Damage, Economic Loss -
  Workdays, Area and Volume units conversors, SFM Target A) load with `db/seeds/dix4_functions.sql`;
  the ones with `$REF` lookups need DIX_4's `inflation`, `dwelling_prices` and `population` references
  (not in my-dix) or an edit of their `$REF` ids. DIX_4's DaLA damage ratio (`damage_ratio`, 0.2 for
  Colombia 2005-2030) loads with `db/seeds/dix4_damage_ratio.sql`.
- Languages (migration 017): the dashboard's UI strings are in `api/dash/ui/js/i18n.js` (English, Spanish);
  the names of sectors, standard assets, hazards (HIPs) and references are in `dmg.translation` /
  `ref.translation` (migrations 017, 018; a hazard path is rebuilt from its ancestors' names).
  Damages and Reference take `?lang=xx` (the stored name is the fallback) and the dashboard sends its
  language. Spanish loads with `db/seeds/i18n_es.sql`; another language is a copy of that seed with
  its code plus a dictionary in `i18n.js`. A region's own fields (`COL=...`) keep the source's language.
- Reports: formula functions (real-data evaluation, dummy test), calculators, analytics engine (`impact_trend`, `sendai_rates` A-1/B-1, `normalized_by_unit`) logged in `rp_analysis_runs`, AI provider layer (Claude, OpenAI, Ollama) logging drafts in `rp_ai_runs`.

Next increments:

1. Team questions still open: 3 (first analyses / Sendai indicators), 5 (external sources), 10 (event mechanism), 11 (DELTA export path - the ETL keeps DIX_4's upload for now), 13 (data clean-up owner).
