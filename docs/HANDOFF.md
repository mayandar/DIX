<!-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
     Description: Session handoff - decisions, current state and next steps of
     dix, so work can continue in Claude Code (CLI) on this machine. -->

# dix session handoff (2026-10-28)

Start here when continuing in Claude Code: read this file, then `CLAUDE.md` and `README.md`.
Source code: public GitHub repo https://github.com/mayandar/DIX (branch `main`, see section 25).
Architecture proposal (living doc, with diagrams and the team-questions table):
https://claude.ai/artifact/QuLcH5KNPPeXxwy8DJr5p8

**Version 6 (2026-12-05).** This folder is dix 6, the consolidated DIX: DIX_5's work (data reviews up to
2026-12-03, §58) plus the services' API in Rust (`docs/RUST_PORT.md`), the dashboard in `api/dash/ui`
served by `dix-dash`, and DIX_ETL 5.0.0. Sections 1-5 below are the first increment (2026-10-28) and
describe four Python services; the README ("dix - version 6") has the current picture. Later sections
are dated; a later one supersedes an earlier one on the same subject (e.g. §63 replaces the bivariate
map of §27 and §33). Current state and next steps: §65.

## 1. What dix is

Rebuild of the DIX_4 analytics module (`C:\Users\mayan\DEVEL\DIX_4\analytics`, FastAPI monolith)
as four Python services sharing one PostgreSQL/PostGIS database. Each service is its own
process and port and serves REST + MCP (`/mcp`, Streamable HTTP) + `/health` + `/docs`.

| Service | Port | Schema | Owns | Needs |
| --- | --- | --- | --- | --- |
| Reference | 9001 | `ref` | `reference`, `ref_items`, `ref_regions` | Geography (required) |
| Damages | 9002 | `dmg` | records, damages, human, disruptions, HIPs (`groups`, `catalogue`), sectors, assets, humaneff | Geography (required) |
| Reports | 9003 | `rpt` | reports chain, `rp_functions` (formulas), calculators, analytics runs, AI runs, sources, embeddings | everything optional |
| Geography | 9004 | `geo` | `region`, `layers`, `layer_type`, `layer_data`, `laydata_edges` | none |
| Dashboard | 9000 | - | DIX_4 frontend on dix; proxies the four services | all four |

## 2. Decisions taken (team questions)

| # | Question | Decision |
| --- | --- | --- |
| 1 | DSI | Damages analysis target |
| 2 | Reports data access | Read-only database grants (`rpt_reader` on geo, ref, dmg) |
| 4 | LLM providers | Claude, OpenAI, Ollama (residency rules later) |
| 6 | Reference visualization | Own module, embedded in the dashboard |
| 7 | Auth | Built-in tokens (JWT + API keys in `sys.api_keys`) |
| 8 | Hosting | Local PostgreSQL |
| 9 | Regions | One shared database for all regions |
| 12 | HIPs | Only the latest catalogue (`hips2.1.0`) |
| 14 | Ports | 9000-9004 |
| - | Language | Python for everything (browser code stays JS) |
| - | Formulas and calculators | Belong to Reports |
| - | Geography | Fourth service; required by Reference and Damages |

Still open: 3 (first analyses / Sendai indicators), 5 (external sources + licences),
10 (event mechanism), 11 (DELTA export path), 13 (data clean-up owner).

## 3. Current state of the code

First increment done and tested in a cloud copy against the DIX_4 COL dump (51,304 records);
9 pytest tests pass. Details in README "Status".

- `packages/dix_common`: settings (.env), psycopg 3 pool, `AuthMiddleware` + `dix-token`,
  `create_service_app` (REST + MCP same port), `dix-migrate`, migrations 001-004.
- Services: Geography (complete first API), Reference (datasets, best fit, aggregation, map),
  Damages (HIPs, records + validated upsert, summaries), Reports (reports read, formulas,
  calculators, 3 analytics methods, AI layer).
- `db/dix_schema.sql`: clean structure, no data, migrations 001-022 marked applied (regenerated 2026-12-03).
- `scripts/create_dix_db.ps1`: creates my-dix from that file and sets `DB_NAME=my-dix` in `.env`.

## 4. Local environment (this PC)

- `.env` exists in `C:\Users\mayan\DEVEL\DIX_6` with the DIX_4 Postgres credentials
  (localhost:5432, user postgres), `DB_NAME=my-dix`, a random `JWT_SECRET`, `AUTH_MODE=off`.
- **my-dix created (2026-10-28)** with `scripts\create_dix_db.ps1` (migrations 001-004 applied)
  and seeded with basic data copied from DIX: all of `geo.region`, `geo.layer_type`,
  `geo.layers`, `dmg.sectors`, `dmg.assets`, `dmg.humaneff`, `dmg.regeffects`; `geo.layer_data`
  for `admin` + `basins` layers only (88,143 features); `dmg.catalogue`/`groups`/`groups_edges`
  for `hips2.1.0` only (1 / 283 / 1,160). Not copied (event/user data): EMDAT and GDACS groups,
  `hazevents` features, `dmg.layer_group`, records, reference datasets, reports. ~927 MB.
  `uv run pytest` with `DIX_TEST_DATABASE_URL=...my-dix`: 9 passed.
- The existing `DIX` database (DIX_4 data) must stay untouched. Back it up before any
  in-place migration: `pg_dump -U postgres -Fc -f DIX_before_dix.dump DIX`.

## 5. Next steps (in order)

1. ~~Create my-dix~~ done; services start and report healthy on 9001-9004.
2. ~~Seed basic data~~ done (see section 4). Records still to be loaded (ETL, step 7).
3. ~~Damages analysis + OGC~~ done (2026-10-28):
   - `dix_dmg/analysis.py`: one query builder for the six targets (assets, human, sectors,
     records, economic, dsi) x shapes `by-geography`, `by-hips`, `timeseries`, `table`,
     `geography-distribution`, `date-range`, `total`, plus `assets/by-sector` and
     `human/by-humaneffect`, under `/dmg/v1/analysis/{target}/...`. DIX_4's separate
     `totals/*` endpoints became parameters (`geo_level`, `hazard_level`, `temporal_bucket`).
     MCP: `analyze`, `analysis_options`.
   - Intended differences from DIX_4: records filtered by EXISTS and grouped with DISTINCT
     (no fan-out double counting); records without place or current-catalogue hazard kept as
     "not specified" (CRI, KEN, GHA, MUS have no hips2.1.0 hazard at all, so DIX_4 showed
     nothing for them); hips_ids/geo_ids include descendants; human totals skip Sendai
     disaggregations unless asked; places grouped by id, not by name (DIX_4 merged e.g. the
     two ALBAN); `top` ranks by the chosen metric; `geo_level` is a number (DIX_4 lay_ids
     such as `COL_lev1` are still accepted).
   - Verified case by case against DIX_4 on COL: 166 of 172 identical, the other 6 are the
     differences above. `scripts/make_verify_db.sh` rebuilds the throwaway `my-dix-verify`
     database (schema + COL records copied read-only from DIX) used for this; it still exists.
   - OGC: shared `dix_common/ogc.py` (+ `dix_common/cql.py`, CQL2-text). Collections:
     `/dmg/v1/ogc` sectors, assets, human, economic; `/geo/v1/ogc` hazevents;
     `/ref/v1/ogc` reference. Feature ids are `<record>:<item>:<geo_id>:<hip_id>` (DIX_4 used
     `<record>:<item>`, not unique for records with several places/hazards).
   - Note for step 7: DIX `records` has a `comments` column that `dmg.records` lacks.
   - The dashboard (step 6) must move from `/api/analysis/...` to these routes; the response
     field names are DIX_4's (`asset_id`/`humaneff_id`, `asset`, `value`, `bucket`, ...).
4. ~~Reference import + visualization~~ done (2026-10-29):
   - Endpoints: `GET /ref/v1/meta`, `POST /references` (id from the name), `DELETE /references/{id}`
     (409 while a child reference or a Reports scenario/function input uses it), `GET /references/{id}/top`,
     `GET /references/{id}/series?geo_id=`, `POST /import/preview`, `POST /import/resolve-geography`,
     `GET /import/geography-search`, `POST /references/{id}/import` (all writes need `ref:write`).
     MCP: `top_reference_values`. Matching and parsing are SQL-free in `dix_ref/csv_import.py`.
   - Changes from DIX_4's wizard: wide CSVs (one column per year); a parent column (all 1,122 COL
     municipalities match by name with the department, 73 repeated names are ambiguous without);
     accents/case ignored and leading zeros tolerated in codes; `1.234,5` and `2018-2020` parsed;
     duplicate rows skipped; a dry run before writing; import **merges** by place and years instead
     of appending duplicates (or `replace_all`); geo_map ids must be admin units of the region.
     Vocabularies checked (DIX_4's, plus `disagg_function=equal`, already used by 2 references).
   - Bug fixed in `aggregate()`: rolling up combined every deeper level, so a dataset with level 1
     and level 2 values counted twice; now only the shallowest deeper level per unit is used.
   - `/ref/ui` (static files in `dix_ref/ui/`, mounted by `create_service_app(ui_dir=...)`; the
     files are public, API calls send the token from the Token dialog or a `dix-token` postMessage).
     Checked with Playwright on Edge against `my-dix-verify` using the DANE population CSV
     (5,610 rows by names): 2020 country rollup = 50,390,790, same as DIX. `my-dix-verify` keeps
     the `e2e_pop` reference from that check.
5. ~~Reports~~ done (2026-10-29):
   - Authoring (`queries.py` writes, `models.py` validation from DIX_4's rules): reports, sections
     with `order` + move, queries, results, scenarios + detail, citations, functions delete,
     automatic sync with next-period sections (`periods.py`). FKs cascade, so deletes are one statement.
   - Reports never imports Damages code: `peers.py` calls the Damages REST API, forwarding the
     caller's Authorization header (MCP/background calls use `RPT_PEER_TOKEN`). `results.py`
     replays a stored query per result kind (DIX_4 fetchResultData mapping); data is never stored.
   - `scenarios.py`: run/integrate ported; same output as DIX_4's `run_scenario` on the 3 COL
     scenarios, except that a reference with no value at the place or its ancestors now falls back
     to the Reference service's rollup of the children (rpop_dane for Colombia 2018: 48,258,494, the
     exact municipal sum; DIX_4 gave null). Legacy DIX data kept readable: `mode` queries,
     `filter.conditions` queries (run unfiltered, flagged), styles without `kind` (400 like DIX_4),
     results pointing at deleted scenarios (400 naming it).
   - `exports.py`: json (re-importable, ids remapped incl. scenario results), markdown, standalone
     html (bars + line charts, prints to PDF), csv of every result row.
   - `agent.py`: `POST /sections/{id}/draft` gathers facts (totals, each result recomputed,
     scenarios, related text from search) as logged tool calls, one completion, then flags numbers
     not supported by the facts at the precision written ("2.5 million" ok for 2,533,424).
     Review with `apply` writes the (optionally edited) text into the section.
   - `search.py` + migration 005: pgvector is not installed on this server, so `rp_embeddings`
     stores `real[]`; search is semantic with EMBEDDING_PROVIDER (OpenAI/Ollama; Claude has no
     embeddings API), else Postgres full-text. Reindex with `POST /rpt/v1/search/reindex`.
   - Migration 006 (Damages): statistics on the event-date expression. Without them the planner
     estimated 1% of records per date filter and nested-looped: a 20-year assets query took 21 s,
     now 0.07 s; the 172 analysis comparison cases went from 105 s to 46 s with the same results
     (two differ only by float rounding). `refresh-views` now also runs ANALYZE.
   - `create_dix_db.ps1` now runs `dix-migrate` after loading the snapshot (005, 006 are newer).
   - Verified on `my-dix-verify` with DIX's 6 COL reports copied in (it keeps them, plus all
     functions, references and COL reference values).
   - Inflation fix (2026-10-29): `inflation` had every Colombia year twice (percent and fraction;
     Laos percent only) and function `1000` "Future value" compounded the mixed average as a
     fraction (4.6e42). `db/fixes/2026-10-29_inflation_fix.sql` drops the 52 fraction twins and
     divides the average by 100 (undo: `..._inflation_restore.sql`, written from DIX before the
     fix). Applied to `my-dix-verify` (1985 -> 2026 factor now x89.7 at 11.6 %/yr); **not yet applied
     to DIX** (the user runs it). dix `$REF` year ranges now return one value per year.
6. ~~Dashboard~~ done (2026-10-29): `services/dashboard` (`dix-dash`, port 9000).
   - `main.py` serves `ui/` and forwards `/geo`, `/ref`, `/dmg`, `/rpt` (`DASH_*_URL`), so page,
     API and the embedded Reference module share one origin: no CORS, one token in localStorage
     (`dix.token`, also read by `/ref/ui`). It checks no token itself.
   - `ui/` is DIX_4's `frontend/` copied; `js/api.js` is rewritten and keeps every `Api.*` name and
     DIX_4 response shape: analysis -> `/dmg/v1/analysis/{target}/...` (DIX_4's totals/* are the
     same routes with geo_level / hazard_level / temporal_bucket), filter trees built in JS from
     `/dmg/v1/sectors|assets|human-effects?reg_id=`, `/dmg/v1/hips/tree` (records_total > 0) and
     `/geo/v1/regions/{reg}/tree` (orphans under "Unknown / Unlinked", as DIX_4), geometries from
     `/geo/v1/geography/features` in batches of 250, reports -> `/rpt/v1/...`.
   - Damages additions for it: `GET /dmg/v1/regions` (regions with records), `sectors` / `assets`
     with `reg_id` (used in the region; assets carry `sector_name`, several `sector_id`s).
     Unnamed human effects (victims, relocated, COL extensions) are labelled from their description.
   - Frontend changes beyond api.js: References = embedded `/ref/ui` (DIX_4's reference detail,
     map and CSV wizard removed from reports.js); Export menu (print, html, md, csv, json);
     "Draft with AI" per section (facts, draft, flagged numbers, accept and apply / reject);
     Settings > Login opens a token dialog (also on any 401/403); OGC URL points at
     `/dmg/v1/ogc`; DSI by-hazard honours the hazard level.
   - Checked with Playwright on Edge against `my-dix-verify` (all five processes): dashboard, human
     target, reports mode (Mortalidad), html export, draft facts, embedded references - no console
     errors, no failed requests. `tests/test_services.py::test_dashboard` covers the proxy.
   - Found while testing: building the iframe with innerHTML turned `&reg_id` into the `&reg;`
     entity; build URLs into elements, not HTML strings.
7. ~~ETL~~ done (2026-10-29) as its own dix service, not a patch of DIX_4's ETL (user decision):
   `services/etl` (`dix-etl` CLI, schema `etl` via migration 008; DIX_4's `etl/` is untouched).
   Decisions: scope = import + DTS/DELTA upload; state in schema `etl`; Geography write endpoints
   added; CLI only (no server).
   - Writes only through APIs. New Geography writes (`geo:write`): `PUT /regions/{reg}`,
     `PUT /regions/{reg}/levels/{n}/units` (guuid = parent + next 5 digits, fullname built),
     `PUT /regions/{reg}/levels/{n}/geometries`. New Damages (`dmg:write` / read):
     `GET /effects/catalog`, `PUT|DELETE /assets/{id}`, `PUT|DELETE /human-effects/{id}`,
     `PUT /regions/{reg}/effects` (replace; links with data kept), `GET /hips/rules`,
     `POST /hips/{id}/join-rules`, `GET /regions/{reg}/record-versions`; records take `comments`
     (migration 007) and validate human effect and sector ids.
   - Ported: extract (DI.net API), translation (cache in `etl.translations`), effects
     classification, HIPs rule learning and matching, geography (+ shapefiles with pyshp, no
     GDAL), datacards -> `PUT /dmg/v1/records`, DTS geofiles, DELTA setup / disrecords /
     deleteDR / syncDR (DELTA ids in `etl.delta_ids`, report in `etl.runs` and ETL_REPORTS_DIR).
   - Intended differences from DIX_4: only new or changed cards are sent (same MD5 card_version,
     so DIX data counts as current), re-imports update all fields and children; human effects
     stored only when reported (DIX_4 stored a 0 row per integer effect); HIPs matching ranks
     exact rules first (DIX_4's "%=RAIN%" picked another region's "KGZ=RAIN WITH HAIL", "FIRE"
     landed on Explosion); without a translator an existing region effect keeps its kind; one
     DELTA upload per record (not per place x hazard); invalid dates handled at upload as DIX_4.
   - Verified on `my-dix-verify` with the live local DesInventar API (http://localhost:8081):
     COL hazards (38 with rules), effects (links = DIX's + 3 base links DIX never re-linked),
     datacards (51,317 cards unchanged in 71 s; a rewritten page matches DIX except comments DIX
     lacked and the HIPs fixes), ALB geography (820 units identical to DIX; geometries from a
     shapefile zip, same area); DELTA against a local mock server only (payloads as DIX_4).
   - Not done: a real DELTA server was not called (by design); no LibreTranslate server was
     running, so new non-English effect names were not translated in these tests.
   - Review fixes (2026-10-30, user decisions), service named **DIX_ETL**, version 5.0.0,
     Copyright UNDRR 2026 "Delta importation middleware", GPL-3.0-or-later (`services/etl/LICENSE`):
     - DesInventar is imported once; DIX is then the system of record. `datacards` sends only
       cards with no record in DIX (never overwrites), and refuses to run after a finished
       import (done, all pages, no failed card). Supersedes "only new or changed cards" above.
     - HIPs: only global / own-region rules match; empty label and event match nothing; no rule
       -> Societal type (level 1, code SO), record published. New rules: English name (via
       LibreTranslate) scored against HIP name, keywords, description (`hazards.best_hip`);
       unmatched codes are not stored, so a later run with a translator can still find them.
     - DELTA: invalid dates sent as the safe date (year / year-month), record stays published
       (no demotion in DIX), original in `legacyData.ORIGINAL_DATE`. No duplicates: sub-items
       recorded as accepted (kinds sector_record, damage, disruption, human), record kind
       `incomplete` until all are in DELTA; only connection failures and 429/502/503 retried.
       `deleteDR` deletes only ids in `etl.delta_ids`.
     - Regions: `--register` (checks DesInventar) is required; ISO3 ids; advisory lock per region;
       stale `running` runs closed as interrupted.
     - LibreTranslate only (googletrans and NLLB removed). Original names kept (no apostrophe
       stripping). Shapefiles converted to WGS84 from `.prj` (pyproj). Counts rounded (half away
       from zero). DTS GeoJSON: RFC 7946 FeatureCollections (empty `features` when no geometry,
       ring orientation), geometries fetched by id (no 20,000 cap).
     - Not changed: migration 008 keeps its OSSO header (applied migrations are never edited).
8. ACAPS references (2026-10-31): `dix-ref-acaps` (`services/reference/src/dix_ref/acaps.py`, SQL in
   `queries.py`: `country_units`, `set_reference_source`, `replace_items` now writes `categories`).
   Account in `.env` (`ACAPS_USER` / `ACAPS_PASSWORD`); see README "ACAPS references".
   - Imported into my-dix: 26 references, 17,339 values. INFORM Severity (`acaps_isi` + 5 sub-scores,
     2019-2026), Humanitarian Access (`acaps_access` + P1-P3, 2020-2026), access events per admin 1
     and country (`acaps_access_events`, sum), 13 country indicators under `acaps_country_indicators`,
     risk list (`acaps_risks`). All global (no `ref_regions`), reftype vulnerability, citation and
     `ext_reference` name the ACAPS endpoint and retrieval date.
   - Choices: country value = the crisis ACAPS flags `country_level` (else the most severe); one
     value per year = latest month, monthly series in `categories.monthly`; ACAPS `RKS` = `XKX`.
   - Admin 1 matching: by name/code, then a strict close spelling (same words, each close).
     ~700 ACAPS admin 1 names stay unmatched (counted at country level only): the region has no
     level 1 in DIX (PHL, AFG, COD, SDN, IND, THA, ...), DIX names are in local script (MMR, YEM,
     SYR, IRN, ARM, EGY), or the levels differ (LKA districts vs provinces, MWI, RWA).
   - Open: confirm ACAPS terms of use for redistribution; schedule a monthly run.

## 9. UN population references (2026-10-31)

`dix-ref-unpop` (services/reference/src/dix_ref/unpop.py) imports UN WPP 2024 from the open CSV
files (the Data Portal API returns 401 without a token; same WPP data). In my-dix: 27 references
(`unpop_*`), 553,581 values, 203 countries x 1950-2050 (estimates to 2023, medium projections
after). 34 WPP areas have no DIX region (territories). Open: urbanization indicators (portal
API, token needed), subnational population (not in WPP; would need census / WorldPop data).

## 10. World Bank economic references (2026-10-31)

`dix-ref-wb360` (services/reference/src/dix_ref/wb360.py) reads WDI from the Data360 API
(`/data360/data?DATABASE_ID=WB_WDI&INDICATOR=WB_WDI_<code>`, 1,000 rows a page by `skip`, no key).
In my-dix: 22 indicators + group `wb_economic_indicators`, 179,045 values, 198 countries,
1960-2025. Regions without data: NIU, TKL, VAT, WLF. Open: use `wb_gdp_usd` /
`wb_exchange_rate` in Damages economic analysis (loss as % of GDP, LCU -> USD).

## 11. FAOSTAT references and DALA (2026-11-01)

`dix-ref-fao` (services/reference/src/dix_ref/fao.py): FAOSTAT bulk files (API needs a token),
10 references + group `fao_agriculture`, 71,291 values, 192 countries. `examples/claude_mcp_demo/
dix_dala.py` (`uv run dix-dala ETH`): damage and loss assessment through MCP only (Damages assets
C2C, C2L, C4, C5A-C valued with fao_* and wb_gdp_usd). Ethiopia 1993-2025: US$ 4.2 bn central
(3.4-5.2 bn). Findings to act on: asset `economic` values in ETH records mix birr and US$; ETH
crop records classified "Environmental" (e.g. serial 29446, Oromiya 2015) look like drought and
should be reviewed in the HIPs mapping; SNNPR 2013 and 2018 carry identical crop areas
(105,449 ha, possible duplicate).

## 12. Subnational population, COD-PS (2026-11-02)

`dix-ref-codps` (services/reference/src/dix_ref/codps.py): OCHA COD-PS from HDX (`cod-ps-<iso3>`,
CSV per admin level), 5 references `codps_population*`, merged per country. Ethiopia imported
(2022, CSA figures): 13 of 13 regions and 59 of 92 zones matched; total 102.5 M against UN WPP's
125 M for 2022, so rates per person from it run about 18% above UN-based ones. Unmatched ETH zones
differ in structure or name (Tigray "Central/Eastern...", Afar "Awsi /Zone 1"): use `--alias`.
ETH weredas (level 3) match 490 of 1,084 by exact name and are not imported by default. DIX
Geography has no boundaries for Sidama, South West, South and Central Ethiopia (only SNNPR's
pre-2020 outline), and Harari appears twice (codes 13 and 99, the second without geometry).
The Ethiopia infographic is two linked pages built by `examples/claude_mcp_demo/infographic/build.py`
(shared common.css / common.js, page sources, data/*.json extracted from DIX through MCP):
`ethiopia_human_effects.html` (artifact "Ethiopia Disaster Human Effects") and
`ethiopia_economic_damages.html` (artifact "Ethiopia Disaster Economics": DALA against sector value
added). Both use `codps_population` for regional rates.
The Colombia version, in Spanish (2026-11-03), is `infographic/colombia/` (`build.py`, Spanish
`common.js`, page sources, data/*.json): `colombia_efectos_humanos.html` (1970-2017) and
`colombia_danos_economicos.html` (DaLA 1991-2017, the first FAOSTAT price year). Damaged houses
count at 10/20/30% of replacement; schools and health centres cost 40x and 60x the year's GDP per
capita. Two implausible records are left out of the DaLA (1998-0023 Arauca, 2.5 M animals;
UNGRD-01494 Cauca, 2.3 M ha), and so are roads (C5C_road "km" are not km).
HDX answers the COL COD-PS CSVs empty (202). `dix-ref-codps` now falls back to the previous file
when a download is empty, but the 2024 files came back empty too, so Colombia uses DANE instead.
DANE population is now in my-dix (2026-11-03): `rpop_dane` copied from DIX_4 (database DIX, read-only)
through the Reference API (`POST /references`, `PUT /references/rpop_dane/items`): 65,076 municipal
values, 1,122 municipalities, 1985-2042 (DANE projections and back-projections, CNPV 2018), sum
rollup to departments and country (2018: 48,258,494; 2020: 50,390,790, same as DIX_4).
Minimum wage (2026-11-03): `db/seeds/col_minimum_wage.sql` (and .csv) loads `col_min_wage_monthly`
and `col_min_wage_daily`, 1978-2026, monthly values and decrees from Estrategias Tributarias, daily =
monthly / 30 rounded to the cent; 2026 = 1,750,905 COP (two decrees listed, source not checked
against the official decree).
Colombia pages rebuilt (2026-11-03) with both:
- Department rates come from `rpop_dane` (MCP `aggregate_reference`, level 1, each year 1985-2017).
  Human page: affected per 1,000 and deaths/displaced/houses destroyed per 100,000 a year, 1985-2017
  effects over the sum of yearly DANE populations (person-years); the map opens on them, 1970-2017
  totals stay as buttons. Chocó leads (216 affected per 1,000 a year). Economic page: US$ per
  inhabitant a year per department, 1991-2017 (Chocó US$61). National rates still use UN WPP (DANE
  2017: 47.4 M against UN 48.1 M); a data note says the two are not interchangeable.
- House value = VIP (Vivienda de Interés Prioritario) cap: 70 monthly minimum wages before 2019, 90
  from 2019 (`col_min_wage_monthly` / `wb_exchange_rate` of the year): US$5,800 in 1991, US$17,500 in
  2017. Since the DaLA ends in 2017, every year uses 70. Central total US$10.6 bn (range 6.3-15.4),
  housing 72%; with 90 wages throughout it would be US$12.8 bn (was US$10.7 bn with 3x GDP per capita).
- The extraction scripts (MCP pulls into col_split.json, then the data/*.json build) live outside the
  repo; `infographic/colombia/data/*.json` holds their output, and `build.py` only assembles pages.
  Published: human https://claude.ai/artifact/NcE57gC2jzwynV8BNDvCFS, economic
  https://claude.ai/artifact/8X9ZmbDbJFBsNALHZUKjb8 (republish to the same slugs).

## 6. Gotchas learned

- `mcp` Python SDK is **2.x**: `from mcp.server.mcpserver import MCPServer` (FastMCP was renamed);
  client is `from mcp import Client`. Pinned `mcp>=2.3,<3`.
- `dmg.human` holds Sendai disaggregations (`_adults`, `_children`, `_female`, `_poor`...) next to
  totals; summing all rows double counts. Use `dmg.record_impacts` (refresh after imports).
- `records.year/month/day` are dirty; always use `EVENT_DATE_EXPR`.
- `guuid` = admin hierarchy (5 characters per level); admin levels from `lay_id`
  (`<REG>_country` = 0, `<REG>_levN` = N).
- `reference` has an `options` column, not `linktags` (DIX_4 docs mention linktags).
- One FK stays NOT VALID after migrating DIX_4 data: `dmg.groupsrecord_grp_id_fkey`
  (records pointing to missing hazards) - listed in `sys.unvalidated_constraints`.
- Postgres sums of bigint return `numeric` (Decimal); cast to `float8` in SQL for JSON/MCP output.
- Windows: run everything from the dix folder so `.env` is found; `uv` manages Python 3.13.

## 13. HIPs classification review (2026-11-02)

All 871,595 records checked against the DesInventar event and cause in `groupsrecord.grp_info`
(794 event names reviewed; files in `docs/reviews/`: `hips_review.html`, `hips_review_combinations.csv`,
`hips_review_proposed_rules.csv`). 76.3% correct; 10.2% Societal fallback for a named hazard; 8.0% vague
(mostly epidemics whose cause names the disease); 2.4% imprecise sibling; 2.1% wrong. Causes:
(1) no rule matched; (2) rules learned by `best_hip` from HIP descriptions (e.g. IDN=LANDSLIDES -> Rain,
*=CHOLERA -> Classical Swine Fever, PAK=BREACH -> Data Breach, FORESTFIRE -> technological Fire in 12
databases); (3) the cause is not used for diseases; (4) bug in `hazards.py` `Hips.match`: a blank cause
builds `?EVENT>%%`, which matches every cause rule (ETH "OTHER" -> Environmental: the US$1.2 bn DALA
"Environmental" crop losses).
- **Applied 2026-11-02** (all 357 items approved, `docs/reviews/hips_corrections_for_approval.md`):
  `hazards.py` fixed (blank cause, own-region over global, cause refines same-type HIP,
  `best_hip` min score 60), `grp_info` gets `,label=CODE`, new `dix-etl -d reclassify [--dry-run]`;
  Damages: `DELETE /hips/{id}/join-rules?rule=`, `GET|PUT /regions/{reg}/hazard-links`.
  135 rules removed, 576 added (92 cause rules), plus ALB=STRUCTURE (Tunnel Failure) and
  MWI=RAIN STORM (Freezing Rain) surfaced by the precedence change; 198,407 records moved,
  871,033 links relabelled; re-graded 99.0% correct. Backups: `db/backups/2026-11-02_*.csv`
  (rules, groupsrecord). Review scripts: `docs/reviews/tools/`. Ethiopia DALA rerun ("OTHER"
  US$1.2 bn now Societal = unknown hazard) and both Ethiopia pages republished.
- **Restart `dix-dmg`** to serve the new endpoints on 9002 (the reclassification ran against a
  second instance on 9012, same database). Tests: 18 unit tests pass.
- **Natech -> Technological (2026-11-02, user decision):** the global rule `=ACCIDENT` moved from
  Natech (hips210_78660, a technological accident triggered by a natural hazard) to the
  Technological type (hips210_1044); 8,679 generic accident records in 45 regions reclassified
  (dry run first: no other move). Natech now has no rule and no records. Backups:
  `db/backups/2026-11-02_natech_*.csv`.

## 14. Several regions in the analysis dashboard (2026-11-02)

Damages: `reg_id` takes one region or several comma separated (`ETH,KEN`) in every
`/dmg/v1/analysis/...` route and in `/hips/tree`, `/sectors`, `/assets`, `/human-effects`
(`queries.regions_of`, `analysis._regions`); records of all of them are analysed together.
`analysis/options` merges admin levels by number (lay_id = the number, label "Level 1: Region /
County"); `currency=lcu` is refused with several regions (local currencies cannot be added).
Single-region calls are unchanged (Reports, MCP). Dashboard: the Settings menu's Region select
is a multi-select with search (`#regionPicker`, saved as "ETH,KEN" in localStorage `dixRegion`);
the geography tree has one country branch per region, hazard events are fetched per region,
LCU is disabled with several regions; Reports and the Reference module use the first region.
Checked in Chrome with Ethiopia + Kenya (map, charts, levels; no console errors).

## 15. Ecuador boundaries (2026-11-02)

ECU had no geometries below the country (also none in DIX), so the dashboard map was empty.
Imported with `ETL_MAPS_DIR=<dir> dix-etl -c ECU -d geography` from the DesInventar maps zip
(`http://localhost:8080/maps/ECU.zip`, 30 MB: geolevel00/01, nivel03, no .prj, lon/lat):
25 provinces, 224 cantons, 1,228 parishes, all matched by code (4 extra parish codes
230250-230253 unknown). Fix needed first in `geography.py`: DesInventar .dbf files are Latin-1;
the reader now uses the .cpg encoding or replaces undecodable bytes (only the code column is read).
Other regions still missing boundaries (e.g. LAO 8,680 units, PRT, IDN, MAR, UGA, ETH partly):
same command if 8080 serves their zips.
- **All regions (2026-11-02):** `dix-etl -c REG -d geography --only-missing` (new flag: fills only
  units without a boundary) for the 55 regions whose zip is on 8080 (XKX has none). geography.py now
  also reads shapes one by one (corrupt records skipped and counted as unreadable_shapes; BOL, PRT).
  Not imported: AGO (geometries outside lon/lat after the .prj conversion), EGY and TTO (projected
  coordinates without .prj), CRI and IRQ (listed shapefiles not in the zip), MDV (no shapefiles listed);
  many other regions keep a few units with no shape in their DesInventar maps.
- **AGO (2026-11-06):** its .prj files say WGS84 but the coordinates are UTM 33S metres (my-dix held them
  unconverted, tagged 4326). New `--source-crs` overrides a wrong .prj: `dix-etl -c AGO -d geography
  --source-crs EPSG:32733` -> 18 / 162 / 559 units in lon/lat, union within 0.28% of the country outline.
  Then (SQL): deleted 8 junk level-3 units from DesInventar's list (code and name swapped, guuids
  00003-00010, no parent, unreferenced; the real communes exist) and repaired the 51 self-intersecting
  polygons with ST_MakeValid (polygons kept). AGO: 18 / 162 / 559 units, all with a valid geometry.

## 16. Analytics assistant: the dashboard's AI Prompt over MCP (2026-11-02)

`services/reports/src/dix_rpt/assistant.py` + `POST /rpt/v1/ai/ask` (write scope): the question and
the dashboard context (regions, target, filters with names, levels, lang) go to the configured
provider; the model reaches DIX only through the Geography, Damages and Reference MCP servers
(Claude: SDK `tool_runner` with `async_mcp_tool`, adaptive thinking from Claude 4.6 on; OpenAI and
Ollama: the same tools as function calls in a loop). A fenced `dix-view` JSON block in the answer is
split off, validated (`extract_view`) and applied by the dashboard (`applyAnalysisView` in app.js, now
also used by reports.js "open query in dashboard"; it also checks the Target radio). Runs are logged
with `ai.record_run` (task `ask`, tool calls in `tools_called`). Dashboard: AI Prompt -> answer panel
(safe Markdown, tool list, model/tokens/run, Copy, provider select, Escape closes).
Checked: MCP sessions (20 tools), tool calls incl. analyze with ETH,KEN, a scripted model end to end
(answer, view, logged run), error unwrapping, the "no provider" message in Chrome, view applied in
Chrome. Then checked with a real model: `.env` has ANTHROPIC_API_KEY (pasted in chat by the user -
rotate it) and ANTHROPIC_MODEL=claude-opus-5-5; one question took 40 s, 8 MCP calls, and returned a view. The Anthropic SDK was added to the Reports `ai` extra (`anthropic[mcp]>=2.3`) and installed
with `uv pip`; run `uv sync --extra ai` when the services are stopped.

Update (2026-11-02): the answer is written in the question's language (not the dashboard's); the
prompt asks for a dix-view on every data question (with the headline human-effect ids), and the
panel shows the built Query (names, from aiContext after applying) and the Matching results (first 10
rows of the refreshed results table, "See all results" scrolls to it); no view -> a note says so.
Checked in Chrome with a scripted answer; a real run failed: the Anthropic account has no credit.

## 17. GDACS hazardous events (2026-11-02)

Events are a Damages catalogue, not a Reference set and not HIPs groups: migration 009 adds
`dmg.events` (one row per source event, id `gdacs:<TYPE>:<eventid>`, HIP, alert, severity, dates,
countries, the DIX regions among them, raw record in `data`, `footprint_status`) and
`dmg.event_records` (event <-> record links, candidate/accepted/rejected - empty, recommendation 4).
Footprints are Geography's: `PUT /geo/v1/regions/{reg}/hazevents` upserts features into the
`<REG>_haz` layer (laytype hazevents, guuid `hz:<event_id>:<REG>`), so the dashboard Layers overlay
and the OGC endpoints show them. Damages reads: `GET /dmg/v1/events`, `/events/{id}`, MCP `list_events`.

Importer `services/damages/src/dix_dmg/gdacs.py` (`dix-dmg-gdacs`, needs `uv sync`; until then
`python -c "from dix_dmg.gdacs import run; run([...])"`). GDACS types -> HIPs: EQ hips210_78531,
TC hips210_78622, FL hips210_94492, VO hips210_1069, DR hips210_78600, WF hips210_78521. Year lists
are cached in `.cache/gdacs/list` (current and last year always re-fetched); `--footprints only`
resumes where it stopped (`footprint_status` NULL = not fetched; done / none / error).

Full import (2026-11-02): 159,505 events, 200 DIX regions touched:
EQ 115,413 (1994-, 93,880 in DIX regions), WF 33,386 (2021-), FL 8,693 (1985-), TC 1,505 (2008-),
DR 272 (2017-), VO 236 (2011-). Footprints: only Orange and Red events in DIX regions (1,523, the
user's choice); Green events (~135k) have footprint_status NULL and can be fetched later with
`--footprints only` (`--workers`, default 4 parallel fetches). Dashboard hazEvents shows at most 500 per region.
Next: recommendation 3 (Reference indicators derived from events) and 4 (record linking).

## 18. Effects review: region-defined effects (2026-11-02, applied)

Review of the countries' own DesInventar effects (552 region human effects in 40 regions, 4,188 region
assets; the 52 standard effects are fine): `docs/reviews/effects/` (proposals.py -> effects_proposals.csv,
effects_corrections_for_approval.md, page https://claude.ai/artifact/LH53fJWijpViHFg8jHrZSh). The user
confirmed all 198 items plus rule S. Backups: `db/backups/2026-11-02_effects_*.csv`.
- **Rule S (migration 010)**: `dmg.record_impacts` and the human analysis without humaneff_ids
  (`analysis.HEADLINE_EXCLUDE_RE`) use standard effects only; region effects (`<REG>=var`) were summed
  into their type (MNG deaths 4,550,602 of which 4,549,838 livestock -> now 764; LKA injured 393M relief
  payments -> 24,263; ESP evacuated/injured were exact copies; breakdowns by sex/age added on top).
  Region effects stay selectable one by one. Migration 010 repeats the index line (harmless NOTICE).
- **Corrections** (`docs/reviews/effects/apply.py`, one transaction): 83 type fixes (KHM, MMR, MNG, MOZ
  óbitos, YEM, IDN, SWZ/ZMB men_injured...), 82 not-a-count (rates, MOZ yes/no flags, payments, ages,
  places, dates, relief items: otherhuman + note "[not a count of people: out of totals]"; TZA rates and
  MOZ flag assets unlinked), 27 human -> region assets (livestock: heads destroyed, MMR values -> economic;
  YEM bridges), 3 ESP copies (note; deaths asset unlinked), 3 assets -> human (ECU families, MOZ students).
- **DIX_ETL** `effects.human_type`: animals and bridges -> asset, NOT_A_COUNT -> otherhuman, more words
  (óbito, missed/lost/disappeared, burnt/ill/medical, refugees/transferred, suffer); an effect whose
  description carries the review note keeps its otherhuman type on re-import.

## 19. Assets to sectors review (2026-11-02, applied)

`docs/reviews/effects/` (sectors.py classifier, sector_proposals.py -> sector_proposals.csv,
sector_corrections_for_approval.md, apply_sectors.py; page https://claude.ai/artifact/SZzkjjDqjzfeXPy29gCV9y).
The user confirmed all 3,794 items plus rule A. Backup: `db/backups/2026-11-02_assets_all.csv`.
- **Rule A (migration 011)**: `dmg.assets.kind` = asset | metadata | money | indicator | people | relief |
  response. `dmg.record_impacts` and the assets analysis without asset_ids count kind 'asset' only
  (an IDN id field made the asset total 1.25e20; ESP UTM coordinates, AuxID, insurance amounts...).
  AssetIn (PUT /assets) takes `kind` (default asset).
- **Applied**: 2,540 sectors (all region assets were Cross-cutting 04; standard DELTA items dis352-484 to their
  sectors; C5C_road Productive -> Transportation; C5C -> Infrastructures 03), 15 livestock measures
  hectares -> units, dis20 Chick peas parent C2L -> C2C, 1,237 kinds; plus 14 money fields the list missed
  (ESP Importe*, KHM "Est. USD", JAM budget), applied under rule A after approval as items 3795-3808.
  The proposed measure change for dis20 was a proposal error (a crop) and was skipped.
- **DIX_ETL**: `dix_etl/sectors.py` (copy of the review classifier); `effects.classify` gives new region
  assets their kind and sector instead of Cross-cutting. Existing assets are left as they are on re-import.
- Results: ESP asset total 55.9e9 -> 682,696; IDN 1.25e20 -> 62.2M. 33 region assets with data stay 04 ("other").

## 20. Standard human effects: variables, names and headline rules (2026-11-02)

Review of the 52 standard human effects (DesInventar eff_* fields and the Sendai ext_* fields per region).
- **Names**: 48 renamed to one pattern ("Deaths 0-14", "Injured or ill - female", "Living in destroyed
  dwellings", "Directly affected (victims)", "Indirectly affected"...); many had none or "Indi"/"B5".
  Backup `db/backups/2026-11-02_humaneff_standard_names.csv`. Types unchanged: evacuated/relocated stay
  "displaced" (Reports' displaced metric and the DELTA export use it).
- **Migration 012 (user approved H1, H2)**, stored values unchanged; `analysis.HEADLINE_HUMAN_SQL` is the
  shared formula (the migration was generated from it):
  H1: b4+b5 count only above "victims" (b4 <= victims in 97% of 7,886 shared records), b3 only above
  "indirectly affected": directly affected 192.8M -> 179.8M, indirect 748.0M -> 745.8M.
  H2: deaths/missing/injured totals are at least their breakdown sums (sex or age): +37,653 deaths
  (426 records had breakdowns and no total), +59,363 injured, +670 missing.
  Chosen effects (humaneff_ids) keep stored values, except a2a_tot/a3a_tot/b2_tot which use H2.
- **Not changed (user's choice)**: SOM record 1331 (Lughaye drought 2022) indirectly affected 63,002,069,
  3.5x Somalia's population. Other implausible local values (TUR Golcuk 15.8M, IDN Banjar 4.2M x2, MEX
  Iztapalapa 5M x6...) need subnational population to be proven; not changed.

## 21. UNGRD RUD damnificados (2026-11-04)

`services/damages/src/dix_dmg/rud.py` (`dix-dmg-rud`, script added to services/damages/pyproject.toml;
needs `uv sync`, else `uv run python -m dix_dmg.rud`). Reads the RUD portal's "Reporte consolidado de
afectación" .xlsx with the standard library (no openpyxl). Files of 2026-11-04 in `.cache/rud/`:
sismo 2026 (409 rows, 10/08/2026), temporada de lluvias 2026 (213), temporada seca 2026 (31): 653
records, 1,331,362 personas (victims), 600,008 familias, 25,449 houses destroyed, 150,092 damaged;
TOTAL rows match the row sums. COL had no records after 2018 before this.
Mapping (user: personas = directly affected, source UNGRD-RUD): see README "UNGRD RUD damnificados".
Places checked against the live COL tree: 527 of 541 municipalities exact, 13 by alias, Guachené
(not in DIX geography) -> Cauca department. Checked offline (parsing, matching, bodies, dry-run path);
the import itself is run by the user (`--dry-run` first).

## 22. UNGRD yearly emergency reports 2017-2025 (2026-11-04, imported)

`services/damages/src/dix_dmg/ungrd.py` (`dix-dmg-ungrd`; new deps `xlrd`, `msoffcrypto-tool` in
services/damages/pyproject.toml, uv.lock updated, installed in .venv with `uv pip` because `uv sync`
cannot replace the running dix-dmg.exe). Source: the portal's "Consolidado de atención de emergencias",
9 .xls files 2017-2025 in `.cache/ungrd/` (2019-2022 carry Excel's default write protection).
Mapping in README "UNGRD yearly emergency reports"; PERSONAS = `victims` as RUD (the DesInventar UNGRD
cards to 2018 used indirectly affected; the headline affected total adds both).
Imported into my-dix: 42,913 records, source UNGRD-EMERGENCIAS, 0 errors, views refreshed; a second
dry run finds all unchanged. Per year: 2017 448 (2,883 rows skipped: same date, municipality and HIP
as a DesInventar card), 2018 3,483 (6 skipped), 2019 4,435, 2020 3,804, 2021 3,945, 2022 4,555,
2023 5,151, 2024 10,587, 2025 6,505. Places: 42,338 by DIVIPOLA, 3,279 by name, 13 by unique
municipality name, 172 department-level ("DEPARTAMENTO"), 3 abroad skipped (Peru, Iraq-Iran, Pacific).
DIX Geography spells Sogamoso "Sogamosos" (alias in `ungrd.Units`; fix the name in Geography).
Open points:
- The reports include accidents (road, mining, river, air: Technological HIPs) and drownings,
  CASO FORTUITO, OTROS (Societal). The 2017 DesInventar cards left most of them out (the 448 new 2017
  records are mostly accidents: 332 deaths). Headline totals by year now mix them in from 2018: filter
  by HIP type when comparing with DesInventar years.
- 2018-2025 have no displaced figures (the reports don't carry them).
- The Colombia infographic (section 12) still covers 1970-2017; it could now extend to 2025.

## 23. Matching records in the dashboard (2026-11-04)

Results column (dashboard, third column): a line "N records match the query" with "Show records", which
replaces the chart cards with a paged table (50 a page: date, hazard, place, the target's value when it is
one quantity, deaths, affected, serial) and "Back to charts"; the map is never touched. Backed by the new
Damages `GET /dmg/v1/analysis/{target}/records` (`analysis.records`): same filters as the charts and the
records the target's facts come from (economic: records with a loss; assets: with the chosen asset), so the
count matches the records target's total. Map fix the same day: `map.js` draws coarser units first
(`renderOrder` by guuid length), so a department-level row no longer covers its municipalities' colors.

## 24. Licence and credits (2026-11-05)

All of dix is GPL-3.0-or-later (GNU GPL v3 text in `LICENSE` at the root, also `services/etl/LICENSE`),
designed by Mario Yandar. Credits: OSSO Foundation for the services, dashboard, `dix_common`, tests, scripts,
db seeds and examples; UNDRR for DIX_ETL. Headers now read `Copyright OSSO Foundation 2026. Designed by Mario
Yandar. Licensed GPL-3.0-or-later` (DIX_ETL: `Copyright UNDRR 2026. Delta importation middleware. Designed by
Mario Yandar. Licensed GPL-3.0-or-later`): 103 files updated, 11 example files given one (the infographic
sources and built pages), README/CLAUDE.md/HANDOFF too. Every pyproject has `license = "GPL-3.0-or-later"`
and `authors` (OSSO Foundation or UNDRR, plus Mario Yandar). Applied migrations keep their old header
(`dix-migrate` checksums them); new migrations use the new one.

## 25. GitHub repository (2026-11-05)

Public repo **https://github.com/mayandar/DIX** (owner `mayandar`, default branch `main`; until 2026-12-14
the private `mayandar/my-dix`, now gone). `DIX` kept its older proof-of-concept history, merged under ours
on 2026-12-14 (`-s ours`, so the tree is dix 6 only). `C:\Users\mayan\DEVEL\DIX_6` is its working copy (remote `origin`, HTTPS,
gh keyring login). No hooks or automatic sync: commit and `git push` by hand.

- **In the repo**: source code (packages, services, dashboard, DIX_ETL), tests, scripts, docs,
  examples (code and `*.src.html` templates), migrations, `db/dix_schema.sql`, `db/seeds/`
  (Colombia minimum wage) and the `db/fixes/` data-patch scripts.
- **Structure, no data**: `db/dix_schema.sql` was regenerated from migrations 001-022 on 2026-12-03 (pg_dump
  --schema-only of a throwaway database built from the old snapshot + `dix-migrate`; round trip
  checked). Its only rows are `sys.schema_migrations`. Regenerate it whenever a migration is added,
  so new clones start from the latest structure.
- **Kept out (`.gitignore`)**: `.env`, `.venv/`, `.cache/`, `.claude/`, `logs/`, `db/backups/`
  (CSV exports), `db/fixes/*_restore.sql` (data restores), the CSV/JSON/HTML extracts under
  `docs/reviews/` (its scripts and `.md` docs are in), `examples/**/data/` and the generated
  example reports `examples/claude_mcp_demo/*.html`.
- New clone: `git clone https://github.com/mayandar/DIX.git`, `uv sync`, copy `.env.example` to
  `.env`, then `scripts\create_dix_db.ps1` for an empty database.

## 26. Matching records as an Excel workbook (2026-11-05)

Records bar (dashboard, next to "Show records"): "Download Excel" fetches Damages
`GET /dmg/v1/analysis/{target}/records.xlsx` (same filters as `/records`, so the same records;
`analysis.matching_records_sql` is shared). `dix_dmg/export.py` writes the workbook with XlsxWriter
(new dix-dmg dependency) in constant-memory mode from a temp table of the matching ids: sheets Records
(one row per record: reported and cleaned date, hazards, places, headline impacts from
`dmg.record_impacts`, reported US$/local economic values, sources, comments), Human effects (every stored
value, standard or region-defined), Damages (sector, asset, kind, unit, total/damaged/destroyed, economic
value), Disruptions, Hazards (current catalogue), Geography, About (query + how to add the figures).
Speed: ~2,000 records/s (all of LKA, 130k records: ~60 s, 44 MB); over 250,000 records is refused with
a 400 asking to narrow the query (`MAX_EXPORT_RECORDS`), since the dashboard proxy times out at 180 s.
The browser downloads via fetch + blob so the token is sent. No MCP tool (a binary file is not useful there).

## 27. Second variable: Reference on the map and charts (2026-11-08)

Top bar, right of the AI Prompt: "Reference" select (references with values in the selected region(s), grouped
by reftype; "· national" marks level-0-only ones) and a year select ("Automatic" = the date filter's end year
clamped to the reference's years). New Reference `GET /ref/v1/regions/{reg}/references` (`queries.region_references`:
coverage per reference in the region - years, admin levels, count - plus the region's `country_geo_id`; MCP
`references_with_data`; ~0.6 s for COL, 94 references). Dashboard code in `ui/js/refvar.js`.
- Map: bivariate choropleth after Joshua Stevens' guide - 3 x 3 classes, each variable in tertiles of the places
  having both values, his published palette (target = red, horizontal; reference = blue, vertical), key with axis
  names and the four corners only (no numbers), values in the tooltip. Places missing one value are grey. The
  classification/ranges/colour controls are disabled while it is on. Reference values come from
  `/references/{id}/aggregate` per (region, admin level) present on the map (direct, rolled up, or copied down).
- Charts: By Geography gets the reference per place as points on a right axis; Time Series gets its yearly series
  (`/series`) as a dashed line on a right axis - for the one place picked in Geography, else each region's country;
  decades/quinquennia use the mean of their years; seasonal buckets show a note instead.
- Matched to the query (user requirement): the list is reloaded at every `refreshDashboard()` with the Geography
  filter's places and the From-To years (`?geo_ids=&year_from=&year_to=`): a reference is listed only if it has values
  for those places - at them, below them with an aggre_function, or at an ancestor when it copies down (disagg
  `equal`) - in years overlapping the period; its years are clipped to the period, so the year select only offers
  period years ("Automatic" = the period's last). A chosen reference that stops matching is removed with a note
  (`#refMessage`). Time Series: the filtered places' series (topmost places only), combined with the reference's
  aggre_function (a year only when every place has it) or one line each (5 at most), cut to the period.
  E.g. COL: 94 references; Antioquia 11; Antioquia 1990-2000 3 (minimum wages copied down, rpop_dane).
- AI Prompt context carries `reference` {ref_id, name, year}. Reset clears the reference.
- Exception (2026-11-10): geographic references (land cover, land area) without values in the period stay
  listed with `in_period: false` and their year nearest to the period (label "2017, nearest to the period");
  no time-series line for them (a note says why). Reason: BFA records end 2016-08 and LULC starts 2017.
- Checked in Chrome on COL (rpop_dane x DSI by department: 33 places, no console errors).
- Known: `test_etl_pipeline` fails on my-dix with or without this change (sync_effects assertion; pre-existing).

## 28. WorldPop population references (2026-11-10)

`dix-ref-worldpop` (services/reference/src/dix_ref/worldpop.py): WorldPop 1 km GeoTIFFs per country
and year (REST catalogue `hub.worldpop.org/rest/data/<pop|age_structures>/<alias>?iso3=`), summed per
DIX admin unit with a boundary at every level (rasterio `rasterize` of a level's units into a label
grid, cached per level and grid, then `numpy.bincount`); units with no cell centre inside take their
area share of the cell under a point on surface. Boundaries come from `geo.layer_data.geom` through
`queries.region_unit_shapes`; `merge_items` now also writes `categories`.
- Series: `r2025a` -> `worldpop_population` (alias `G2_CN_POP_R25A_1km`, 2015-2030); `gp2000` ->
  `worldpop_population_2000` (`wpicuadj1km`, 2000-2020); `agesex` (`G2_CN_Age_R25A_1km`, 2015-2030,
  male and female grids per age group; totals = male + female) -> `worldpop_population_male` /
  `_female` (age pyramid in `categories`), `_0_4`, `_0_14`, `_15_64`, `_65plus`, `_80plus`,
  `worldpop_women_15_49`; parent `worldpop_population`. All exposure / vulnerability, sum, yearly.
- COL imported: 1,153 units (country, 33 departments, 1,119 municipalities with a boundary).
  2020: 50.1 M (r2025a; male + female 50,117,028) / 50.6 M (gp2000), DANE 50.39 M. Departments sum to
  49.2 M because some DIX boundaries miss land: Cartagena's municipality boundary is 19.8 km2 (city
  centre in no unit; 2,693 vs DANE 997,946; Bolivar -46%), San Andres department = Providencia only.
  Median department difference with DANE 3.6%. Fixing those boundaries is Geography data work.
- agesex: 40 grids (~95 MB) per country and year, ~4 minutes each, deleted after summing unless
  `--keep-files`.
- New Reference dependencies rasterio 1.5 and numpy 2. On Windows `PROJ_LIB` points at PostGIS's
  older proj.db; worldpop.py switches to rasterio's bundled `proj_data` before importing rasterio.
- `uv sync` rewrites `dix-ref.exe`: stop the Reference service first.

## 29. UNGRD emergency reports 1998-2016 (2026-11-11, imported)

Completeness check of COL 1998-2016 against the portal's "Consolidado de atención de emergencias" (19 files,
`EMERGENCIAS1998.xls` ... `EMERGENCIAS2016.xls`, in `.cache/ungrd/`; 2013 and 2014 are .xlsx named .xls), imported
with `dix-dmg-ungrd` (same mapping and source `UNGRD-EMERGENCIAS` as section 22). The DesInventar DPAD / DGR cards
were built from these reports, so most rows are already in DIX: ~85% match a card exactly (date, municipality, HIP),
a few hundred nearly (README). Skipped: NACION / NACIONAL rows (no place), rows dated 1-5 years before the file's year
(support paid later to an older event: 7 in 2010, 1 in 2011).
**4,673 new records** (1,585 with figures, the rest support requests with no figures):

| Year | 1998 | 1999 | 2000 | 2001 | 2002 | 2003 | 2004 | 2005 | 2006 | 2007 | 2008 | 2009 | 2010 | 2011 | 2012 | 2013 | 2014 | 2015 | 2016 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| New | 74 | 125 | 127 | 40 | 59 | 86 | 101 | 98 | 176 | 124 | 149 | 132 | 683 | 487 | 506 | 378 | 418 | 507 | 403 |

The biggest gaps were 2010-2016 (La Niña 2010-2011, the 2014 and 2015-2016 La Guajira droughts, and accidents:
road, mining, air, e.g. the 2016-11-28 air crash at La Unión, 71 deaths, that DesInventar never recorded).
A dry run over all 28 files (1998-2025) finds 47,584 records unchanged.
Importer changes: `DEPTO` header; years 19xx; .xlsx read with the standard library (`_XlsxBook`); xlrd
`ragged_rows` (2010 file); duplicate check over the reports' own years (was `year >= 2017`); for reports before
2017 the near-duplicate rule (same place within 15 days and same deaths with any HIP, or same / rain-related HIP and
same persons / families or no figures; same = within 1 or 5%) and the earlier-year skip; `VALLE`, `GUAJIRA`,
`SAN ANDRES ISLAS` department aliases; ~130 municipality spellings by DIVIPOLA code (`Units.CODES`); old event names
(INC.ESTRUCTURAL, DERRAME, ACCIDENTE EN MINA, EPIDEMIA, MAREJADAS, TORNADO, ...).
Data fixes the same day: 13 records of the first 2006-2010 run deleted (duplicates under the final rule, e.g. mine
accidents DesInventar coded as floods); 17 records of 2018 / 2025 moved from department to municipality (new aliases;
the importer does not rewrite them because their row did not change).
Open points:
- DIX Geography misspells several COL municipalities (Meceo, Cucunbá, Cachetá, Quiple, Cumarral, Salita, Barrana de
  Upía, Cavarachía, Gachené, plus Sogamosos): fix them in Geography. Guachené exists (as Gachené, 19300), so the RUD
  note in section 21 that it is missing is wrong.
- Rows naming several municipalities ("SINCELEJO-COROZAL"), "DEPARTAMENTO" or "VARIOS" stay at department level.
- Headline totals now include accidents and Societal events for all years 1998-2025: filter by HIP type when
  comparing with DesInventar-only series.

## 30. CHIRPS v3 rainfall per pentad (2026-11-11, COL 1981-2026 imported)

User decision: CHIRPS **v3** (v2 retires December 2026; v3 adds IDEAM stations) in **pentads** (CHC derives
daily values from pentads), computed per **most detailed admin unit** only, stored in a new table, with yearly
indicators kept in `ref_items`. `dix-ref-chirps` (services/reference/src/dix_ref/chirps.py), see README.
- Migration 013: `ref.ref_series (ref_id, geogra_id -> geo.layer_data, date_ini, days, value)`, PK
  (ref_id, geogra_id, date_ini), index (ref_id, date_ini); plus the missing index `ref_items (ref_id, geogra_id)`.
- Queries: `replace_series` (COPY), `series_coverage` (shown as `series_coverage` in `get_reference`),
  `series_complete_years`, `series_year_stats` (totals, max, base-year percentiles per calendar pentad),
  `periods` (direct, else area-weighted average of stored descendants; the area CTE must stay MATERIALIZED:
  inlined it took 75 s for COL instead of 0.3 s). REST `/references/{id}/periods`, MCP `get_reference_periods`.
- COL 2010 imported: 1,119 municipalities x 72 pentads = 80,568 values, every municipality with a value,
  3.3 minutes (download-bound, 6 parallel). Colombia area-weighted 3,203 mm (La Nina year); Choco 6,105,
  Antioquia 3,747, La Guajira 1,621; wettest pentad San Juan de Uraba 2010-12-11, 340 mm.
  `chirps_precip_annual` and `chirps_pentad_max` written (1,119 items each); anomaly / wet / dry pentads wait
  for 1991-2020.
- Known: department and country values in `ref_items` (map, aggregate) are the *unweighted* average of
  municipalities (`aggre_function` average; Choco 6,641 vs 6,105 area-weighted); `periods` is area-weighted.
  Storing weighted upper-level yearly values or a weighted aggregate would fix it.
- Next: full series 1981-2026 (~2.5 h, ~3.7 M rows), then `--yearly-only` is automatic when base years are
  imported; dashboard Time Series by pentad / day bucket using `/periods`; operational updates (final pentads
  arrive the third week of the following month; prelim not used).
- Dashboard Time Series (2026-11-11): `region_references` also lists references with ref_series values
  (`region_series_references`: `series: true`, dates, levels, `time_aggregation` from options; index-only
  reads, prefix ranges `>= id AND < id || 'Z'` - not ':' - because my-dix's Windows collation sorts
  punctuation before digits). refvar.js `periodSeries`: one `/periods` call per place (Geography filter
  places, else the country), each period spread over its days, days labelled as Damages labels them
  (`BUCKET_OF_DAY`, mirrors analysis.TEMPORAL_BUCKETS: year, year_month, year_month_day, decade,
  quinquennium, quarterly, monthly, pentad = ceil(day of year / 5), day_of_year), summed per (year, label),
  years averaged per label; several places combined with aggre_function. Map / By Geography ignore it (note
  in `#refMessage`), the year select is hidden. Checked in Chrome on a test dashboard (9010 -> test Reference
  9011): COL 2010 adds up to 3,203 mm in every temporality; Choco 6,105; labels match the Damages buckets.
- COL 1981-2026 imported (2026-11-11, ~4.9 h; CHC answered 429 at 6 workers, now 3 plus sequential retries):
  3,685,986 values, 3,294 pentads to 2026-09-30 (later ones not final yet: 404), 752 MB with indexes.
  Yearly 1981-2025, 50,355 items each (1,119 x 45): annual, pentad max, anomaly, wet, dry (base 1991-2020
  complete for all units). Mean anomaly by year follows ENSO: La Nina 1999 119%, 2010 125%, 2011 126%,
  2022 127%; El Nino 1992 89%, 1997 85%, 2015 79%. Update: `dix-ref-chirps -c COL --from 2026` monthly.
- Reference service restarted 2026-11-11 (series references and `/periods` live on 9001).
- (was) The running Reference service (9001) needs a restart to serve `/periods` and the series references;
  the dashboard JS is served from disk (reload the page).

## 31. Time Series analysis window (2026-11-11)

- `ui/js/tsanalysis.js` (new; loaded after charts.js): `TsLabels` (period labels: start, next, of),
  `TsMath` (OLS, Mann-Kendall with ties + Sen, Pearson/Spearman, normal CDF), `TsForecast`
  (linear, Holt damped ETS(A,Ad,N), Holt-Winters ETS(A,A,A) with detrended start, seasonal naive,
  mean; each returns mean + standard error per step), `TsTransforms`, and `TsAnalysis`
  (options, `apply(view)` pipeline: gaps -> regroup -> combine -> transform -> trend/anomalies/forecast,
  `stats`, the panel, CSV export).
- `charts.js renderTimeseries` keeps its input (`tsInput`), passes the series through
  `TsAnalysis.apply`, draws the extra datasets (`_analysisDataset`: trend dotted, forecast dashed,
  interval band = lower + upper with `fill: "-1"`, anomaly triangles) and places `#tsaOpenBtn` right of
  the title text (`_placeTitleIcon`, an inline plugin's afterRender). `rerenderTimeseries()` redraws
  without fetching. Reference `valuesFor(buckets, kind)` now takes the chart's kind (regrouped);
  `refvar.bucketKind` defaults to `month` (the Damages default bucket, `YYYY-MM-01`) when no
  Temporality is set - it guessed `year_month_day` before, misplacing pentad references.
- Markup `#tsaPanel` at the end of index.html (controls bound by `data-opt`); i18n keys `tsa_*` (en/es);
  `applyTranslations` now also handles `data-i18n-title`; CSS `.tsa-*` at the end of style.css.
- Checked in Chrome on 9000 (COL, Human Effect): yearly Holt forecast with interval, regroup into
  quinquennium/decade with partial edge groups noted, Holt-Winters on year_month, seasonal monthly
  (forecast disabled), CHIRPS annual rainfall correlation (r 0.535, n 45), Reset, Spanish; no console errors.
  Holt-Winters reproduces a synthetic trend + season exactly (Node check).
- Options are not saved in reports or the URL; the forecast is per drawn series (at most 6).

## 32. MCP servers optimized (2026-11-11)

Measured on COL with an MCP client against the four servers, then changed and measured again on test
instances (9011-9014, same database).
- **`dix_common/mcp_tools.py`** (new): `tool = reader(mcp, settings)` in each `mcp_server.py`; `@tool()`
  sends the result as one compact JSON text block (no indent, no null fields, Decimal / whole floats as
  numbers), without the SDK's `structuredContent` copy and without one block per list item (an empty
  list used to arrive as no content at all); cuts a result over `MCP_MAX_CHARS` (40,000) to the rows that
  fit with a `truncated` note; marks the tool read-only; answers an identical call from memory for
  `MCP_CACHE_SECONDS` (60). Reports tools use `cache=False` (reports are edited live, `run_analysis`
  logs a run), except `list_analysis_methods`.
- **Lists slimmed in the MCP layer only** (REST unchanged): `list_references` drops `ext_reference`
  (883 KB of the 1.1 MB answer for COL), options, citation, status, regions; `describe_reference` drops an
  `ext_reference` over 2,000 characters; `list_events` drops source ids / url (new tool `get_event` has
  them) and defaults to 20; Geography lists drop lay_id, labels, iso_code. `get_reference_values` takes
  `geo_id` and defaults to 200 rows; `aggregate_reference` takes `within_geo_id`, `limit`, `offset` and
  returns `total_units`.
- **Transport** (`app.py`): `stateless_http=True, json_response=True` - no sessions, no SSE, clients
  survive a service restart.
- **`localhost` -> `127.0.0.1`** in the peer URL defaults, `.env.example` and this PC's `.env`: every new
  connection to `localhost` waited 0.2 s (IPv6 first), on MCP handshakes, peer calls and `/health`.
- **Queries**: migration 014 (indexes `geo.layer_data (lay_id)` and `(guuid_parent)`; applied to my-dix -
  `db/dix_schema.sql` still needs regenerating for 013 and 014); Reference `region_series_references`
  (the place check as two EXISTS: `references_with_data` COL 3.6 s -> 1.1 s) and `periods` (units by
  primary-key probes and an index bound on the start date, `MAX_PERIOD_DAYS` = 400: Colombia 2010
  1.6 s -> 1.0 s); Damages `analysis.aggregate` looks the hazard ancestor up in a JSON object instead of
  joining an unnest (human by hazard type x year 3.8 s -> 2.5 s; 177 old / new comparisons identical but
  one float rounding of an economic sum).
- **Sizes for COL** (characters, before -> after): `list_references` 1,137,163 -> 32,833;
  `aggregate_reference` level 2 169,135 -> 16,681 (200 of 1,122 units, paged); `get_reference_values`
  86,712 -> 21,604; `summarize_impacts` by year 45,239 -> 27,907; `list_events` 45,201 -> 9,715;
  `list_regions` 23,231 -> 13,924; `analyze` 9,156 -> 4,827. Repeated calls: ~2 ms.
- **Not done**: the Damages analysis queries still take 2-5 s on a first call for all of COL (sorts and
  hashes over every record spill to disk at the server's 4 MB `work_mem`; 32-128 MB gave 10-40%); REST
  `GET /ref/v1/references` still sends the 883 KB of `ext_reference` to the dashboard.
- **Restart the four services** (and `uv sync` while they are stopped) to serve this; the running ones
  still have the old code. `examples/claude_mcp_demo/dix_dala.py` reads the new result format.

## 33. Bivariate map: analysis summary (2026-11-11)

With a Reference picked, the map legend (`map.js` `_renderBivariateLegend`) now also carries the numbers
behind the 3 x 3 map, over the places that have both values (`_summarizeBivariate`,
`_bivariateSummaryHtml`): the count of places in each of the 9 key cells, places compared, Pearson r and
Spearman rho (`TsMath`, tsanalysis.js) with a reading in words taken from rho (under 0.1 none, under 0.3
weak, under 0.5 moderate, else strong), the share in the same third of both variables (about a third is
expected without a relation) and three corners with their first three place names: both high, target
high / reference low, reference high / target low. Texts `bv_summary`, `bv_s_*` (en, es); styles
`.bv-summary` in style.css. Client only, no service change. Checked on ALB districts x WorldPop
population (75 places, cell counts add up).

## 34. DIX_ETL runs independently of the services (2026-11-12, user decision)

`dix-etl` no longer calls Geography or Damages: it reads and writes the database directly, so it runs
with no DIX service started. This supersedes "Writes only through APIs" in step 7 and is the one
exception to "one writer per schema" (CLAUDE.md).
- `services/etl/src/dix_etl/dix.py` (new) holds all its `geo` / `dmg` SQL, ported from the service
  queries with their checks: `put_region`, `level_units`, `put_level_units` (guuids under Geography's
  advisory lock), `put_level_geometries`, `unit_geometries`, `effects_catalog`, `put_asset`,
  `put_human_effect`, `delete_effect`, `set_region_links`, `hips_rules`, `add_join_rule`, `hazard_links`,
  `set_hazard_links`, `record_ids`, `published_records`, `get_record`, `put_record` (validation + one
  transaction per record), `refresh_views`. A refused write raises `dix.DixError`.
- `peers.py` keeps only the DesInventar and DTS/DELTA clients. Settings `ETL_GEO_URL`, `ETL_DMG_URL`,
  `ETL_TOKEN` are gone; `HIPS_CATALOGUE` is read by DIX_ETL too. The pool has `ETL_WORKERS` + 2 connections.
- Migration 015: role `dix_etl` may write `geo.region` / `layers` / `layer_data` and is a member of
  `dix_dmg` (needed to refresh `dmg.record_impacts`). **Not applied yet**: run `uv run dix-migrate` on
  my-dix (locally everything connects as postgres, so nothing depends on it), then regenerate
  `db/dix_schema.sql` (also pending for 013 and 014).
- The Geography / Damages write endpoints the ETL used are unchanged (still served; `dix.py` duplicates
  their SQL - change both sides together).
- Tests: `test_etl_pipeline` no longer patches service clients; the services only read back what the ETL
  wrote. Its test variable "Boats lost" became "Boats destroyed": since the 2026-11-02 effects review
  `effects.human_type` reads "lost" as missing people, which was the test's known failure (section 27).
  Open: whether "<things> lost" should classify as an asset.

## 35. Dashboard: movable separator, graph focus, Time Series in three steps (2026-11-12)

The dashboard's working space is query | map | graphs.
- **Movable separator** (`ui/js/layout.js`, new; `#paneSplitter`, the map panel's right edge): dragged, or moved
  with the arrow keys (Home / End, Enter or a double click to reset), it sets the graphs' width (CSS variable
  `--charts-w` on `#dashboardLayout`, 40% of the results side by default, at least 240 px for the map and 260 px
  for the graphs); the share is kept in localStorage `dixChartsShare`. The map (`updateSize`) and the charts
  (`resizeAll`) follow. Off in Reports mode, which lays the panels out itself.
- **Focus**: every graph card with `data-focus` (By Geography, By Hazard, Time Series, the table) gets a button
  that gives it the whole graphs column (`.charts-panel.focus-mode`, `.chart-card.focused`); again, or Esc, to
  return. Focusing the Time Series opens its analysis window.
- **Time Series analysis window** (`tsanalysis.js`, `#tsaPanel`), now three tabs:
  1. **View** - Temporality, regroup, span shown (all / last 12, 24, 60, 120 periods: patterns and models read
     what is shown), gap filling, combine, value transform, chart type (lines, areas, bars, stacked bars), log
     scale; summary statistics, largest periods with return periods, correlation with the reference.
  2. **Patterns** - one at a time (option `pattern`; the old `trend` / `anomalies` checkboxes are gone), all read
     from one additive decomposition `TsPatterns.decompose` (least-squares trend; seasonal = median of the detrended
     values per calendar month, monthly periods and two years needed; cycle = centred moving average of the rest
     after a running median of 5, so one extreme value does not bend it; noise = remainder). Trend: Mann-Kendall,
     Sen, fitted change, straight or smoothed line. Seasonality: strength, 12-month autocorrelation, seasonal
     profile. Cyclical: main period from a periodogram with Fisher's g test, amplitude, turning points. Noise:
     Ljung-Box, lag-1 autocorrelation, anomalies beyond 3 robust deviations (marked on the chart). Stationarity:
     ADF (constant, MacKinnon critical values) and KPSS (level), also ADF of the differences, halves compared;
     the chart draws the moving mean with a deviation band. The shares of the four parts are always shown.
  3. **Forecast** - models: historical mean, naive, drift, seasonal naive, linear trend, exponential smoothing,
     Holt damped, Holt-Winters; "Automatic" takes the lowest backtest RMSE (`TsAnalysis.backtest`); horizon,
     interval, forecast table, backtest table.
- `charts.js`: chart types; overlay kinds `trend`, `seasonal`, `cycle`, `rollmean`, `band_lo` / `band_hi`,
  `anomaly`, `forecast`, `lower` / `upper` (always lines, over bars too). i18n: 115 keys (en, es).
- Checked: a synthetic monthly series (trend 0.5, season peaking in May, 60-month cycle, one spike) gives back
  slope 0.47, peak May, period 60, the one anomaly, "not stationary, differences stationary", Holt-Winters as
  best model (Node); in Chrome on ALB (Human Effect, Year-Month): the five patterns, bars + automatic forecast,
  focus, Esc, separator drag and reset, Reports mode and back, no console errors.
- Known: disaster series are mostly zeros with a few extreme periods, so the additive decomposition often reads
  "100% noise"; regrouping (year) or a transform helps. Analysis options are still not saved in reports or the URL.

## 36. Dashboard: spatial analysis window (2026-11-12)

User request: analytics over "the spatial graph" (applied to the bar graph or the map): proximity measurement
(Euclidean and network distances), spatial weights and contiguity, spatial correlation.
- **`ui/js/spatial.js`** (new): `SpMath` (haversine, normal distribution, seeded generator, ranks, correlations),
  `SpGeo` (`units` from the map's features, one admin level; `centroid`; `contiguity` / `contact` / `near`),
  `SpStats` (`weights`, `autoBand`, `describe`, `lag`, `global`, `localMoran`, `gistar`, `paths`) and `SpAnalysis`
  (the window `#spaPanel`, three tabs: Proximity, Weights, Correlation; `dataChanged`, `run`, `drawChart`,
  `exportCsv`). All in the browser, no new endpoint, no query.
- **Contiguity from the geometries on the map**: they arrive simplified one by one (0.0005 degrees), so shared
  borders do not share vertices. Two units are in contact when a vertex of one is within `SP_TOL` (0.0012 degrees)
  of the other's border; the extent of the close vertices is the length of the contact: `SP_ROOK` (4 x SP_TOL)
  or more is a shared border (rook), less a corner (queen only). 1,112 Colombian municipalities: 0.2 s.
- **Network distances**: no road network in `geo` (layer types: admin, hazevents, basins), so the network is the
  queen-contiguity graph, edges = centroid-to-centroid km (Dijkstra), also in borders crossed (BFS). A real road
  network would need a line layer in Geography and a routing query; not done.
- **Weights**: queen, rook, k nearest, distance band (0 = automatic: the largest nearest-neighbour distance),
  inverse distance (power), row-standardised or not. The Correlation tab reads the Weights tab's options.
- **Correlation**: Moran's I (permutations, and Cliff-Ord randomisation variance), Geary's C, Getis-Ord general G
  (non-negative values), 999 permutations (199 / 99 when the weights are dense); local Moran with conditional
  permutations (pseudo p one-sided, as GeoDa), Gi* with normal p (the unit itself included with the row's largest
  weight). The scatterplot's lag is always the neighbours' mean.
- **Hooks**: `map.js` - `map.analysis` ({fill, legend, tip}) read by `styleFeature`, `renderLegend` and the
  tooltip; `render()` calls `SpAnalysis.dataChanged()`; the tooltip skips layers marked `spatialOverlay`.
  `charts.js` - `renderByGeography` keeps its input (`geoInput`, `rerenderGeography()`) and lets
  `SpAnalysis.drawChart` take the canvas `chartBySector` while the window is open. `layout.js` - focusing
  By Geography opens the window. `index.html` - `#spaOpenBtn` (chart title), `#spaMapBtn` (map), `#spaPanel`
  (reuses the `.tsa-*` styles). i18n: 117 keys `spa_*` (en, es).
- Checked: Node, on an 8 x 8 grid of squares with jittered borders - queen 420 links, rook 224, k = 3 gives 192,
  automatic band = one cell; gradient I = 0.94, rook checkerboard I = -1, random p = 0.34, a 3 x 3 block found by
  LISA (8 of 9 cells) and Gi* (9 of 9), sum of local I = global I, corner to corner 7 steps (queen) / 14 (rook).
  Chrome, COL departments and municipalities, ALB districts: the three tabs, every weight type, map click,
  both local maps, Spanish, a new query with the window open, closing restores map and graph, no console errors.
- Found in the data: 26 of ALB's 63 districts (`ALB_lev2`) are stored as points (no borders: no contiguity; the
  window says so); COL's Cartagena polygon is a 6 km fragment touching nothing, so it reads as an island.
- Known: reports mode still captures the usual By Geography chart only when the window is closed; the analysis
  options are not saved in reports or the URL; units without records are absent from the map, so they are not
  zeros in the statistics.

## 37. Dashboard: analyses with the reference variable, in time and in space (2026-11-12)

User request: in the options over the graphs (time series and spatial), additional analysis of the same kind
when a reference variable is included. All in the browser, no new endpoint.
- **Time Series window, new step 4 "Reference"** (`tsanalysis.js`): `TsRelation` (`pairs`, `corr`, `ccf`,
  `regression`, `granger`, `analyse`) and `TsMath.lgamma` / `betai` / `tP` / `fP` / `corrP` (Student t and F).
  Options `refRate`, `refPer`, `refFit`, `refBasis` (level | diff), `refLag` (0 = automatic).
  `charts.renderTimeseries` now passes `reference` into `TsAnalysis.apply`: the reference is aligned with the
  buckets after regrouping (step 3b); with `refRate` every series is divided by it before the transform, so
  Patterns and Forecast work on the rate. `last.ref`, `last.relation`, overlay kind `reffit` (`charts.js`).
  Lagged statistics use the longest stretch without gaps; the lead / lag sentence needs the strongest lag to
  pass a Bonferroni bound over the 2L + 1 lags (a plain 1.96 named a lag by chance in the first try).
  Granger uses 1 to 4 lags (stretch / 12). Only the first reference series is read.
- **Spatial window** (`spatial.js`): options `svar` (value | ref | rate | resid), `per`, `bivar`.
  `SpGeo.units(features, need)` reads `__ref` (units keep `v0` target, `r` reference, `v` the analysed
  variable); `need` "ref" / "pos" leaves out units without a reference (above 0 for rates), counted in the
  note. `SpAnalysis._setVariable`, `_varLabel`, `hasRef`. `SpStats.bivariate` (x against the neighbours' y,
  x shuffled), `localBivariate` (conditional permutations), `ols`. The Correlation step adds `rel` (Pearson,
  Spearman, slope, R2, Moran's I of the residuals with 199 permutations) and, with `bivar`, replaces the local
  map and the scatterplot by the bivariate ones (Gi* is off then). The controls only show with a reference on
  the map (`map.reference`); series references (per period) never reach the map, so they are time-only.
- i18n: 81 keys (`tsa_ref_*`, `tsa_v_ref_*`, `tsa_v_lag_*`, `spa_var*`, `spa_rel_*`, `spa_bi*`...), en and es.
- Checked: Node - t and F tails against tables; a series built to follow its reference 3 periods later gives
  lag 3 and Granger reference -> series only; two independent trending walks correlate on values (r 0.97) and
  not on changes; bivariate I of a variable with itself = Moran's I; sum of local = global. Chrome, COL
  departments with DANE population and 1,112 municipalities with CHIRPS annual rainfall: every option, Spanish,
  both CSV exports, removing the reference with the windows open, no console errors (bivariate on 1,112 units
  0.7 s).
- Known: a rate needs a reference that can be divided by (population, area); nothing stops dividing by an
  index. The relation verdicts count as related when Pearson or Spearman is significant. Yearly references
  under monthly buckets repeat the year's value in each month. Options still not saved in reports or the URL.

## 38. Dashboard: multi-hazard analysis window (2026-11-12)

User request: analytics next to the By Hazard graph, on `dmg.groups_edges`, with the mechanism of
https://khawkins98.github.io/hips-multihazard/ - network analytics and graphs of the cascading damages.
- **Damages**: `queries.hips_network()` -> `{catalogue, nodes: [{id, code, name, level, type_id, type,
  cluster_id, cluster}], edges: [{source, target, weight}]}`; `GET /dmg/v1/hips/network` (before
  `/hips/{hip_id}`); MCP tool `hips_network`; checked in `test_damages`. Data: 238 specific hazards, 1,160
  links, all level 3 to level 3, weight always 1, 49 two-way pairs, no duplicates.
- **`ui/js/multihazard.js`** (new): `MhNet` (`build`, `bfs`, `path`, `centrality` - degree, Brandes
  betweenness, PageRank 0.85, Wasserman-Faust closeness -, `describe` - cross-type links, two-way pairs,
  strongly connected components -, `damages`, `typeMatrix`), `MhDraw` (`bundle`: Holten's edge bundling as a
  B-spline; `radial`; `control`) and `MhAnalysis` (the window `#mhaPanel`, four tabs; the graph is SVG in
  `#mhaView`, inside the By Hazard card, over the hidden canvas).
- **Damages on the network**: on open and on every query, `/dmg/v1/analysis/{target}/by-hips` with
  `hazard_level=3` and the current filters. `dmg.event_records` is empty (no record-to-event links), so there
  is no observed cascade. **The query's hazard filter** (`state.hipsIds`) also cuts the network (2026-11-17):
  `MhAnalysis.net` keeps the catalogue, `g` is rebuilt (with its measures) from the nodes whose id, `type_id`
  or `cluster_id` is picked, and the edges between them, whenever the filter changes; none picked = all.
  `MhNet.damages` gives `down` / `up` (damages within k steps), `flow` (each observed
  effect's damages shared equally among its observed direct causes), `driver`, `cascading`. Stated in the
  window and README as an allocation, not an attribution.
- **Hooks**: `charts.renderByHazard` keeps `hazInput`, asks `MhAnalysis.onChart(metricLabel)` and places
  `#mhaOpenBtn` by the title; `layout.js` opens the window when By Hazard is focused; `i18n.js` now also
  translates `data-i18n-label` (optgroups); 100 keys `mha_*` (en, es); hazard names stay in English (catalogue).
- Checked: Node, a 6-node graph worked by hand (degrees, betweenness, loops, shortest path, driver and
  downstream figures). Chrome, COL: the four views with DSI, affected people and economic damage, hover and
  clicks, path, links at work, Spanish, a new query with the window open, closing gives the pie back, CSV,
  no console errors. Damages was restarted for the new endpoint.
- Known: the viewer's "declared / inferred" (reciprocated attestation) is not in `groups_edges`, so it is not
  shown; DSI is an index, its sums over hazards are indicative; Reports mode still captures the pie only when
  the window is closed; options not saved in reports or the URL. With records linked to events
  (`dmg.event_records`), observed cascades could replace the equal-share allocation.

## 39. Dashboard: embedded guide (2026-11-14)

- **`ui/js/tutorial.js`** (new, loaded last): `Tutorial` + `TUTORIAL_STEPS` + `TUTORIAL_TEXT` (en, es; its
  own dictionary, not `i18n.js`, because the bodies are HTML; follows `currentLang` and the language select).
- A **"?" button** before the settings gear (`#tutorialBtn`, pulses until the guide has been opened once,
  `localStorage.dixTutorialSeen`) opens a 34-step tour: 19 steps over the dashboard areas (each lights up
  its element with a spotlight and puts the card beside it; hidden anchors show the card centred), then
  the advanced options of the Time series (4 tabs), Multi-hazard (4) and Spatial (common + 3) windows, in
  plain words. A chapter list jumps between parts; arrows / Esc / click outside.
- A **"?" in each analysis window header** (`.tut-help-btn`) opens the guide at that window's active tab;
  while a window step shows and the window is open, the window is lit and switched to the tab explained.
- Styles at the end of `style.css` (`.tut-*`, z-index 1300, above the windows). No server change.
- Checked in Chrome (COL): spotlight placement, window "?" -> Forecast step beside `#tsaPanel`, chapter
  list, Spanish switch while open, arrow keys, Esc closes the guide only.
- When an area or option changes, update its text in `TUTORIAL_TEXT` (both languages).

## 40. Dashboard: zoom of the Time Series chart (2026-11-17)

User request: the time series visualization must allow zooming in and out.
- `index.html` loads `hammerjs@2.0.8` and `chartjs-plugin-zoom@2.0.1` (CDN, after Chart.js) and adds
  `.ts-zoom` (+, −, ↺) to the Time Series card, left of the focus button (`style.css`).
- `charts.js`: `Chart.register(ChartZoom)`; `renderTimeseries` sets `plugins.zoom` (`_zoomOptions`: x only,
  wheel + pinch zoom, drag pan, limits `original` with `minRange: 2`); a zoomed axis is carried to the
  redrawn chart by its first/last period labels (`zoomScale`); `_zoomState` marks `.ts-zoom.zoomed`.
  Buttons: `chart.zoom(1.25 | 0.8)`, `chart.resetZoom()`. Strings `ts_zoom_*` (en, es).
- Also (same day): the multi-hazard window follows the query's hazard filter (section 38).
- Checked in Chrome (COL, DSI, 1,344 monthly periods): wheel zoom, drag pan, buttons, zoom kept on
  `rerenderTimeseries`, reset, no console errors.

## 41. Dashboard: geography from the map (2026-11-17)

User request: an icon next to the Geography title to select from the map; the map shows only the boundaries
of the selected geographic level; draw a circle, square or free polygon; the units it touches (even partly)
join the query and apply to all of it.
- **Geography**: `queries.intersecting(geometry, lay_id)` - units of a layer with `ST_Intersects AND NOT
  ST_Touches` against the shape (`ST_MakeValid`, 2D, 4326); `POST /geo/v1/geography/intersecting`
  `{geometry, lay_id}` (a read: no write scope; bad GeoJSON = 400); MCP tool `units_intersecting`;
  checked in `test_geography`.
- **`ui/js/geopick.js`** (new, loaded after app.js): `GeoPick` hides the choropleth, hazard events and the map
  boxes (`body.geo-picking`), loads `/geo/v1/geography/features?lay_id=...&simplify=0.002` (cached per layer;
  one layer per region of the query) for the level of `#geoLevelSelect` (read from the select itself), and
  draws with `ol.interaction.Draw` (circle and square freehand-dragged, `_square` own geometryFunction; circle
  sent as a 64-sided polygon). Matches are checked through the new **`TreeControl.setChecked(ids, on,
  fullNodes)`** (with descendants; unchecking also drops ancestors; one onChange), so `state.geoIds`, the tree
  and every query follow; `GeoPick.treeChanged()` (called from the tree's onChange) restyles: selected,
  partly selected (some descendant), not. Click tool toggles a unit.
- `map.js`: `render()` does not refit the view while `map.picking`; tooltip for picker boundaries.
  `changeRegion` closes the picker. While picking the loading overlay lets clicks through (spinner at the
  bottom), so several shapes can be drawn while the query refreshes.
- Checked in Chrome on a second Geography (9014) + dashboard (9010) pair, since the running dix-geo (9004)
  predates the endpoint: **restart dix-geo** for the main dashboard. COL: circle (13 departments, 101,840 ->
  60,355 records), click toggle, Municipality level (1,119 units), square, polygon (18 municipalities, 1,714
  records), two circles during a refresh, Done (choropleth of the 7 departments, 29,622 records), no console
  errors.

## 42. Dashboard: complete time series, blanks for the periods without data (2026-11-17)

User request: the time series must show the lack of data as blanks; the series must be complete.
- `tsanalysis.js` `apply()` step 1: always (not an option any more) every period from the query's From to To
  (`state.dateFrom/dateTo` as labels of the kind; widened to the data if it lies outside; the data's own
  first..last if the dates give more than `TS_MAX_POINTS`). Option `fillGaps` (default 0) became `gaps`:
  `blank` (default, null) or `zero`; the subtitle counts the blank periods (`tsa_gaps_note`). Patterns and
  forecasts read blanks as 0 (`history()`), regrouping ignores them (an all-blank group stays blank).
- `charts.js`: a missing item in an existing period is null, not 0; lines `spanGaps: false`; past 120 periods
  the points stay hidden except a lone value between blanks (`_lonePoint`), which a line could not show.
- Seasonal kinds (quarterly, monthly, pentad, day of year) are not completed (they are not periods in time).
- Window select `#tsaGaps` (data-opt `gaps`), strings en/es, the guide's View step.

## 43. Reports: compact query definition; DIX_4's scenario functions (2026-11-17)

User request: the query definition shown in a few lines (one paragraph on top); import DIX_4's list of
functions used to calculate scenarios.
- `ui/js/reports.js`: `describeQuery(q)` writes a stored (or the live) query as one paragraph:
  `target: indicator · hazards: ... · places: ... · from to to`. `compactNames()` folds each tree's
  selection to its top-most chosen nodes (parent map from the loaded tree; guuid prefixes for places not
  in it), keeps the last part of path labels, 3 names at most, else "N units in <parents>". Shown under
  each query's name (`.rq-def`), in the Reports query brief and in the New Query form. The New Query
  description no longer defaults to the filters (it was the whole brief, 317 px for the Valle del Cauca
  query: 28 hazard paths and 43 places); old descriptions that are such a brief (`Target: ...`) are not
  shown, others are clamped to 2 lines.
- `db/seeds/dix4_functions.sql` (generated from DIX `public.ref_functions` / `ref_func_details`): the 6
  functions verbatim, upsert by fnc_id; the one function input (`1000` -> `inflation`) is linked only if
  the reference exists. Applied to my-dix (it had none). Conversors 1003/1004 evaluate; 1000, 1001 and
  SFM Target A fail with "No data for reference ..." until my-dix has `inflation`, `dwelling_prices`,
  `damage_ratio`, `population` (DIX: 117, 0, 1 and 4,290 values; `inflation` needs the 2026-10-29 fix) or
  their `$REF` ids point to my-dix references (e.g. `wb_inflation_cpi`, `unpop_population` /
  `worldpop_population`). 1002 has an empty formula in DIX_4 too.

## 44. Reports: scenarios start from a query, a function and the references that fulfil it (2026-11-17)

User request: a scenario starts with a query, then a function; depending on the function, the reference
datasets able to fulfil it are listed; the only output is a table Date, Place, Value, titled by the function
and the reference used.
- **Model** (no migration; `rpt.rpscen_details`): `fnc_id` required; `links = {qry_id, refs: {<$REF id>:
  <ref_id>}, arg_bindings, result: {kind: "table", name?}}`; `ref_id` = the first chosen reference (kept for
  the FK and joins). `ArgBinding.source`: `query_value` (default), `query_metric` + metric (assets), `query_geo`,
  `query_year`, `value` + value. `SCENARIO_RESULT_KINDS = ("table",)`; style kinds `scenario_map/...` are gone
  (my-dix had no scenarios). `PUT /scenarios/{id}/details` validates through `scenarios.check_detail`: the query
  is of the scenario's section, every `$REF` of the function has an existing reference.
- **Options** `GET /rpt/v1/functions/{fnc_id}/scenario-options?qry_id=`: `$REF` slots and `$ARG`s of the formula
  (`formula_slots`, regex over the JSON); per slot, `queries.reference_coverage(places)` - datasets with values at
  or below the query's places (`places_own`) or only at an ancestor (`places`); two EXISTS probes on
  `ref_items (ref_id, geogra_id)`, guuid range for descendants (0.2-1 s; one EXISTS with OR took 8 s). Year span
  per dataset from `reference_year_spans()` (full scan, 2 s, cached 10 min in `scenarios._spans`). Ranked: the id
  the formula names; named like it (`_match`: shared words of id/name, fewer extra id tokens first, so
  `worldpop_population` before `worldpop_population_0_14`); `places_own`; `places`; years overlapping. Places =
  the query's geo_ids folded to the top-most, else the region's country.
- **Run**: Damages `analysis/{target}/table` with `geo_level` (the query's, else its places' level, else 1) and
  `temporal_bucket=year`, paged by 1,000, at most 5,000 place-years; one formula evaluation per row ($REF cached
  per slot/place/year, mapped to the chosen dataset). A row whose evaluation fails is blank (`errors`, `error`);
  all failing = 400. Output `rows = {columns: [Date, Place], rows: [{parts, value}]}`, `title` = function ·
  references. `integrate` stores the result under the scenario's query (moved if the query changed), named by
  the title unless `links.result.name`; style `{kind: scenario_table, sce_id, title}`.
- Export/import: the json import creates scenarios, then queries, then scenario details with `qry_id` remapped.
  The drafting agent's facts carry the scenario's title, query, function and references.
- **Dashboard** `reports.js`: `buildScenarioForm` = 1 Query (select + `describeQuery`), 2 Function (description,
  citation, argument sources: the query's value / fixed value / other assets metrics for an Assets query),
  3 References (one select per `$REF`, label: places at the place or below, or "a higher level's value", years);
  the result title previewed. Preview table: Date, Place, Value; caption only when the result was renamed or rows
  lack a value. `Api.scenarioOptions`.
- Checked on a second Reports (9013) + dashboard (9010) pair (the running dix-rpt predates it: **restart
  dix-rpt** to use it): Valle del Cauca query + SFM Target A + worldpop_population, `missings` fixed 0 -> table by
  municipality and year (2018: Alcala 338.32 ...), 5 s; Edit restores query, function, reference and bindings;
  HTML export has the Date / Place / Value table under the title; the test scenario was deleted afterwards.
  Tests: integration (query of another section 400, missing reference 400, sum = 2 x Damages table, options,
  import remaps qry_id) and unit (`formula_slots`, `_match`). `test_reference` fails on existing data:
  `chirps_precip_pentad` has its values outside `ref_items` (items null in `/regions/{reg}/references`).

## 45. DaLA damage ratio from DIX_4 (2026-11-17)

User request: import the DaLA damage percentages from DIX_4. DIX holds them as the reference `damage_ratio`
("Damage ratio", citation DaLa, metric percentage): one value, 0.2 for Colombia (guuid 00046, same in my-dix),
2005-2030; nothing else in DIX, DIX_4 code or its workbooks. `db/seeds/dix4_damage_ratio.sql` (idempotent,
applied to my-dix): the reference (regions COL, `disagg_function` equal), its one item (DIX's refit_id) and the
function input `1001_damage_ratio`. The value stays a fraction because Economic Damage (fnc 1001) computes
`unitPrice * damageRatio * damagedCount`; metric is stored as `rate`, since dix's `percentage` datasets
hold 0-100. Scenario options for 1001 now rank `damage_ratio` first for its slot; `dwelling_prices` is
still missing (empty in DIX too), so Economic Damage needs a dwelling price dataset before it can run.

## 46. Scenarios: references grouped by type; the table ends with its function and references (2026-11-17)

- Scenario form, step 3: each `$REF` select groups its candidates in `<optgroup>`s by `reftype` (Economic,
  Exposure, Vulnerability, Geographic); the group of the best-ranked candidate comes first and each group keeps
  the ranking's order, so the best one is still preselected (`refOptionsByType` in `reports.js`).
- `scenarios.run` returns `source` = `scenarios.source_note(function, references)`: "Function: <name>
  (<citation>). Reference(s): <name> (<ref_id>); ...". The dashboard preview shows it under the table
  (`.rp-scenario-source`); the Markdown and HTML exports put it after the table (`result_rows` carries it).
  Tests: run `source`, "Function: " in the HTML export. dix-rpt restarted.

## 47. Reports: automatic citations (2026-11-17)

User request: cite every reference and function used, and the DesInventar/DELTA methodology and database
with the period of the query. `queries.auto_citations(rep)`, called by `get_report` -> `rep["auto_citations"]`
(derived on every read, never stored in `rpt.rpcitations`, so they follow the report's content):
1. methodology: UNDRR DesInventar Sendai / DELTA Resilience (url desinventar.net), when the report has queries;
2. database, one per region queried (`query.reg_id`, else the report's first region): "DIX disaster loss
   database, <name> (<reg>) ... period of the queries: <from> to <to>; ..." (no dates = "all dates");
3. each function of the scenarios' details: `Function "<name>": <citation>`;
4. each reference chosen (`links.refs`, else `ref_id`): `Reference dataset "<name>" (<ref_id>): <citation>`.
A citation that is only a URL goes to `url`. Exports (`exports.sources`): automatic first, then the author's,
under "Sources" (Markdown, HTML). Dashboard: the report tree lists them first, marked "auto", without
edit/delete; the preview's Citations block the same. Not in the JSON spec (derived). Tests: kinds, the
database period, the function and reference citations, "DesInventar" in the HTML export.

## 48. Citations as bullets; Functions: New, Duplicate as new, Delete (2026-11-17)

- Report citations (automatic first, then the author's) are a bulleted list in the report tree
  (`ul.rv-citation-list`, the author's keep edit/delete) and in the preview (`ul.rp-citation-list`);
  the exports already list them as bullets under "Sources".
- Functions view: "+ New Function" at the top of the list (the form could not be reopened after Cancel);
  the detail has Edit, "Duplicate as new" (a new function with the same formula, description and citation,
  named "<name> (copy)") and Delete (409 shown when a scenario uses it; `Api.deleteFunction`).
- Fix: `GET /functions` has no `formula`, so the detail's Edit started from an empty formula and saving
  would have erased it. The detail now loads the function (`Api.getFunction`) first.
- Checked in Chrome: Duplicate of Economic Damage opens "New Function" with its 4 stages; nothing saved.
- Build formula, step 2 (Lookups): the Reference select is classified by type, one `<optgroup>` per
  `reftype` (Exposure, Vulnerability, Economic, Geographic, then others, with counts), names sorted inside
  (`refsByTypeOptions`), like the scenario form's reference choices.

## 49. UNGRD emergency reports: mapping review against the portal (2026-11-17, applied)

Portal (https://portal.gestiondelriesgo.gov.co/Paginas/Consolidado-Atencion-de-Emergencias.aspx): one file per
year 1998-2025, no 2026, no column definitions; all 28 are in `.cache/ungrd/`, and the 2025 one has the
portal's size (7,500,800 bytes, last modified 2026-06-12).
- Columns: every AFECTACIÓN column is mapped as the README table; the rest are response (kits, materials,
  machinery, transfers, money spent, case handling), correctly left out. Ignored on purpose: `RUD` (2017-2021,
  an "X" flag on ~100 rows), `QSQ` (2018-2020, 4 junk values), `COORDENADAS` (2023-2025, 33 rows, mixed
  formats). README fixed: the RUD families / persons block is in the 2022-2023 files (not 2023-2024).
- Events: a bare `INCENDIO` was Wildfires; by text, 7 of 43 imported rows were wildfires, 18 buildings or
  vehicles, 12 landfills / dumps, 6 unclear. Now `ungrd.event_of`: Wildfires only with hectares or vegetation
  words (`WILDFIRE_WORDS`) in the comments / OTROS, else Technological/Fire. Mapped from Societal: SEQUIA
  INCENDIOS FORESTALES (Drought), VENDAVAL / EROSION INCENDIO ESTRUCTURAL (first event), ANTROPICO and
  ANTROPOGENICO NO INTENCIONAL (Technological); IMERSION counted as INMERSION. Still Societal (no closer HIP):
  CASO FORTUITO 178, OTROS 140, INMERSION 107 (drownings), VARIOS 96 (support purchases), EMERGENCIA SOCIAL 9.
- Importer: unchanged now also needs the same HIP (`queries.record_hips`), since `card_version` hashes only the
  row; duplicate checks also try the HIP an event had before the review (`PREVIOUS_HIP`), so rows skipped as
  already in DesInventar stay skipped (2 ANTROPICO rows of 1998 would otherwise have become new).
- Applied to my-dix: 39 records updated (35 INCENDIO -> Fire, 4 from Societal), views refreshed; a dry run then
  finds all 47,583 unchanged.

## 50. Records list: every effect of each record (2026-11-17)

User request: in the analysis, "Show records" shows all the effects. Damages `GET /analysis/{target}/records`
takes `details=true` (`analysis.record_effects`): per listed record `effects = {human: [{id, name, value}],
damages: [{id, name, sector, unit, total, damaged, destroyed, economic}], disruptions: [{id, name, value}],
economic_usd, economic_lcu, other}` - every stored human effect (Sendai breakdowns and region-defined ones too),
not only the headline ones. Dashboard (`app.js` `recordEffectsHtml`): the Deaths / Affected columns became one
"Effects" column, a line per kind (People, Damages, Disruptions, Economic loss, Other; en / es); names lose a
trailing ": " (region-defined names). Excel download unchanged (it already had all of it). dix-dmg restarted.
Seen: UNGRD forest-fire rows store HECTAREAS as C2C "Crops" (the importer's mapping, section 22) - burnt
vegetation shown as crops; to review with the user.

## 51. Map geography picker with several regions (2026-11-18, fix)

User report: picking geography on the map did nothing with more than one country. With several regions the top
bar's Geographic level select holds level numbers ("0", "1", ...) instead of lay_ids ("COL_lev1"), and
`geopick.js` `_layIds` only understood lay_ids, so it asked Geography for layer "1" (no units). It now maps a
level number to `<REG>_country` / `<REG>_lev<n>` for every selected region. Checked in Chrome with COL,ECU at
level 1: 58 boundaries (33 + 25); a square over the border checked 8 units of both countries; click toggles;
the query's map then showed the 8 units.

## 52. OGC API Features review (2026-11-18, fixes)

User request: check the OGC services from the analysis. All 7 collections (geo hazevents; dmg sectors, assets,
human, economic; ref reference) answer landing / conformance / collections / queryables / items / item by id,
CQL2 (IN, LIKE, errors as 400), datetime and bbox. (A ~2 s delay on every call from Python/curl on Windows is the
`localhost` IPv6-first lookup, not the services: 127.0.0.1 answers in milliseconds.) Fixed:
- `reg_id` takes several regions ("COL,ECU" gave 0 features): `dix_common.ogc` ORs the collection's `region_sql`
  once per region. Damages features now carry `reg_id`.
- Paging / self links pointed at the service's own port (9002...) when called through the dashboard: the dashboard
  proxy sends X-Forwarded-Host / -Proto and `dix_common.ogc._public` writes links with them.
- The dashboard's "Link for GIS software" (`app.js` `buildOgcMapUrl`) had no `reg_id` (always the default region)
  and listed every checked unit (431 ids for 8 departments; a whole country would exceed URL limits): it now sends
  the analysed region(s) and `geo_id LIKE '<guuid>%'` for the top-most checked units only (`topGeoIds`).
Checked: COL,ECU assets = 78,586 + 50,279; the dashboard link with 8 border departments (COL + ECU) is 407
characters and returns both regions' features. dix-dash, dix-ref, dix-dmg and dix-geo restarted.

## 53. IDIGER Bogotá DesInventar into COL (2026-11-18, imported)

User request: add the DesInventar version of Bogotá's database (`C:\etc\Bogota`: `desinventar.db`, DesInventar 8
SQLite, and the Localidad / UPZ / Barrio shapefiles `geocarto00-02`) to Colombia. User decisions: an independent
program, DIX_ETL not modified; all cards, each by hazard type; keep IDIGER's cards and drop COL's national
records in Bogotá for the same period. Program: `importers/di8_sqlite` (`di8-import`, own environment, excluded from
the workspace like `examples/`; README there), writing only through Geography and Damages REST APIs.
- Geography: COL_lev3 Locality (20), COL_lev4 UPZ (178), COL_lev5 Neighbourhood / rural area (1,407) under Bogotá
  (`000460000300001`, code 11001); codes 11001 + DesInventar code. Boundaries 20 / 177 / 1,396 (by code, else name
  within the parent by location); `geocarto01.shx` is damaged (56 wrong offsets) - the .shp is read in order.
  Names: UTF-8 or cp1252 per string, 'Ð' -> 'Ñ'.
- Effects: 27 assets + 6 human effects `COL=idiger_eefNNN`, 4 EEF to base disaggregations (deaths / injured of
  children and adults), "Fin de evento" and "Recomendaciones" to comments; 33 links added to COL.
- Cards 2002-01-01..2016-02-07: hazard types by `EVENTS` (traffic 57,350 Road Traffic Accident; lifelines and sewerage
  -> Structural Failure; gas -> Oil and Gas safety; power, water, telecom failures; Otro -> Societal 18,810).
  `sources` "IDIGER Bogotá (DesInventar): BITACORA ID: n", grp_info "source:IDIGER,..." (reclassify skips it).
- Superseded: 595 published COL records placed in Bogotá with dates in the period (UNGRD 201, DGR 119, DPAD 66,
  UNGRD-EMERGENCIAS 56, press...) -> status `revision` with a note; ids in `logs/di8-import-idiger.json`. Damages'
  UNGRD and RUD importers now leave records that are not published as they are (`queries.withdrawn_records`).
- Effect on COL: Bogotá's everyday incidents now weigh heavily in COL totals (traffic, utilities); filter by hazard.

## 54. Dashboard map: zoom bottom left, transparency, base maps (2026-11-18)

User request. The OpenLayers zoom buttons moved to the bottom left (CSS `.map .ol-zoom`), above a new "Base map"
control (`#mapBaseBox`, an `ol.control.Control` so it sits inside the map). Base maps (`map.js` `BASE_MAPS`, all
OpenStreetMap data, no key): OpenStreetMap, Humanitarian (HOT), OpenTopoMap, CyclOSM, OpenStreetMap Germany,
OpenStreetMap France, None - CARTO's were tried and left out (they now answer "API key required"). Classification
box: "Transparency" slider under Color (0-90 %, the choropleth layer's opacity). Both kept in localStorage
(`dix.mapBase`, `dix.mapTransparency`); en / es labels.

## 55. Dasymetric estimate over footprints with Sentinel-2 land cover (2026-11-25)

User request: dasymetric analysis with land use / land cover, over non-admin footprints (basins, hazard event
footprints, any polygon), reading the LULC raster directly. In Reference (owner of the values; reads `geo`):
- `dix_ref/dasymetric.py`: estimate(t) = sum_u value(u) * W(u n t) / W(u), W = class weight x pixel area on a
  WGS84 grid over each unit's bbox (10 m, coarser so a unit stays under `REF_LULC_MAX_PIXELS`, 16 M); numerator
  and denominator from the same grid, so a unit's pieces add up to its value. No weighted pixel -> area share
  (`method: area`); the areal estimate is returned for comparison. Only references with `aggre_function = sum`.
  Values at the deepest admin level with data that year (`queries.deepest_level`) or `level`, via `aggregate()`.
- Raster: `PlanetaryLulc` (Planetary Computer STAC `io-lulc-annual-v02`, anonymous SAS token, COG windows,
  nearest year with items) or `LocalLulc` (`REF_LULC_PATH`, GeoTIFF / VRT / folder, `{year}` template).
  Classes 1 water, 2 trees, 4 flooded_vegetation, 5 crops, 7 built_area, 8 bare_ground, 9 snow_ice, 10 clouds,
  11 rangeland. Presets population, built, crops, agriculture, livestock, forest, land (starting points).
- `queries.py`: `reference_head`, `layer_footprints` (polygons only), `deepest_level`, `units_intersecting`.
- REST `GET /ref/v1/dasymetric/presets`, `POST /ref/v1/references/{id}/dasymetric` (read scope, 200 footprints);
  MCP `dasymetric_estimate` (50); CLI `dix-ref-dasymetric` (whole layer, CSV or JSON).
- Tests: `tests/test_dasymetric.py` (8, synthetic rasters incl. a UTM one, no network or DB). The SQL and the
  REST route were checked on a throwaway PostGIS 16 with the my-dix schema and a two-unit region (cloud copy).
- Not yet checked: the Planetary Computer path from this PC (the cloud copy had no network to it), and real
  timings on COL (`dix-ref-dasymetric -r worldpop_population -y 2020 --reg COL --layer COL_haz`). Next ideas:
  a dashboard window (draw a polygon / pick an event), calibrating the population weights against WorldPop.

## 56. Dasymetric service: H3 hexagon layers in the thematic map (2026-11-25)

User request: a new dasymetric service on H3 hexagons, linked to the thematic map (the Classification box
lists the dasymetric layers and the map is redrawn with the chosen one), land use / land cover from one
GeoTIFF over Colombia as the example. Different from section 55 (Reference's estimate over footprints,
still uncommitted and untouched): this is its own service, `services/dasymetric` (`dix-dsm`, port 9005,
schema `dsm`, migration 019, MCP `my-dix-dasymetric`); it reads `geo` only and imports no other service.
- `lulc.py`: canonical classes (io-lulc order), schemes (`io-lulc`, `esa-worldcover`), presets, weights
  validation, `weight_sql` (weights applied in SQL from validated floats), and `dix-dsm-lulc`: one GeoTIFF
  over a region from the Planetary Computer's io-lulc-annual-v02 COGs (STAC + anonymous SAS token; item
  year from `start_datetime`, the search also returns the year before), read on the COG overviews,
  nearest resampling (unbiased class shares, unlike mode), EPSG:4326, colour table, overviews.
- `grid.py` / `dix-dsm-build`: per raster block, admin units painted coarse to fine (a finer unit only
  over empty pixels or its ancestor's: COL levels 3-5 are partial), H3 hexagons of the block rasterised
  (`h3shape_to_cells_experimental(..., contain="overlap")`; h3-py has no vectorised point->cell), then
  bincount of hectares per (hexagon, unit, class). Several resolutions per pass. Writes `dsm.grid_cells`
  by COPY and one layer per preset (`<REG>_<preset>_r<res>`).
- `queries.distribute_round`: one hash join per guuid length (`left(c.geo_id, L) = v.src`; a prefix LIKE
  from another table cannot use an index). `spread.py`: fallback to the nearest ancestor with hexagons,
  unmatched ids reported, `spread` (sums) / `assign` (weight average), GeoJSON hexagons.
- Dashboard: proxy `/dsm` (`DASH_DSM_URL`, optional); Classification box "Dasymetric" select
  (`initDsmLayerList`, localStorage `dix.mapDsmLayer`, reloaded on region change before the map);
  `refreshMap()` -> `Api.dsmDistribute` -> `map.renderHexagons()` (same breaks/ramp/legend, hexagon
  tooltip, legend note; DSI uses `assign`); on failure the admin map with a legend warning.
- Migration 019's role steps tolerate a non-superuser owner (deploy README: create `dix_dsm` first).
- Registered in run_all.ps1/.sh, docker-compose (`./data` mounted), systemd/nginx/deploy README, `.mcp.json`.
- Tests: `tests/test_dsm.py` (4, synthetic raster, no DB); `tests/test_services.py::test_dasymetric` and
  the dashboard proxy test include dsm.
- Verified on my-dix (2026-11-25): `dix-dsm-lulc --reg COL -y 2023 --res 100` -> `data/lulc/COL_lulc_2023_100m.tif`
  (13 items, 16,703 x 22,422 px, 21 MB, 8 min; covers the region's box, neighbours included). `dix-dsm-build
  --res 5 6 7` in ~13 min: 4,660 / 31,407 / 216,385 hexagons, 14,268 / 52,750 / 268,282 pieces, 2,542 units,
  1,149,476 km2 of land cover in every grid (Colombia ~1,141,748 km2); 15 layers `COL_<preset>_r<5|6|7>`.
  Deaths by municipality (947 places, 51,421) over `COL_population_r6`: 51,421 out, 2 places spread over an
  ancestor, 2.7 s, 10 MB JSON (2.1 MB with the dashboard's new GZip). H3 7 over the whole country is
  refused (189,606 hexagons > `DSM_MAX_CELLS` 60,000): it is for a department or a smaller selection.
- Browser (Chrome): the list appears for COL and stays hidden for ALB; 31,290 DSI hexagons drawn. Two fixes
  found there: Natural Breaks on 31k values took 14 s (now on a 3,000-value sorted sample: 0.55 s, breaks
  within 0.002 of the full run), and per-feature Style+Text objects froze the page (now one cached style per
  colour, no render-order sort for hexagons; full redraw 191 ms). Screenshots could not be taken (the
  capture timed out on the admin map too); checked by state, legend and tooltip instead.
- Follow-up (user): the selected level's boundaries stay visible with a dasymetric layer. `map.boundaryLayer`
  (between the hexagons and the hazard events; white halo + dark line; excluded from the tooltip hit test;
  cleared by `render()`) gets the rows' geometries (`Api.geometries`, fetched with the distribution).
  Checked: 33 outlines at department level, 1,145 at municipality level; the tooltip on a boundary still
  names the hexagon.
- Follow-up (user): resolution by the area to cover. `spread.choose_layer` / `distribute_auto` and `POST
  /dsm/v1/regions/{reg}/distribute` (`preset`, `max_res`; MCP `distribute_values_auto`): finest resolution up to
  max_res whose hexagons under the places (`queries.count_cells`) fit `DSM_MAX_CELLS`, else the coarsest. The
  dashboard list now shows presets (an old saved layer id is migrated to its preset); `dsmMaxRes()` asks for
  H3 7 only when places at level >= 2 are picked in the Geography filter ("level 2 or deeper" is my reading
  of the user's ">2 level"), else H3 6; the legend says "(resolution by area)". Checked on COL: departments
  H3 6 (31,290), all municipalities H3 6, Antioquia's 120 selected H3 7 (12,432, 126 outlines), all
  municipalities selected H3 6 (H3 7 = 190,176 > cap).
- Follow-up (user): hexagons for every region. `dix-dsm-regions` (`regions.py`, process pool, resumable, JSON
  line per region); `queries.region_cover` (parts of the level-1 units) so the TIFF reads only chunks over
  land (PRT 42 deg2 instead of a 3,601 deg2 box: Azores/Madeira; CHL without the ocean to Easter Island) and
  STAC searches per cluster of parts (`lulc.merge_boxes`); `VALID_LONLAT` leaves out units stored in projected
  metres (some EGY, TTO units). `grid.build_region` shared by `dix-dsm-build` and the driver. ATG checked
  (438 km2, 12 s).
- Reverted (user, 2026-11-25): the dashboard lists every layer again (each preset at H3 5, 6, 7), chosen by hand;
  `dsmMaxRes()` / `Api.dsmDistributeAuto` removed, a saved preset name maps to its H3 6 layer. The service's
  `POST /dsm/v1/regions/{reg}/distribute` and MCP `distribute_values_auto` stay for API / MCP clients.
- Download failures (ARG, IND, "Read failed" / "got 0 bytes" on a tile) were HTTP 403: Planetary Computer
  anonymous SAS tokens now last 15 minutes (`msft:expiry`), and the code reused one for 40, so any TIFF
  taking over ~15 min failed (not damaged files, as first thought). `PlanetaryComputer.token()` now renews 2
  min before msft:expiry and `renew()` after any failed read; reads still failing after a retry go through
  `paint_split` (4 x 4 pieces, twice), leaving only unreadable pieces as no data, listed as `skipped_reads`
  in the region's JSON line. Regions of the first all-regions run that fail the same way are rerun with
  `dix-dsm-regions --regions ...` (resumable).

## 57. Portugal municipalities rebuilt from parishes (2026-11-26)

`dix-etl -c PRT -d geography --force` (DesInventar API 8081, maps `PRT.zip` from 8080) changed nothing:
the DesInventar `concelhos.shp` is truncated (header 23.2 MB, file 17.7 MB): 142 of 308 municipality shapes
unreadable, and the 165 it does read sit under the wrong codes (on average 3% of each one's area inside its
own district; Avis had vertices near 39E 8S, 193 M km2). Parishes (`freguesias_portugal.shp`) are right
(99.4% of each one's area inside its own district). One-off SQL repair (backup of the old lev1/lev2 geometries in
`logs/prt_geo_backup_2026-11-26.csv`, EWKT): every `PRT_lev2` unit with a 15-character guuid = ST_UnaryUnion
of its parishes with a geometry (279 units; 5 from part of their parishes: Barcelos 51/54, Oeiras 6/7,
Vizela 3/5, Entroncamento 1/2, Lagoa (Acores) 1/5); Leiria district ST_MakeValid. Result: 279 / 319
municipalities with a valid boundary, 84,112 km2, 99.0% inside their district. Still without one: the 29
Azores and Madeira municipalities (their parishes have no shape) and 11 duplicate Madeira municipalities
with 5-character guuids (no parent). A reimport of PRT geography with `--force` would bring the wrong
shapes back: rerun this repair after it. The country unit (`PRT_country`, which had no geometry) = ST_UnaryUnion
of the 20 districts with a geometry (mainland + Madeira + Acores; 863 parts, 91,878 km2, valid). PRT dasymetric
grids rebuilt with `dix-dsm-build`.
- Same for the other regions whose country unit had no geometry while level 1 had (BDI, LCA, SYR): country =
  ST_UnaryUnion of the level-1 units (ST_MakeValid first): Burundi 25,099 km2, Saint Lucia 603 km2 (4 parts),
  Syria 187,480 km2; all valid. Their dasymetric grids were not rebuilt (level 1 already covers the country).

## 58. my-dix brought up to date from DIX_5's DIX5 (2026-12-03)

User decision: DIX_6 / `my-dix` is now the main DIX project; DIX_5 (database `DIX5`) is the toolset that
updates it (importers and geography scripts run with `DB_NAME=my-dix`). DIX_5's work after 2026-11-26, done
on `DIX5` only, applied to `my-dix` (DIX_5 `docs/HANDOFF.md` sections 58-61 for the details). Backup first:
`C:\Users\mayan\DEVEL\DIX_5\db\backups\my-dix_before_dix5_sync_2026-12-03.dump` (pg_dump -Fc, without
`dsm.grid_cells` data, 1.5 GB).
- Migration **021_etl_geo_aliases** (DIX_5's 020; DIX_6's 020 is `dsm_source_dates`): `etl.geo_aliases`.
- Geography reviews, scripts in DIX_5 `docs/reviews/geography/`: Gambia (`gmb_fix.sql`, `gmb_aliases.sql`:
  7 / 48 / 129 units), Maldives (`mdv_fix.sql`; the 21 atoll boundaries of `mdv_atolls.py` copied from DIX5 by
  guuid; "Alif Dhaal"), Saint Kitts and Nevis (`kna_fix.sql`, `kna_aliases.sql`: 2 islands / 14 parishes), Togo
  (`tgo_upgrade.sql`: 6 / 39 / 117, 2019 division from the country's shapefiles) and the 2,571 ANPC Togo records
  (`dix-dmg-anpc`, source "Agence Nationale de la Protection Civile (Togo)").
- Gambia's `card_version` of its 3,259 re-imported cards; DIX_ETL bookkeeping of the DTS/DELTA runs made from
  DIX5 (70 `etl.runs`, 39,224 `etl.transfer_log` rows, 183,135 `etl.delta_ids` for 24 regions), so a sync from
  my-dix does not upload those again.
- Checked: records (versions, extids, places), every geography unit and layer, every reference dataset, effect
  catalogues, links, aliases and regions identical in both databases. Views refreshed. Dasymetric grids of GMB,
  KNA, MDV, TGO rebuilt (land cover, OPERA DIST, GHS-POP) with `grid.build_region` from the rasters on disk.
- Open: the MDV OPERA DIST raster was cut to the old geography (3,566 km2 of the 22,816 the atolls now cover):
  rerun `dix-dsm-opera --reg MDV`. A TGO DTS/DELTA upload (`setup`, then `disrecords` started 09:26) ran on
  my-dix during the sync; its `disrecords` run was still 'running'. DIX_6's ETL code does not read
  `etl.geo_aliases` yet (DIX_5 `services/etl` does).

## 59. Database documentation and housekeeping (2026-12-03)

- `docs/DATABASE.md`: roles and grants, an ER diagram per schema, conventions (guuid, dirty dates, headline
  impacts), the data dictionary of every table and column, indexes, migrations. Update it with each migration.
- Migration **022_housekeeping** (applied to my-dix): drops the duplicate GiST index `geo.idx_layerdata`
  (`layer_data_idx` stays), sets the schema comments back to "dix" (they said DIX_5), drops DIX_4's empty
  `dmg.transfer_log` (superseded by `etl.transfer_log`; kept with a notice where it has rows).
- `ANALYZE` of the 21 small tables that had never been analyzed.
- `db/dix_schema.sql` regenerated for 001-022 (was 001-012; roles now include `dix_dsm` and `dix_etl` in
  `dix_dmg`). Round trip checked: a database loaded from it has nothing pending and the same structure as
  my-dix.
- Kept on purpose: the `extid` columns (still read by Damages, Geography and the ETL) and the free-text
  `regions` columns of `ref.reference` / `rpt.reports` (still written next to the junction tables).
- Open: `dmg.sectrecord` is empty while `etl.delta_ids` holds 617 k `sector_record` ids from DIX_4.

## 60. DTS geography files without the country's level-1 copy (2026-12-03)

ATG's geography import into DELTA failed: `division` rejected unit `ATG_L1`, a level-1 copy of the country
(DesInventar's level 0 is the country: same code `ATG`, so the same national_id, which DELTA keeps unique).
Same pattern in DMA, GRD, LCA, URY, VCT (KNA was fixed in the data, DIX_5 `kna_fix.sql`). User decision: fix
the export, not the data. `geography.export_geofiles` leaves out a level-1 unit whose code is the country's
and hangs its children from the country; records on the copy still resolve (division ids are looked up by
code, which is the country's). ATG files regenerated in `reports/etl/dts/ATG` (+ `ATG.zip`, built by hand
like the previous one); the six regions export with no duplicate national_id and no orphan parent.

## 61. Database documentation as images and Word (2026-12-03)

`docs/DATABASE.md` shows its diagrams as images: `docs/database/<name>.png`, rendered from the Mermaid sources
`docs/database/<name>.mmd`. `docs/database/make_docs.js` re-renders them (`--render`, Mermaid CLI with the
installed Edge) and builds `docs/database/my-dix_database.docx` from DATABASE.md (contents page, styled tables,
wide diagrams on landscape pages). Needs the npm packages `docx` and `@mermaid-js/mermaid-cli` through
NODE_PATH (see the script's header). After editing DATABASE.md or a `.mmd`, run it again.

## 62. Dashboard: logo, responsive layout, hazard pie by specific hazard (2026-12-04)

- The dix logo (`api/dash/ui/img/dix.png`, a copy of `images/dix.png`) sits left of "Totalization" in the top bar.
- Responsive (`style.css`, end of file; `layout.js` `bindDrawer`): up to 1200px the query panel narrows to 260px;
  up to 900px the page is one scrolling column (sticky top bar, map at 60% of the height, graphs two per row)
  and the query panel is a drawer opened by the top bar's button (backdrop or Escape closes it); the map's
  overlay boxes start collapsed, the analysis windows become bottom sheets, Reports mode stacks its columns.
  Up to 560px the top bar's fields go two per row and stop sticking.
- By Hazard pie: always grouped by Specific Hazard (`app.js` `PIE_HAZARD_LEVEL = 3`, passed to the target's
  by-hips fetcher whatever the HIPS totalization; a record classified only by type or cluster keeps that
  name). `charts.js renderByHazard` names each slice by the hazard's own name from the query panel's hazard
  tree (some names hold a "/": "Power Outage/ or Blackout"), the full path in the tooltip, largest first.
- Geographic level picked: the map draws only that level's units (`app.js refreshMap`, `geoLevelNumber`;
  a row keyed by a coarser unit - a record placed only by country or province - used to paint that unit's
  polygon under the others). By Geography (`geography-distribution`, Rust `analysis.rs` and Python
  `analysis.py`) ranks only that level's units (top 10 + Other) and ends with one "Not disaggregated" bar
  (`not_disaggregated: true`, label translated, dark grey `#5c6670`) holding what is recorded at a coarser
  level or with no place, combined like "Other" (sum, max or mean).
- Map colours: "No data" is always white (`map.js NO_DATA_COLOR`, the legends, spatial analysis `none`) and
  no class is near white: `generateColorRamp` starts at a 30% tint kept at least 40 (of 255) from white,
  darkening a colour picked too light first; the bivariate low/low grey is `#d4d4d4` (Stevens' `#e8e8e8`),
  the spatial analysis' "not significant" `#d9d9d9` and its nearest-neighbour light green `#d9f0d3`.
- Found while testing: Costa Rica's 495 districts (`CRI_lev3`) have no geometry in my-dix (3 of the 85
  cantons neither), so the District level draws an empty map.

## 63. Dashboard: Reference menu; no bivariate map, reference circles instead (2026-12-04)

- The Reference picker left the Totalization bar: it is its own button (bar chart + line icon) left of the "?"
  (`#refMenu` in `#reportsNavHeader`, before `#setupMenu`; tutorial.js puts the "?" between them). Its panel holds
  the reference, its year and the map mode. A dot on the button shows a reference is in use.
- **The bivariate map is gone** (user decision 2026-12-04; a k-means "groups of places" map was tried the same day
  and dropped). The map is always the target's choropleth, with its classification / ranges / colour controls.
  - A reference with no values below the country level (`isSubnationalReference`: not a series, max level > 0)
    leaves the thematic map as it is; the multivariate option is disabled, with a hint.
  - A subnational reference offers **Multivariate** (default) or **Thematic**. Multivariate adds proportional
    circles (`circleLayer` in map.js: area ~ value, max radius 24 px, at each unit's interior point / largest part,
    `REFERENCE_COLOR` #2f7fa8, also the reference's colour in the charts). Legend: the classes, then a nested-circle
    key, the units without a reference value and Pearson r / Spearman rho with the target.
- The reference values still reach `map.reference` (tooltip, spatial analysis) whatever the mode.
- Charts unchanged: the reference on the second axis of By Geography and the Time Series.
- Costa Rica test: WorldPop 2015-2030 at canton level -> 82 circles, r 0.31 / rho 0.38 with the DSI.

## 64. Dashboard top bar: installation name, one Totalization section, always Sum (2026-12-04)

- Left: the logo and the project title, `DIX_TITLE` in `.env` (default `DIX`; also in `.env.example`). The
  installation's name (`<DIX_INSTANCE>-dix`, e.g. my-dix) and the version are at the bottom of the settings
  menu ("my-dix · v5.0"). Both come from the new `GET /instance` of dix-dash (Rust `api/dash/src/main.rs` and
  Python `services/dashboard`: `{"name": "my-dix", "title": "DIX"}`). Dix-dash rebuilt and restarted.
- Centre: one boxed "Totalization" section with Hazards (was "HIPS"), Geographic levels and Temporality. On
  tablets and phones it takes its own row under the logo and buttons.
- The totalization function is hidden and always Sum: `#aggSelect` stays in the page (hidden), and a saved or
  AI view asking for max / avg is applied as Sum. Damages still accepts `?agg=` for the API and MCP.

## 65. dix 6: the consolidated version; documentation reviewed (2026-12-05)

User statement: this folder is **version 6** of DIX, the consolidated one. Documentation brought in line:
- README: "version 6" header (what dix 6 is: Rust API, Python ETL / loaders / migrations, dashboard in
  `api/dash/ui`), binaries in the service table, current layout, setup with `cargo build --release`,
  `DIX_INSTANCE` / `DIX_TITLE`, Run with the binaries, migrations 001-022 listed, dashboard paths moved
  from `services/dashboard/...` to `api/dash/ui/...`, a "Dashboard top bar and Reference menu" section
  (circles, no bivariate), MCP over stdio with `dix-<svc> --stdio`, a "Status (version 6)" section.
- CLAUDE.md: version 6, Rust as the API, SQL in `queries.rs`.
- RUST_PORT.md: what is done and what is left.
- Dashboard version label: `APP_VERSION` 6.0 (settings menu "my-dix · v6.0"). DIX_ETL keeps its own
  version, 5.0.0 (UNDRR).

Left as they are (code and configuration, not docs) and still on the Python services: `scripts/run_all.*`,
`Dockerfile`, `docker-compose.yml`, `deploy/` (systemd `uv run`, deploy/README.md). Moving them to the
binaries is the next step of `docs/RUST_PORT.md`, then retiring the Python API code. Other open items:
TGO DELTA follow-ups (`reports/etl/TGO_delta_import_2026-12-03.md` §4: adopt DELTA's sub-items of the 432
DesInventar records, delete the 30 old prefectures), CRI district geometries, and the git remote
(the repository has none at the moment, so nothing can be pushed).

## 66. Period zoom, year-pentad, target rules; unused files archived (2026-12-08)

- Period slider zoom with a back arrow (app.js `DateSlider.zoom/unzoom`).
- Temporality `year_pentad` (`YYYY-Pnn`, 72 a year, six a month as CHIRPS): Damages Rust + Python twin,
  Totalization and the Time Series analysis (72-pentad season; regrouping to month and up).
- Targets: asset metrics Total and Economic exclusive, Damaged and Destroyed may be added up within the
  selected asset (Damages metric `damaged_destroyed`); Human Effect selects the first effect by default.
- `run_all.ps1` / `.sh`, the Dockerfile (Rust build stage) and `deploy/systemd` start the Rust binaries
  (Docker and systemd not yet tried on Linux).
- Archived out of the repository to `C:\Users\mayan\DEVEL\DIX_6_archive` (same paths): `services/dashboard`
  (Python `dix_dash`, old UI copy; dropped from the uv workspace with its test), `scripts/parity.py`,
  `scripts/capture_api_contract.py`, `tests/parity`, `db/fixes`, `importers/di8_sqlite`,
  `examples/claude_mcp_demo`. Their history stays in git (last commit with them: f609173).
- By Hazard pie: follows the Totalization's Hazards level again - Type or Cluster when picked, Specific
  Hazard with (none) or Specific Hazard (`app.js pieHazardLevel()`; replaces §62's fixed level 3).
- Cross views (2026-12-08): a select at the start of a chart's title row (`index.html .chart-cross`,
  `charts.js _placeTitleLeft`) - By Geography × Hazards (stacked, `_renderGeoCross`), Time Series × Geography
  or × Hazards (`app.js crossSeries`, one series per unit / hazard, read by the Time Series analysis).
  Damages `GET /analysis/{target}/cross` (`analysis.rs An::cross`, Python twin `analysis.cross`, same rows):
  dims two of geography / hazard / time, the same aggregate as the other answers, top N (default 10) groups
  by total + Other, Not disaggregated above the geo_level, time crosses in the timeseries row shape
  (gap-filled; asset_id `_other` / `_nd`). Colours: a hazard keeps its pie slice's (`charts.hazardColors`),
  a unit its By Geography bar's. Checked on ETH: crossed record totals = plain totals (15,353).
- Reports, a new interface (2026-12-08): the report is edited where it is shown (`reports.js`
  `renderReportPreview`, in place: `editable()` fields saved on blur, block tools, "+" points) between the
  live dashboard and an inspector (`#reportViewer`: the selected block's form via `showInInspector`, else
  the outline). "+ Current view" makes query + result in one step, reusing the section's query with the
  same filters (`stableJson`, null keys ignored as jsonb drops them). Infographic: `options.design`
  {kicker, headline, theme}; section `layout` {order, sizes, callouts}; result kind `figure` (Reports
  Rust + Python twin: `results` SHAPES `figure -> total`, `flatten`, exports draw the number and the
  callouts). PNG export through html2canvas 1.4.1 from jsDelivr (no `color-mix()` in the report's CSS:
  html2canvas cannot parse it; maps are laid over with one image of themselves while drawing).
  "Use this query" no longer leaves Reports. The Reports Python twin was hidden by `.gitignore`'s
  `reports/` (meant for DIX_ETL's output folder): now `/reports/`, so `services/reports` is tracked.
- Reports, same day: the outline moved into the report (`renderReportPreview`: query chips without a view,
  scenario chips, citation blocks, Sync on the header; `renderReportViewer` now only closes the inspector
  column, `.reports-layout.inspector-closed`). Saving is automatic: in-place texts after 0.9 s of no typing
  and on blur (`commitInlineEdit(t, final)`), edit forms through `wireAutosave` (texts after 0.7 s,
  choices at once, pending saves flushed when the form closes or another opens); after such a save
  `reloadCurrentReport` refreshes the texts (`refreshDocumentTexts`) or, for a choice, redraws the report,
  and keeps the form. Creation forms (new report, citation, scenario, add view) keep their button.
  The OGC API URL box is hidden in Reports (`#reportsCenter #ogcUrlBox`).
- Reports, no right panel: forms open inside the report in a panel under what they edit
  (`showInInspector` -> `formPanel` placed by `placeFormPanel` from `formAnchor`: the selected block, the
  "+" row used, the header; put back after every redraw), a new report's form takes the report area
  (Cancel redraws the open report). The third column (`#reportViewer`) only holds the Functions list
  (`.reports-layout.functions-mode`); the scenario form's wide-column mode is gone.
- Reports keeps the stored structure on screen: Section > its texts > Queries (`.rp-query`, each with its
  results grid) > Scenarios; a result moves only within its query (`moveBlock` reads the order from the
  DOM). Fixed "an added view does not show": the edit forms' autosave and the add-view save shared a
  global flag, so an add while an edit was saving only refreshed the texts (forms now refresh through
  `refreshAfterAutosave`); the add-view error handler read `e.currentTarget` after an await (null, so
  its error was lost); DSI results had no fetchers (`RESULT_DATA_FETCHERS.dsi`, "No data" before);
  `.rp-result canvas {width:100%}` hit the map's canvases (high-DPI maps drawn at 80%; now `> canvas`).
  Results show "Loading…" while computed (a map waits ~20 s for its geometries on COL).
- Reports texts are edited only in the report (contenteditable), never in a form: section and query
  have no edit form; report / result / callout forms (⚙) keep only non-text options and save the texts
  as they are now. A click on a block no longer opens a form. New citations are created as "New
  citation" and focused. Stored queries now keep `reg_id` (added to QueryDefinition in
  `api/rpt/openapi.json` and `dix_rpt/models.py`; it was dropped, so a report made in Ethiopia showed
  Damages' default region, Colombia); older queries use the report's `regions`.
- Reports QueryDefinition (and ArgBinding) `metric` now accepts `damaged_destroyed` (the dashboard's
  damaged + destroyed asset metric): saving such a view gave "422 query.metric". Both twins.
- Hazardous events moved from the map's Layers box (removed, with its tutorial step) to a top-bar icon
  left of Reference (`ui/js/hazevents.js`, `HazEvents`; tutorial step 6). Several can be selected; the
  selection draws the footprints (`map.hazEventsLayer`, now zIndex 10 over the hexagons; `fitHazEvents`)
  and replaces the Geography selection with the units the footprints intersect at the top bar's level
  (`GeoPick._layIds()`, one lay_id per region) and the period with first start..last end (parsed from
  the GDACS fullname "(YYYY-MM-DD - YYYY-MM-DD)"). An event outside the records' period is marked.
- Hazardous events on the map only by default (user request 2026-12-09): the selection is drawn over the
  user's query; the panel's "Use in the query" checkbox (`hazEvQueryChk`, off) makes it set places and
  period as before. `HazEvents.applied` remembers that the events set the query, so leaving that mode
  (unchecking, Clear, unselecting all) gives back the whole period and no place filter, and a map-only
  selection never touches the query. "Period after the event" is disabled while unchecked.
  `map.loadHazEvents` now also returns `lay_id`, `code` and the GeoJSON geometry.
- Hazardous events match the units of the totalization's Geographic level and match again when it
  changes (the panel shows "N units (Zone)"). ETH: 5 of 16 regions, 80 of 160 zones and 977 of 1,545
  woredas have no geometry (the post-2020 regions split from SNNPR: Sidama, Central, South, Southwest
  Ethiopia), so ~3,700 records cannot be reached from a footprint; loading current boundaries is pending.
- A hazardous event without a footprint (`hasFootprint`: no geometry or no coordinates) selects no
  administrative unit: only its period counts; the list marks it "no footprint". None in ETH/COL today.
- Fixed: after a region change the Hazardous events list stayed empty (the query Reset that follows
  changeRegion bumped the same counter load() checked, so the new list was dropped). `HazEvents` now
  has `loadToken` for load() and `token` for apply().
- Hazardous events: the period ends "Period after the event" months after the last event's end
  (`#hazEvAfterSelect`: 0/1/3/6/12, default 3; `addMonths` keeps the day or takes the month's last day).

## 67. Production readiness: audit fixes (2026-12-08)

From the pre-deploy audit (items 1-13, user request "fix 1 to 13"):
- **Uploads up to 50 MB**: axum's 2 MB default refused real imports (413); `DefaultBodyLimit` 50 MB in
  `app.rs` (`MAX_BODY_BYTES`) and in the dashboard proxy, as nginx's `client_max_body_size`.
- **Weak JWT_SECRET stops the service** with `AUTH_MODE` on or public (`app.rs check_auth`: under 32
  characters, `change-me...`, or the `<...>` example placeholder). off only warns.
- **Database limits** (`db.rs`): a request waits at most 30 s for a pool connection; every statement
  has `statement_timeout` = `DB_STATEMENT_TIMEOUT` seconds (default 300, 0 = none). The materialized
  view refreshes after imports run without it (`Db::execute_unlimited`).
- **API-key cache**: only valid keys are cached, at most 10,000 (cleared when full).
- **`POST /rpt/v1/analysis/{method}` needs `rpt:write`** (it stores a run). The MCP tool
  `run_analysis` still runs for anonymous readers and stores its run.
- **SIGTERM** (systemd, docker stop) shuts down gracefully, as Ctrl-C.
- **Dashboard proxy streams answers** (reqwest `stream` feature): no whole answer in memory, a broken
  one is an aborted response instead of an empty 200.
- **Rust tests** for the formula stages and sandbox (`formula_eval.rs`), `parse_geo_level` and
  `fill_gaps` (`dmg/src/analysis.rs`), `check_auth` (`app.rs`).
- **Python twins retired**: dix_geo and dix_rpt, the api/main/mcp_server/ogc modules of dmg, dsm and
  ref (+ dmg analysis/export, dsm spread, ref ui) moved to `..\DIX_6_archive`; their console scripts and
  the root dependencies dropped (`uv lock`); tests of removed code pruned (tests/test_services.py
  archived, so the DB-backed ETL pipeline test is gone until rewritten, see RUST_PORT.md).
- **reports.js split by job** (code moved, not changed): `reports-data.js` (result data, previews),
  `reports-document.js` (the report edited in place, inspector, image export, share),
  `reports-functions.js` (References, Functions, formula builder), loaded before `reports.js` (mode,
  menu, lists, forms, start-up).
- **Deploy**: the server database is `osso-dix` in README and settings alike; `DASH_DSM_URL`,
  `DIX_TITLE`, `DB_STATEMENT_TIMEOUT` in `env.production.example`; nginx sends HSTS, nosniff,
  Referrer-Policy and X-Frame-Options.

Second audit, items 1-3 (same day):
- **nginx caches Damages analysis answers 5 minutes** (`proxy_cache_path ... keys_zone=dix_analysis`,
  `location /dmg/v1/analysis/`): GET only, one copy per URL (`Accept-Encoding ""` upstream),
  concurrent identical requests computed once (`proxy_cache_lock`), never for requests with a token.
  An import shows within 5 minutes (or empty `/var/cache/nginx/dix`). Not yet tried on a real nginx.
- **Citation urls must be http(s)** (`queries.rs check_citation_url`, in create, update and report
  import: 400 otherwise); the page and the HTML / Markdown exports link only web addresses
  (`citationLink` in reports-document.js, `is_web_url` in exports.rs).
- **Anonymous analyses are not stored**: `analytics::run` with no caller (the MCP tool) returns the
  result without a run row (`run_id` null); REST runs (rpt:write) are still logged.
- **Spatial concentration follows the Dasymetric service** (app.js `setConcOptions`): service down
  (its `/dsm/v1/meta` does not answer) -> the field shows only "Admin units"; running -> Dasymetric
  and Heatmap appear (disabled, with a hint, when the region has no hexagon layer). Checked again on
  every region change, so a service started later shows up without a reload.
- **Sums of human effects and of assets' economic loss** (user request 2026-12-08): human effects are
  one at a time (`humanEffectConflicts` drops the others) unless **Sum values** (`#humanSumValues`,
  `state.humanSum`) is checked; assets are one at a time except with the Economic metric, where the
  asset inputs become checkboxes and several add up. Damages `?combine=true` (`Filters.combine`,
  `aggregate` skips the item breakdown) on by-geography / by-hips / timeseries; Reports derives it from
  the stored query (several effects, or several assets with Economic: `results.rs filters`,
  `previewFiltersForTarget`). Checked: COL deaths 51,421 + missing 4,000 = 55,421 per place; NER crops
  + millet economic equal to the two alone (float4 `damages.economic`: last digits differ).
- **Users module** (user request 2026-12-08): sign-in with Google / Microsoft (OAuth 2.0 code flow,
  userinfo endpoint) in dix-dash `/auth` (`api/dash/src/users.rs`, UI `js/users.js`, Settings > Login
  and Settings > Users). `sys.users` (migration 023, role `dix_dash` writes it and creates / revokes
  `sys.api_keys`, new column `created_by`). Roles in `dix-common auth::role_scopes`: administrator
  `*`, analyst `*:read rpt:write ref:write`. The token's `sub` is `user:<id>`; `Auth::verify_user`
  reads role + enabled per request (60 s cache). Tested with AUTH_MODE=on on spare ports: admin /
  analyst / disabled users, 403 for analysts on /auth/users, analyst writes Reports, read-only key
  refused on write, key revoke, login redirect + state cookie, forged callback -> `#login=error`. Not
  tested against real Google / Microsoft (needs registered clients). Production: grant `dix_dash`
  to the dashboard's login role, set the provider settings in `.env`.
- **E-mail and password instead of Google / Microsoft** (user request 2026-12-09, replaces the OAuth
  sign-in above): migration 024 (`sys.users` keyed by lower-case e-mail, Argon2id `password_hash`,
  `failed_logins` / `locked_until`, `session_gen`; provider / subject dropped; `sys.user_tokens`
  one-use reset links, SHA-256 hashed). dix-dash `/auth/register`, `/login`, `/reset`, `/password`,
  `/users/{id}/reset-link` (`api/dash/src/users.rs`). Token `sub` = `user:<id>:<gen>`:
  `Auth::verify_user` checks the generation, a password change / reset raises it (other sessions out
  within the 60 s cache). 5 wrong passwords lock 15 min. Links use `DIX_PUBLIC_URL`, never the Host
  header. UI: one dialog with panels (users.js `authPanel`), pasted token kept under "API token".
- **No e-mail** (user request 2026-12-09, same day): SMTP / `lettre`, `/auth/forgot` and `/auth/confirm`
  removed. Forgotten password: an administrator makes a reset link (Settings > Users > Reset link)
  and hands it over; `dix-dash reset-link <e-mail>` prints one on the server (last administrator).
  The first `DIX_ADMIN_EMAILS` address to register while no enabled administrator exists starts as
  an enabled administrator (risk: register it right after deploying, before the site is public).
  `sys.user_tokens.purpose = 'confirm'` (migration 024 check) is no longer used.
- **Login and Users are one option; Reports behind the login** (user request 2026-12-08): Settings >
  Login opens the sign-in dialog when signed out, else the account dialog (Sign out; users and API
  keys for administrators). `enterReportsMode` waits for `dixMeReady` (users.js) and asks to sign in
  without a valid token (any kind: sign-in, dix-token JWT or API key), also for `?report=` links.
  Only the menu is closed: in AUTH_MODE=public the Reports API still answers anonymous reads.
  Default administrator: `DIX_ADMIN_EMAILS` in `.env` and `deploy/env.production.example`.
- **Reports private on the server** (user request 2026-12-08): `dix-common auth::PRIVATE_SERVICES =
  ["rpt"]`: with AUTH_MODE=public, Reports (REST, MCP, the AI prompt) needs a token; /health and the
  API docs stay open. Tested on spare ports: rpt anonymous 401, with token 200, /mcp 401, geo
  anonymous 200. AUTH_MODE=off still opens everything (development).
- **Published reports for everyone** (user request 2026-12-09): `dix-common app::build` opens
  `<prefix>/public` in every AUTH_MODE (only Reports has such routes). Reports `GET /public/reports`
  (status `published`, case ignored; region filter as `list_reports`, comma list allowed) and
  `GET /public/reports/{rep_id}/export` (HTML only, 404 unless published; results recomputed through
  `RPT_PEER_TOKEN` for an anonymous caller). Report options: Status is a select, Draft / Published.
  Dashboard: signed out, the Reports button opens `#publicReportsDialog` (reports.js
  `openPublicReports`); `?report=` links still ask to sign in. Tested: anonymous COL list shows only
  the published one, draft 404, private API 401, other services' /public 404.
- **Published reports as web pages** (user request 2026-12-09, replaces the printable export above):
  migration 025 `rpt.rp_published` (rep_id, html, published_at, published_by). Publishing
  (`reports-document.js buildPublishedPage`): the preview drawn again with status Published, each
  OpenLayers map awaited (`rendercomplete`, 10 s cap) and turned into a PNG (`mapImageData`), each
  Chart.js canvas into a PNG, editing tools / placeholders stripped, `/css/style.css` inlined, sent
  to `PUT /rpt/v1/reports/{id}/published` (rpt:write; must start `<!DOCTYPE html`), which also sets
  status Published; `DELETE` removes it and sets Draft. Triggered by the options form's Status
  (Draft <-> Published) and Export > "Publish as a web page" (re-publishes). Public
  `GET /rpt/v1/public/reports/{id}` serves the stored page with CSP `sandbox` (opaque origin: no
  access to the dashboard's localStorage token), `default-src 'none'`, images data:/https: and inline
  styles only; dix-dash now forwards `content-security-policy` and `x-content-type-options`. The list
  needs status published AND a stored page. Tested on a copy of the Madagascar report (2 maps, 3
  graphs): page 473 KB, images shown, maps drawn after the rendercomplete fix (first try caught an
  empty map), anonymous PUT 401, unpublish 404.
- **Status Published is enough to be public** (user correction 2026-12-09): the public list no longer
  needs a stored page (`has_page` in the list and in `get_report`); `GET /public/reports/{id}` without
  one serves `exports::to_html` built now (results through `RPT_PEER_TOKEN`; 7-13 s for COL Housing /
  Cultivos), same sandbox CSP. `openReport` (reports.js): an editor (rpt:write) opening a Published
  report without a page publishes it in the background.
- **Published pages follow edits** (user report 2026-12-09: rep_619d4e51bb was published empty, its
  section added after): a stored page counts only while `reports.updated <= published_at` (every
  edit touches `updated`; publish sets both in one transaction); otherwise the server serves the
  built-now page and `has_page` is false. api.js fires `dix-report-changed` after any non-GET to
  /rpt/v1/(reports|sections|queries|results|scenarios|citations) except `/published`;
  `scheduleRepublish` (reports-document.js) re-publishes 4 s after the last one, from the document on
  screen (`buildPublishedPage({rerender: false})`, waits while typing or drawing). The options form
  saves the status before publishing. Tested on a Madagascar copy: stale right after adding a
  section, current again 12 s later with the section and 5 images.
- **Maps in the server-built page** (user request 2026-12-09): `exports::collect` turns each map
  result into an inline SVG choropleth (`map_areas`: first series only, as the dashboard;
  geometries from Geography `/geography/features` simplify 0.0005 in batches of 250; quantile
  classes as `computeBreaksFor`; the result's legend colours; a `<title>` per place; legend below)
  in place of the table, so the public page and the HTML export show a map without scripts or
  tiles. No shapes -> the table as before. Test `exports::tests::map_draws_...`. Deaths in Colombia:
  101 of 112 places drawn, 159 KB, 2 s.

## 68. Hazards service: hazardous events (2026-12-09)

User decisions: a new service owns all hazardous events (GDACS moved in, not left in Damages); anyone
views, signed-in editors (`haz:write`: analysts and administrators) create, edit and delete; the affected
countries are kept; footprints are in the same schema as the events (`haz`).

- **`dix-haz`** (`api/haz`, port 9006, `/haz/v1`, MCP `my-dix-hazards`: `list_hazard_events`,
  `get_hazard_event`; OGC collection `hazevents` at `/haz/v1/ogc`, moved from Geography). Fields: HIP
  (type, cluster or specific hazard; at least the type), start (year required, month, day), end
  (optional), source (required), description, severity (yellow / orange / red), countries, name,
  footprint (optional, any GeoJSON geometry, made valid, lon/lat checked). Validation lists every
  problem in one 422. `PUT` without `footprint` keeps it, `footprint: null` removes it.
- **Schemas** (migration 026): `haz.events` (attributes; generated `date_from` / `date_to`),
  `haz.event_records`, `haz.footprints` (one geometry per event, GiST). Role `dix_haz` (027 adds it to
  `dix_service`). 026 first put the footprints in a schema `hfp`; 028 moved the table to `haz` and dropped
  `hfp` (user: one schema). 026 moved 159,505 events and 1,526 footprints and dropped `dmg.events`,
  `dmg.event_records` and the 148 `<REG>_haz` layers (temporary `geogra_id` indexes on `ref.ref_items` /
  `ref_series` make the delete take ~40 s instead of >10 min). `rpt_reader` reads both.
- **GDACS importer** `dix-haz-gdacs` (`services/hazards`, replaces `dix-dmg-gdacs`): alert -> severity
  (Green -> yellow), magnitude -> `intensity`; never overwrites an event with `updated_by` (edited by hand).
- **Dashboard** (`hazevents.js`, `#hazEventDialog`): + New event, ✎ edit / ⓘ view, delete with a second
  click, HIP cascade from `/dmg/v1/hips/tree`, footprint drawn on the map (`ol.interaction.Draw`, Done /
  Undo / Cancel) or loaded from a GeoJSON file; the list shows events with a footprint or entered by hand.
  `api.js` `hazEvents` reads `/haz/v1/events.geojson`.
- Damages lost `/events`, `list_events`, `get_event`; Geography lost `PUT .../hazevents` and its OGC API.
- Verified: API through the proxy (create / update / footprint removal / 422s / 403 anonymous / delete),
  signed-out view, and create-draw-edit-delete in the browser with a `*:read haz:write` token.
  `cargo test --workspace` and `pytest` pass. Diagram sources updated (overview, roles, geo,
  dmg_catalogues); the PNGs and the Word file need `node docs/database/make_docs.js --render` (NODE_PATH
  with docx and mermaid-cli was not set in this session).

## 69. Hazardous events in Reports; import from repositories (2026-12-09)

User decisions: one schema `haz` (migration 028 moved `hfp.footprints` to `haz.footprints`, dropped `hfp`);
hazardous events beside References and Functions, to list, visualize and import from repositories.

- **Reports > Hazardous events** (`api/dash/ui/js/reports-hazards.js`, `HazView`): the list in the right
  column (search, severity, source, years; 100 per page), the event in the middle (fields, footprint or
  centre on a map), Edit / Delete and + New event through the `HazEditor` dialog. A `dix-haz-changed` window
  event keeps this view and the dashboard's Hazardous events panel in step after edits and imports.
- **Repositories** (`api/haz/src/repos.rs`): GDACS (list `geteventlist/SEARCH` with `country=<region name>`,
  filtered by ISO3; import `geteventdata` + `polygons/getgeometry`, same footprint rule as `dix-haz-gdacs`),
  USGS ComCat (`fdsnws/event/1/query`, region bounding box, minimum magnitude; epicentre as footprint) and
  NASA EONET v3 (`events`, box west,north,east,south; positions as point / storm track LineString / MultiPoint
  / polygons). `GET /repositories`, `GET /repositories/{repo}/events` (haz:write: it calls the repository),
  `POST /repositories/{repo}/import` (1-100 ids; re-read with footprint; `import_event` upserts with
  `WHERE updated_by IS NULL`, keeps an earlier footprint when none is read). Migration 029 grants
  `geo.layer_data` (region box, countries of a footprint within 0.25 degrees).
- Verified live: COL 2025 gives GDACS 55, USGS 8 (M5+), EONET 19 records; imports from each (GDACS FL got its
  polygons, 32,176 km²), kept-on-reimport for an edited event, 403 signed out, the browser flow (search, map,
  pick, import, list, details, delete) and the signed-out read-only view. Test imports deleted; no MCP tool
  for repositories (writes).
- Reports top bar: the open report's title ("Open: ...") follows the Open Report button. Functions and
  Hazardous events open in the central section like References (CSS `functions-mode`: their list in column 2,
  the content in column 3, the report's header bar hidden; nothing in the far right column).

- 2026-12-09: the main map legend lists the shown hazardous events (their colour and name) with a Transparency slider for the hazard-events layer (0-90%, `map.js _renderHazLegend`, `#mapHazLegend` in the legend box).
- 2026-12-09: Reference menu: a map icon (🗺️) starts the options of references that can be drawn on the map (values below the country level, not per period), and the chosen reference shows its source (its citation, the URL as a link; `region_references` now returns `citation`; dix-ref rebuilt).
- 2026-12-09: the Reference map icon and the Multivariate option follow the Totalization geographic level: a reference counts only when the Reference aggregate gives that level values (stored there, rolled up from deeper units by aggre_function, or copied down from a subnational parent by disagg_function equal/copy/same); country level never; with no level, any value below the country. Checked on COL: Department 24 (all 33 units), Municipality 23 (acaps_access_events is level 1 only), Country and Neighbourhood 0.
- 2026-12-09 (supersedes the note above): a reference is drawn on the map at every geographic level it can be: at the map level itself (stored there or rolled up by its aggre_function), else per the deepest coarser subnational level that has values (refvar.js referenceLevelFor; the circles stand on those coarser units, `coarse` in referenceValuesFor(ids, true), named in the legend and the tooltips; the charts keep values of their places' own level). Country level: any reference with a country value. COL: Department/Municipality/Locality/UPZ/Neighbourhood 24 mappable, Country 110 of 111 (the per-period CHIRPS series stays Time Series only).
- 2026-12-09 Reports: one "+ Current view" (the separate "+ Headline figure" removed: the figure is one of its kinds). Map and graph results are stored as images of the analytics window (style.image, PNG / JPEG data URL, max 8 MB, checked by rpt models::check_style; reports.js captureResult): the map at its analytics size with its legend (html2canvas), graphs resized to their analytics size; a result is added or recaptured only while the dashboard has its query's filters. Older results without an image are still drawn from their query. Base maps other than OSM now load with crossOrigin (all answer CORS *), else the image cannot be exported. A Published report is read-only but for its header: the dashboard locks the document (rp-locked) and Reports answers 409 to every section/query/result/scenario/citation change and sync (main.rs unlocked()); back to Draft to edit. get_report returns published_at; the date is at the top of the document, the published page and the HTML export.
- 2026-12-09: a stored query keeps how the dashboard showed it (query.view: reference {ref_id, name, year, map_mode}, map {classification, classes, color, transparency, base_map, concentration, dsm_layer, center, zoom}, charts {geo_cross, ts_cross}, hazard_events {ids, transparency, in_query}; QueryDefinition.view in rpt openapi.json). Loading a query (↺) sets them again (reports.js applyViewOptions / applyViewAfterDraw) and says what could not be set. Whether the dashboard shows a query compares its filters only (queryFilters); a result added or recaptured updates the query's view. In Reports the top-bar menus (Reference, Settings, Hazardous events) open rightward (they were cut off on the left). The account name reads "Welcome, <name>".
- 2026-12-09: reports have an owner (migration 030, rpt.reports.owner = the creator's subject, set by POST /reports and import). Only the owner or an administrator (rpt:admin, included in "*") changes a report or anything in it (403 otherwise); deleting a report and saving or deleting functions and calculators is for administrators only. Reports made before 030 have no owner: administrators only. The analyst role is now *:read + rpt:write (no ref:write, haz:write): it reads references, functions and hazardous events. Dashboard: someone else's report opens read only (Preview, no Edit), administrators see a Delete button; the Functions view and the embedded Reference module (/auth/me scopes) hide their editing buttons for analysts.
- 2026-12-09: production check. cargo test (workspace) and uv run pytest (40) pass; clippy has style warnings only; release build of all 7 services OK. deploy/README: dix-haz in the enable step, ports 9000-9006, a Users/roles section, the migration 030 owner note. .gitignore keeps local .env.* copies out (not .env.example). No secrets in the pending changes.
- 2026-12-09: deployed to dix.osso.org.co (droplet resized to 2 vCPU / 4 GB / 80 GB): instance osso-dix, title OSSO DIX, database osso-dix restored from my-dix (row counts identical, migrations 001-030 applied), binaries built on the server (17 min), dix@ units for the 7 services, nginx site from deploy/nginx with the certbot lines kept (backup /root/dix5-site.conf.bak). DIX_5 services stopped and disabled, still installed (DIX5 database, /opt/dix5). Code went by git archive over ssh (no .git on the server).
- 2026-12-09: DIX_5 removed from dix.osso.org.co (dix5@ units and unit file, /opt/dix5, user dix5, DIX5 database, role dix5, dix5-mcp nginx snippets). The restore dump stays at /var/tmp/dix.dump (2 GB) until deleted.
- 2026-12-09: /mcp/hazards added to deploy/nginx/dix-mcp.conf and installed on dix.osso.org.co (backup /root/dix-mcp.conf.bak); all six MCP endpoints answer (reports needs a token).

## 70. Pacific countries from the shared DesInventar database; DELTA pending (2026-12-11)

User request: import the Pacific countries that had no records, splitting the Pacific database by country.

- DesInventar (8081) serves one shared Pacific database (`/data/desinventar/databases/Pacific`, level 0 =
  23 countries by ISO3, no lower levels, 1,320 cards) for any Pacific code (`vut`, `fji`, `pac`...).
  `geography.shared_database` (level 0 lists the region's ISO3) now makes `geography` add only the country
  unit and `datacards` keep only the cards whose `geo_cod0` is the region (`other_countries` in the stats).
  Test `test_etl_shared_database`.
- Hazard names there carry a code prefix (`FL - Flood`): `learn_rules` first takes the HIP of the exact
  global rule of the bare name (`=FLOOD`), then scores the bare English name (`hazards.CODE_PREFIX`).
  User decision: `REG=TS - TSUNAMI` -> Coastal Flooding, `REG=ST - SEVERE LOCAL STORM` -> Thunderstorm,
  `REG=VO - VOLCANO` -> Volcanic (as other regions map them), 63 rules, then `reclassify` (354 records moved).
  OT - Other, CE - Complex Emergency, TD - Technical Disaster stay Societal (19 records).
- Imported (register / geography / effects / hazards / datacards): ASM 15, COK 59, FJI 200, FSM 32,
  GUM 21, KIR 14, MHL 31, MNP 5, NCL 31, NIU 15, NRU 2, PLW 16, PNG 330, PYF 15, SLB 163, TKL 6, TON 105,
  TUV 23, VUT 159, WLF 6, WSM 63 = 1,311 records, all at the country unit, none failed. Left out: ETM (9
  East Timor cards; TLS has its own database), PCN (no cards). No boundaries (no Pacific maps zip); the
  Pacific region names in `geo.region` end with a space (as DesInventar has them).
- Also committed with it (work in progress before this section): `-u geofiles` zips and uploads the DTS
  files (`--dry-run` or no DELTA URL: zip only), `-u resendDR` upserts uploaded records again.
- DELTA, never uploaded (2026-12-12): with URL and key COL 292,345, KEN 13,098, ALB 10,476 (geofiles
  done), SYR 7,326, KGZ 3,504, SRB 2,697, MDG 2,392, TZA 1,270, ARM 37; without URL/key XKX 1,508, LCA
  223 and the 21 Pacific countries. Uploaded with gaps: ARG 2,167 failed (DELTA 500/502, run of
  2026-11-21), one refused record each in MEX, HND, PER, SLV, VNM (500 on Displaced), and 18,377
  incomplete records in 53 regions (NER 6,189, IDN 5,030, SEN 2,902...); 14 uploaded regions (VNM, MDV,
  MNG, GMB...) no longer have a DELTA URL/key. Nothing was sent.
- Git: pushed on 2026-12-14 to the public `https://github.com/mayandar/DIX` (section 25).
