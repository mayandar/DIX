# The my-dix database

Diagrams and data dictionary of the dix database (`<DIX_INSTANCE>-dix`, default `my-dix`):
PostgreSQL 16 + PostGIS 3.5, one schema per service. Built from the live `my-dix` and from
`packages/dix_common/src/dix_common/migrations/` (001-022, all applied) on **2026-12-03**. Row counts
are the planner's estimates on that day (`dmg.records` and the `etl` tables recounted on 2026-12-12, after the Pacific import) and are only there to show the order of magnitude
(the whole database is about 16 GB).

Contents

1. [Overview](#1-overview): schemas, owners, roles and grants
2. [Diagrams](#2-diagrams): the whole database, then one ER diagram per schema
3. [Conventions](#3-conventions) that every query depends on (guuid, ids, dirty dates, headline impacts)
4. [Data dictionary](#4-data-dictionary): every table and column, schema by schema
5. [Indexes, statistics, enums](#5-indexes-statistics-and-enum-types)
6. [Maintenance](#6-maintenance): migrations, materialized views, leftovers

The diagrams are images in `docs/database/` (`<name>.png`), rendered from the Mermaid sources next to
them (`<name>.mmd`); `docs/database/make_docs.js` re-renders them and builds the Word version of this
document, `docs/database/my-dix_database.docx`.

Legend for the dictionary tables: **PK** primary key, **FK** foreign key (target in the description),
**UQ** part of a unique constraint, **NN** `NOT NULL`. Types are PostgreSQL's (`varchar` has no length
unless stated).

---

## 1. Overview

| Schema | Owner (only writer) | What it holds | Tables | Biggest tables |
|---|---|---|---|---|
| `geo` | Geography (9004), role `dix_geo` | Regions (countries), layers, admin units and other geometries (guuid prefix tree) | 5 | `layer_data` 99 k rows, 1.1 GB (geometries) |
| `ref` | Reference (9001), role `dix_ref` | Reference datasets (population, GDP, indices...) and their values per admin unit and year / period | 5 | `ref_items` 7.5 M, `ref_series` 3.7 M |
| `dmg` | Damages (9002), role `dix_dmg` | Disaster records, their human effects, damaged assets, disruptions; HIPs catalogue | 16 + 2 materialized views | `records` 1.1 M, `human` 1.1 M, `damages` 1.1 M |
| `haz` | Hazards (9006), role `dix_haz` | Hazardous events: HIP, period, source, severity, affected countries, spatial footprints; links to records | 3 | `events` 160 k, `footprints` 1.5 k (55 MB) |
| `rpt` | Reports (9003), role `dix_rpt` | Reports, sections, queries, scenarios, formulas, calculators, analysis and AI runs, retrieval index | 16 | all small |
| `dsm` | Dasymetric (9005), role `dix_dsm` | Land cover / population / disturbance rasters summarised on H3 hexagons, and layers that weight them | 4 | `grid_cells` 33 M, 10 GB |
| `etl` | DIX_ETL (`dix-etl` CLI), role `dix_etl` | ETL state: DesInventar regions, DELTA ids, runs, transfer log, translation cache, place-code aliases | 6 | `delta_ids` 2.8 M, `transfer_log` 800 k |
| `sys` | shared (migrations, `dix-token`) | Applied migrations, built-in API keys | 2 + 1 view | - |
| `public` | PostGIS | `spatial_ref_sys`, `geometry_columns`, `geography_columns` only (the DIX_4 compatibility views are gone) | - | - |

**One writer per schema.** Each service writes only its own schema and reads others through grants.
The one exception is DIX_ETL, which writes `geo` (region, layers, layer_data) and `dmg` directly from
`services/etl/src/dix_etl/dix.py` (migration 015).

### Roles and grants

All service roles are `NOLOGIN` groups; deployments create login users `IN ROLE dix_<svc>` (locally
everything connects as `postgres`).

![Roles and grants](database/roles.png)

| Role | Writes | Reads | Notes |
|---|---|---|---|
| `dix_geo` | `geo` | - | |
| `dix_ref` | `ref` | `geo` | |
| `dix_dmg` | `dmg` (all tables, sequences) | `geo` | Owns `dmg.record_impacts` and `dmg.record_dsi` (only the owner can refresh them) |
| `dix_rpt` | `rpt` | `geo`, `ref`, `dmg`, `dsm` via `rpt_reader` | |
| `dix_dsm` | `dsm` | `geo` | |
| `dix_etl` | `etl`; `geo.region`, `geo.layers`, `geo.layer_data` (no DELETE); `dmg` via membership of `dix_dmg` | `geo` | Membership of `dix_dmg` lets it refresh the materialized views |
| `rpt_reader` | - | `geo`, `ref`, `dmg`, `dsm` | |
| `dix_service` | `sys.api_keys.last_used_at` | `sys` | Parent of every service role |

---

## 2. Diagrams

### 2.1 The whole database

How the schemas hang together: every dataset is located by an admin unit (`geo.layer_data.guuid`,
called `geo_id` / `geogra_id` elsewhere) and scoped by a region (`geo.region.region_id`, called
`reg_id` / `region_id`).

![The whole database](database/overview.png)

### 2.2 geo - Geography

![geo - Geography](database/geo.png)

### 2.3 ref - Reference

![ref - Reference](database/ref.png)

### 2.4 dmg - Damages: records and their facts

![dmg - records and their facts](database/dmg_records.png)

### 2.5 dmg - Damages: catalogues and hazards (HIPs)

![dmg - catalogues and hazards](database/dmg_catalogues.png)

### 2.6 rpt - Reports

![rpt - Reports](database/rpt.png)

### 2.7 dsm - Dasymetric

![dsm - Dasymetric](database/dsm.png)

### 2.8 etl - DIX_ETL, and sys

![etl - DIX_ETL](database/etl.png)

`sys.schema_migrations` and `sys.api_keys` have no relations; `sys.user_tokens.user_id` references
`sys.users`.

---

## 3. Conventions

These are not visible in the catalogue but every query relies on them.

- **guuid is the admin hierarchy.** `geo.layer_data.guuid` (the `geo_id` / `geogra_id` of every other
  schema) is the parent's guuid plus 5 characters: country `00046` (Colombia) → department
  `0004600002` → municipality `000460000200xxx`... Ancestors are prefixes
  (`dix_common.sql.ancestor_ids`), descendants are `guuid LIKE 'prefix%'` (or the range
  `>= id AND < id || 'Z'`, safe with the Windows collation). `guuid_parent` holds the same information.
  Non-admin geometries (basins) are also `layer_data` rows of their own layers; hazard event footprints
  are in `haz.footprints` (Hazards) since migration 026.
- **Layer ids**: `<REG>_country` (level 0), `<REG>_lev1` ... `<REG>_lev6` (admin levels; level n =
  DesInventar level n-1), `<REG>_basins` (the `<REG>_haz` hazard footprint layers were moved to
  `haz.footprints` by migration 026).
- **Region-defined ids**: a `dmg.humaneff`, `dmg.assets` or `dmg.sectors` id of the form
  `<REG>=<field>` is a DesInventar extra field of that region; ids without `=` are the standard,
  shared catalogue. `dmg.regeffects` lists which of them a region uses.
- **Dirty dates**: `dmg.records.year/month/day` may be 0 or out of range. Always go through
  `dix_common.sql.EVENT_DATE_EXPR` (missing month → June, missing day → 15th, day clipped to the
  month's length). Extended statistics `dmg.records_event_date` exist on that expression (migration
  006).
- **Headline impacts**: totals come from `dmg.record_impacts`, never from summing `dmg.human` (Sendai
  disaggregations `_adults`, `_children`, `_disabled`, `_elder`, `_female`, `_male`, `_poor` would
  double count). See [4.3](#43-dmg---damages) for the rules.
- **Only the latest HIPs catalogue** (`dmg.groups.cat_id = 'hips2.1.0'`, setting `HIPS_CATALOGUE`).
- **Published only**: analyses read `dmg.records.status = 'published'`.
- **Translations**: stored names are the source of truth (English for standard catalogues, the
  source language for region fields); `dmg.translation` / `ref.translation` rows give other
  languages for `?lang=xx`, falling back to the stored name.

---

## 4. Data dictionary

### 4.1 geo - Geography

#### `geo.region` - countries / regions (206 rows)

Master list of regions. A region is usually a country (ISO3 code); every other schema is scoped by it.

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| region_id | varchar | NN | PK | Region code, ISO 3166 alpha-3 for countries (`COL`) |
| name | varchar | NN | | Display name |
| description | text | | | |
| lang | varchar(2) | | | Main language of the region's data (`es`, `si`...) |
| sources | varchar | | | Where its disaster data comes from (`DI.net` = DesInventar) |
| export_url | varchar | | | DIX_4 DELTA export endpoint; superseded by `etl.regions.delta_url` |
| export_apikey | varchar | | | DIX_4 DELTA key; superseded by `etl.regions.delta_key` |
| region_rules | text | | | Native admin structure: `lev0- code, lev1- code, ...` |
| created, updated | timestamp | | | |
| tags | text | | | Free tags |
| access | text | NN | | `public` (default) or `private`: administrators only (migration 032) |

#### `geo.layer_type` - kinds of layer (7 rows)

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| id | varchar | NN | PK | `admin`, `places`, `buildings`, `roads`, `bussiness`, `hazevents`, `basins` |
| laytype_name | varchar | | | Display name |
| laytype_desc | varchar | | | |
| url | varchar | | | |

#### `geo.layers` - layers of a region (463 rows: 461 admin, 2 basins; the 148 hazevents layers went to `haz.footprints` in migrations 026 / 028)

One layer per admin level and per thematic geometry set of a region.

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| reg_id | varchar | NN | FK → geo.region | Region |
| lay_id | varchar | NN | PK | `<REG>_country`, `<REG>_lev<n>`, `<REG>_basins` |
| label | varchar | | | Short label |
| name | varchar | | | Level name in the region's language (`Departamento`, `Municipio`) |
| description | text | | | |
| source | varchar | | | Origin of the geometries |
| year_ini, year_end | integer | | | Validity of the boundaries |
| laytype_id | varchar | | FK → geo.layer_type | Kind of layer |

#### `geo.layer_data` - admin units and other geometries (99 k rows, 1.1 GB)

Each row is one place: an admin unit, a hazard footprint or a basin. Its `guuid` is the `geo_id`
used by every service.

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| guuid | varchar | NN | PK | geo_id; parent's guuid + 5 characters (default `gen_random_uuid()` is never used for admin units) |
| lay_id | varchar | NN | FK → geo.layers | Layer (and so admin level and region) |
| gid | varchar | | | Original id in the source (GADM id, DesInventar code...) |
| label | varchar | | | Name as in the source (often upper case) |
| code | varchar | | | Official code (DANE `08`, DesInventar code); used by the ETL to match datacards |
| name | varchar | | | Display name |
| guuid_parent | varchar | | FK → geo.layer_data | Parent unit (= guuid minus its last 5 characters) |
| geom | geometry(Geometry,4326) | | | Boundary / footprint, WGS84 (GiST indexed) |
| iso_code | varchar | | | ISO 3166-2 code when known (`CO-ATL`) |
| fullname | varchar | | | Path of names from the country (`Colombia/Atlántico`) |
| extid | varchar | | | DIX_4 DELTA id; now kept in `etl.delta_ids` (kind `division`) |

#### `geo.laydata_edges` - graph between geometries (empty)

Edges between places for network layers (rivers, power lines, roads).

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| lde_id | varchar | NN | PK | |
| gsource | varchar | | FK → geo.layer_data | From |
| gtarget | varchar | | FK → geo.layer_data | To |
| graphtype | varchar | | | Kind of network (rivers, power lines, routes) |

### 4.2 ref - Reference

#### `ref.reference` - the library of references (121 rows)

A named dataset: population, GDP, exchange rate, a vulnerability index...

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| ref_id | varchar | NN | PK | Reference id (`wb_gdp_usd`, `rpop_dane`, `acaps_isi`) |
| name | varchar | NN | | Display name (stored language; translations in `ref.translation`) |
| description | text | | | |
| reftype | varchar | | | `economic`, `exposure`, `vulnerability`, `geographic` |
| citation | varchar | | | How to cite the source |
| ext_reference | json | | | How to reach the external source to keep it updated (URLs, users, keys) |
| status | varchar | | | |
| metric | varchar | | | `number`, `rate`, `percentage`, `monetary` |
| aggre_function | varchar | | | How values combine upwards: `sum`, `average`, `min`, `max`, `first`, `last`; NULL = none |
| disagg_function | varchar | | | How a value splits downwards, same vocabulary |
| update_frequency | varchar | | | `yearly`, `monthly`... |
| options | json | | | Relations to show (sectors, assets, human effects, economic damages) |
| parent_id | varchar | | FK → ref.reference | Group reference (e.g. a set of World Bank indicators) |
| regions | varchar | | | DIX_4 free-text region list; superseded by `ref.ref_regions` |

#### `ref.ref_items` - yearly values (7.5 M rows)

One value per reference, place and year (or year range).

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| refit_id | varchar | NN | PK | Row id |
| ref_id | varchar | NN | FK → ref.reference | Reference |
| geogra_id | varchar | NN | FK → geo.layer_data | Place (geo_id, any admin level) |
| year_ini | integer | | | First year the value applies to |
| year_end | integer | | | Last year; NULL = only `year_ini` |
| months | varchar | | | Months covered, when not the whole year |
| value | double precision | | | The value, in the reference's metric |
| categories | json | | | Breakdown by category when the reference has one |

#### `ref.ref_series` - sub-yearly values (3.7 M rows)

One value per reference, place and period (pentad, dekad, day, month...), e.g. CHIRPS rainfall per
municipality and pentad.

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| ref_id | varchar | NN | PK, FK → ref.reference (cascade) | Reference |
| geogra_id | varchar | NN | PK, FK → geo.layer_data | Place |
| date_ini | date | NN | PK | First day of the period |
| days | smallint | NN | | Period length in days (> 0; pentads 5, the month's last 3-6) |
| value | real | | | |

#### `ref.ref_regions` - regions a reference applies to (4 rows)

No rows for a reference = available in every region.

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| ref_id | varchar | NN | PK, FK → ref.reference (cascade) | |
| region_id | varchar | NN | PK, FK → geo.region | |

#### `ref.translation` - reference names in other languages (118 rows)

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| ref_id | varchar | NN | PK | `ref.reference.ref_id` (no FK) |
| lang | varchar | NN | PK | BCP 47 style code (`es`, `pt-BR`), checked by regex |
| name | varchar | NN | | Translated name |
| description | text | | | Translated description |

### 4.3 dmg - Damages

#### `dmg.records` - disaster records (1.1 M rows: 1,114,221 published, 595 revision, 369 draft; 110 regions)

One row per disaster datacard: an occurrence of a hazard in one place and date, with its effects.

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| rec_uuid | varchar | NN | PK | Record id (record_id everywhere else) |
| reg_id | varchar | NN | FK → geo.region | Region |
| serial | varchar | NN | | Serial of the datacard in its source (DesInventar serial) |
| year | integer | NN | | Event year - **dirty**, read through `EVENT_DATE_EXPR` |
| month | integer | | | Event month, may be 0 / NULL |
| day | integer | | | Event day, may be 0 / NULL |
| sources | text | | | Information sources of the card |
| card_usereff | text | | | Free text effects as written in the card |
| status | dmg.rec_status | | | `published`, `draft`, `revision`; analyses use `published` |
| created, updated | timestamp | | | |
| eff_econusd | real | | | Direct economic loss, USD |
| eff_econlcu | real | | | Direct economic loss, local currency |
| eff_other | text | | | Other effects (text) |
| eff_withother | boolean | | | Card says there were other effects |
| card_version | varchar | NN | | Datacard format version |
| duration | integer | | | Event duration (days) |
| extid | varchar | | | DIX_4 DELTA id; now kept in `etl.delta_ids` (kind `record`) |
| card_userdate | varchar | | | Date as written in the card |
| comments | text | | | Datacard comments (written by the ETL) |

#### `dmg.human` - human effects per record (1.1 M rows)

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| record_id | varchar | NN | PK, FK → dmg.records | |
| humaneff_id | varchar | NN | PK, FK → dmg.humaneff | Indicator (`a2a_tot` deaths, `b4_female`...) |
| value | integer | | | Number of people; only `> 0` counts |
| withaffect | boolean | | | The card ticks "there were such effects" without a number |

#### `dmg.damages` - damaged assets per record (1.1 M rows)

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| record_id | varchar | NN | PK, FK → dmg.records | |
| asset_id | varchar | NN | PK, FK → dmg.assets | Asset (indexed) |
| total | real | | | Total affected units |
| destroyed | real | | | Destroyed units |
| damaged | real | | | Damaged units |
| economic | real | | | Economic loss of this asset |
| extid | varchar | | | DIX_4 DELTA id; now `etl.delta_ids` kind `damage` |

#### `dmg.disruptions` - service disruptions per record and sector (494 k rows)

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| record_id | varchar | NN | PK, FK → dmg.records | |
| sector_id | varchar | NN | PK, FK → dmg.sectors | |
| disruptnum | integer | | | Number of disruptions |
| extid | varchar | | | DIX_4 DELTA id; now `etl.delta_ids` kind `disruption` |

#### `dmg.sectrecord` - sectors a record affects (empty in my-dix)

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| record_id | varchar | NN | PK, FK → dmg.records | |
| sector_id | varchar | NN | PK, FK → dmg.sectors | |
| has_damage | boolean | | | Sector had damage |
| has_disruption | boolean | | | Sector had disruption |
| extid | varchar | | | DELTA id (`etl.delta_ids` kind `sector_record`) |

#### `dmg.georecord` - where a record happened (1.1 M rows)

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| record_id | varchar | NN | PK, FK → dmg.records | |
| geogra_id | varchar | NN | PK, FK → geo.layer_data | Admin unit (finest known; indexed) |
| location | text | | | Place as written in the card |

#### `dmg.groupsrecord` - classification of a record (1.1 M rows)

Links a record to groups of any catalogue; the hazard is the group with `cat_id = 'hips2.1.0'`.

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| record_id | varchar | NN | PK, FK → dmg.records | |
| grp_id | varchar | NN | PK, FK → dmg.groups | HIP (or other group); indexed |
| grp_info | text | | | Original value that was mapped (e.g. the DesInventar event name) |

#### `dmg.humaneff` - human-effect indicators (586 rows)

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| id | varchar | NN | PK | Sendai-style code: `a2a` deaths, `a3a` missing, `b2` injured, `b3` living in damaged dwellings, `b4` in destroyed dwellings, `b5` livelihoods..., suffix `_tot` or a disaggregation (`_female`, `_children`...); `<REG>=<field>` for region fields |
| description | text | | | |
| type | dmg.eff_type | | | Headline family: `deaths`, `missing`, `injured`, `directaffected`, `indirectaffected`, `evacuated`, `relocated`, `displaced`, `otherhuman` |
| codeqt | varchar | | | Source field for the quantity (`=eff_deaths`, `=ext_deaths_female`) |
| codeql | varchar | | | Source field for the yes/no flag (`=eff_withdeaths`) |
| name | varchar | | | Display name |

#### `dmg.assets` - assets (4,698 rows)

Master list of things that are damaged, destroyed or lost.

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| id | varchar | NN | PK | Asset id (`C3`, `dis348`, `<REG>=<field>`) |
| name | varchar | NN | | |
| description | text | | | |
| sector_id | varchar | | FK → dmg.sectors | Sector it belongs to |
| parent_id | varchar | | FK → dmg.assets | Parent asset |
| codeqt_tot, codeqt_dst, codeqt_dmg, codeqt_eco | varchar | | | Source fields for total / destroyed / damaged / economic loss |
| measure | varchar | | | Unit (`units`, `ha`, `km`...) |
| extid | varchar | | | |
| code | varchar | | | |
| kind | varchar | NN | | What the row really is (default `asset`): `asset` (physical; the only kind in headline totals), `metadata`, `money`, `indicator`, `people`, `relief`, `response` |

#### `dmg.sectors` - economic sectors (20 rows)

Tree: `01` Productive > `0101` Agriculture, `0102` Industry; `02` Social > `0203` Housing; `03`
Infrastructures; `04` Cross-cutting.

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| id | varchar | NN | PK | Hierarchical code, 2 digits per level |
| name | varchar | NN | | |
| description | text | | | |
| parent_id | varchar | | FK → dmg.sectors | |
| codeql | varchar | | | Source yes/no field(s) (`=eff_withhealth_sec`) |
| extid | varchar | | | |

#### `dmg.regeffects` - which effects / sectors / assets a region uses (12 k rows)

No primary key; one row per (region, item), with one of the three item columns set.

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| reg_id | varchar | NN | FK → geo.region | |
| humaneff_id | varchar | | FK → dmg.humaneff | |
| sector_id | varchar | | FK → dmg.sectors | |
| asset_id | varchar | | FK → dmg.assets | |
| extid | varchar | | | DIX_4 DELTA id of the asset (`etl.delta_ids` kind `asset`) |

#### `dmg.catalogue` - classification catalogues (2 rows)

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| id | varchar | NN | PK | `hips2.1.0` (UNDRR-ISC Hazard Information Profiles), `disaster_events` |
| name | varchar | | | |
| description | text | | | |
| source | varchar | | | |
| owner | varchar | | | |

#### `dmg.groups` - catalogue items: the HIPs tree (283 rows)

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| cat_id | varchar | NN | FK → dmg.catalogue | Catalogue (indexed) |
| id | varchar | NN | PK | Item id (`hips210_1042`) |
| code | varchar | | | HIP code (`MH`, `MH0600`) |
| name | varchar | | | Short name (translations in `dmg.translation`, entity `hazard`) |
| fullname | varchar | | | Path `Type/Cluster/Hazard` |
| description | text | | | |
| parent_id | varchar | | FK → dmg.groups | |
| level | integer | | | 1 type (8), 2 cluster (37), 3 hazard (238) |
| join_rules | varchar | | | How source event names map to this HIP: `REG=NAME\|...`, `=NAME` for every region, `?OTHER>word,word` keyword fallback (used by the ETL) |
| reference | varchar | | | |
| extid | varchar | | | |
| keywords | text | | | Search keywords |

#### `dmg.groups_edges` - relations between HIPs (1,160 rows)

The HIPs network (cascading / associated hazards).

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| gre_id | varchar | NN | PK | |
| source | varchar | | FK → dmg.groups | |
| target | varchar | | FK → dmg.groups | |
| weight | integer | | | |

#### `dmg.layer_group` - geometries grouped by catalogue item (empty)

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| grp_id | varchar | NN | PK, FK → dmg.groups | |
| geo_id | varchar | NN | PK, FK → geo.layer_data | |
| desc | text | | | |

#### `dmg.translation` - names in other languages (762 rows)

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| entity | varchar | NN | PK | `sector`, `asset`, `hazard` |
| id | varchar | NN | PK | `dmg.sectors.id`, `dmg.assets.id` or `dmg.groups.id` (no FK) |
| lang | varchar | NN | PK | Language code (regex checked) |
| name | varchar | NN | | Translated short name (hazard paths are rebuilt from the ancestors' names) |
| description | text | | | |

#### `dmg.record_impacts` - materialized view: headline impacts per record (1.1 M rows)

One row per record (unique index on `record_id`). Refresh with
`REFRESH MATERIALIZED VIEW CONCURRENTLY` after imports (`POST /dmg/v1/admin/refresh-views`, or the
ETL). Same formulas as the human headline in `api/dmg/src/analysis.rs`.

Rules: standard human effects only (no Sendai disaggregations, no `<REG>=` fields); deaths, missing
and injured are at least the sum of their breakdowns; b4 + b5 count only for what exceeds victims,
b3 only for what exceeds indirectly affected; assets with `kind = 'asset'` only; values `> 0` only.

| Column | Type | Description |
|---|---|---|
| record_id | varchar | `dmg.records.rec_uuid` |
| deaths, missing, injured | numeric | Human effect totals by `humaneff.type` |
| directaffected, indirectaffected | numeric | |
| evacuated, relocated, displaced, otherhuman | numeric | |
| assets_destroyed, assets_damaged | real | Sum of physical asset units |
| economic_assets | real | Sum of `damages.economic` for physical assets |
| economic_usd | real | `records.eff_econusd` |

#### `dmg.record_dsi` - materialized view: Disaster Severity Index indicators (427 k rows)

Only records with at least one indicator; refreshed with `record_impacts`.

| Column | Type | Description |
|---|---|---|
| record_id | varchar | |
| affected_population | bigint | `b4_tot` |
| mortality_missing | bigint | `a2a_tot` + `a3a_tot` |
| affected_crop_area, crop_failure_area | real | Sector `0101` assets (total / destroyed) |
| collapsed_houses, damaged_houses | real | Sector `0203` assets (destroyed / damaged) |

### 4.4 rpt - Reports

#### `rpt.reports` - reports (6 rows)

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| rep_id | varchar | NN | PK | |
| title | varchar | NN | | |
| author | varchar | NN | | |
| summary | text | | | |
| status | varchar | | | |
| created | time | | | DIX_4 schema quirk (time, not timestamp); not used |
| updated | timestamp | | | |
| report_type | varchar | | | `plain`, `json`, `infographic` |
| options | json | | | Sharing and automatic generation (periodicity) |
| regions | varchar | | | DIX_4 free text; superseded by `rpt.rp_report_regions` |
| owner | varchar | | | Who created it (caller subject, migration 030); only the owner or an administrator changes it; NULL = before 030, administrators only |

#### `rpt.rpsections` - sections of a report (8 rows)

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| sct_id | varchar | NN | PK | |
| rep_id | varchar | NN | FK → rpt.reports (cascade) | |
| subtitle | varchar | | | |
| observation | text | | | Section text |
| layout | json | | | Layout of the section's results |
| order | integer | | | Position in the report (0-based) |

#### `rpt.rpqueries` - queries of a section (8 rows)

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| qry_id | varchar | NN | PK | |
| sct_id | varchar | NN | FK → rpt.rpsections (cascade) | |
| name | varchar | NN | | |
| description | text | | | |
| query | json | NN | | Snapshot of the dashboard filters, replayed through Damages `/dmg/v1/analysis/...` |

#### `rpt.rpresults` - how a query's result is shown (16 rows)

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| res_id | varchar | NN | PK | |
| qry_id | varchar | NN | FK → rpt.rpqueries (cascade) | |
| name | varchar | NN | | |
| description | text | | | |
| style | json | NN | | Chart / table / map style |

#### `rpt.rpscenarios` and `rpt.rpscen_details` - scenarios (5 + 5 rows)

A scenario hangs from a section; its details link it to references and formulas.

| Table.Column | Type | Null | Key | Description |
|---|---|---|---|---|
| rpscenarios.sce_id | varchar | NN | PK | |
| rpscenarios.sct_id | varchar | NN | FK → rpt.rpsections (cascade) | |
| rpscenarios.name | varchar | NN | | |
| rpscenarios.description | text | | | |
| rpscen_details.scd_id | varchar | NN | PK | |
| rpscen_details.sce_id | varchar | NN | FK → rpt.rpscenarios (cascade) | |
| rpscen_details.ref_id | varchar | | FK → ref.reference | Reference used |
| rpscen_details.fnc_id | varchar | | FK → rpt.rp_functions | Formula used |
| rpscen_details.links | json | | | How inputs are bound and the output presented |

#### `rpt.rpcitations` - citations of a report

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| cit_id | varchar | NN | PK | |
| rep_id | varchar | | FK → rpt.reports (cascade) | |
| citation | varchar | NN | | |
| url | varchar | | | |

#### `rpt.rp_published` - published reports as web pages (migration 025)

One row per published report: the standalone page made by the dashboard when it was published
(graphs and maps as PNG images), shown to anyone at `GET /rpt/v1/public/reports/{rep_id}`. `rep_id`
(PK, FK → rpt.reports, cascade), `html` (text), `published_at` (timestamptz), `published_by` (who
published it). Publishing again replaces it; status Draft deletes it.

#### `rpt.rp_report_regions` - regions a report applies to (6 rows)

No rows = every region. `rep_id` (PK, FK → rpt.reports, cascade), `region_id` (PK, FK → geo.region).

#### `rpt.rp_functions` and `rpt.rp_function_inputs` - formulas (7 + 1 rows)

DIX_4 `ref_functions` / `ref_func_details`.

| Table.Column | Type | Null | Key | Description |
|---|---|---|---|---|
| rp_functions.fnc_id | varchar | NN | PK | |
| rp_functions.name | varchar | NN | | |
| rp_functions.description | text | | | |
| rp_functions.formula | json | NN | | Formula DSL (`$REF(...)` lookups, operations), evaluated safely |
| rp_functions.author | varchar | | | |
| rp_functions.citation | varchar | NN | | |
| rp_functions.disclaimer | varchar | | | |
| rp_function_inputs.funref_id | varchar | NN | PK | |
| rp_function_inputs.fnc_id | varchar | NN | FK → rpt.rp_functions | |
| rp_function_inputs.ref_id | varchar | | FK → ref.reference | Reference the formula reads |

#### `rpt.rp_calculators` - calculators

Typed inputs wrapping one or more formulas.

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| calc_id | varchar | NN | PK | |
| name | varchar | NN | | |
| description | text | | | |
| inputs | jsonb | NN | | `[{name, type, unit, default, description}]` |
| steps | jsonb | NN | | `[{fnc_id, bind: {arg: input or step output}}]` |
| outputs | jsonb | NN | | `[{name, from, unit}]` |
| disclaimer | text | | | |
| author, citation | varchar | | | |
| status | varchar | NN | | `draft` (default), `published`, `archived` |
| created_at, updated_at | timestamptz | NN | | |

#### `rpt.rp_analysis_runs` - analytics runs (16 rows)

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| run_id | uuid | NN | PK | |
| method | varchar | NN | | Analysis method (`impact_trend`...) |
| params | jsonb | NN | | Method parameters |
| inputs | jsonb | NN | | Views and filters read |
| code_version | varchar | | | Version of the code that ran it |
| status | varchar | NN | | `queued`, `running`, `done`, `failed` |
| outputs | jsonb | | | Results |
| error | text | | | |
| requested_by | varchar | | | |
| rep_id | varchar | | FK → rpt.reports (set null) | |
| started_at, finished_at, created_at | timestamptz | | | |

#### `rpt.rp_ai_runs` - AI generation runs (3 rows)

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| run_id | uuid | NN | PK | |
| task | varchar | NN | | What was asked (draft a section, summarise...) |
| provider | varchar | NN | | `anthropic`, `openai`, `ollama` |
| model | varchar | NN | | |
| prompt | text | | | |
| tools_called | jsonb | NN | | Tool calls made |
| inputs | jsonb | NN | | |
| output | text | | | Generated text |
| rep_id | varchar | | FK → rpt.reports (set null) | |
| sct_id | varchar | | FK → rpt.rpsections (set null) | |
| status | varchar | NN | | `draft`, `accepted`, `rejected` (human review) |
| reviewer | varchar | | | |
| tokens_in, tokens_out | integer | | | |
| created_at | timestamptz | NN | | |

#### `rpt.rp_sources` and `rpt.rp_source_cache` - external sources (empty)

| Table.Column | Type | Null | Key | Description |
|---|---|---|---|---|
| rp_sources.src_id | varchar | NN | PK | |
| rp_sources.name | varchar | NN | | |
| rp_sources.kind | varchar | NN | | `rest`, `mcp`, `file`, `ogc` |
| rp_sources.url | varchar | | | |
| rp_sources.auth_ref | varchar | | | Name of an environment secret, never the secret |
| rp_sources.refresh | interval | | | |
| rp_sources.license, citation | text | | | |
| rp_sources.status | varchar | NN | | `active`, `disabled` |
| rp_source_cache.cache_id | uuid | NN | PK | |
| rp_source_cache.src_id | varchar | NN | FK → rpt.rp_sources (cascade), UQ | |
| rp_source_cache.request_key | text | NN | UQ | |
| rp_source_cache.content_hash | varchar | NN | UQ | |
| rp_source_cache.content_type, content | varchar, jsonb | | | Cached response |
| rp_source_cache.fetched_at, expires_at | timestamptz | | | |

#### `rpt.rp_embeddings` - retrieval index

Text chunks of reports, sections, citations, functions, calculators and references, with an optional
embedding and a full-text column.

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| emb_id | bigint (serial) | NN | PK | |
| object_type | varchar | NN | UQ | `report`, `section`, `citation`, `function`, `calculator`, `reference` |
| object_id | varchar | NN | UQ | Id of that object |
| chunk_no | integer | NN | UQ | Chunk number (0...) |
| content | text | NN | | Chunk text |
| model | varchar | NN | UQ | Embedding model; `none` when only full text is kept |
| embedding | real[] | | | Vector (pgvector is not installed in my-dix) |
| created_at | timestamptz | NN | | |
| rep_id | varchar | | | Report the chunk belongs to (no FK) |
| tsv | tsvector | | | Generated `to_tsvector('simple', content)`, GIN indexed |

### 4.5 dsm - Dasymetric

A raster (land cover, population, disturbance) is summarised once on an H3 grid per region; a layer is
a grid plus a weight per class, used to spread a value known per admin unit over hexagons.

#### `dsm.sources` - rasters (269 rows: 81 io-lulc, 94 ghs-pop, 94 opera-dist)

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| src_id | varchar | NN | PK | `<REG>_lulc_2023_100m`... |
| name | varchar | NN | | `Esri Sentinel-2 LULC 2023 (100 m)` |
| path | varchar | NN | | GeoTIFF / VRT on the service's disk |
| scheme | varchar | NN | | Raster codes → classes: `io-lulc` (default), `ghs-pop`, `opera-dist` (`lulc.SCHEMES`) |
| year | smallint | | | Year of the data |
| resolution_m | real | | | Pixel size, metres |
| bounds | double precision[] | | | West, south, east, north (WGS84) |
| notes | text | | | |
| created_at | timestamptz | NN | | |
| date_from | date | | | First day the data covers (NULL: the whole year) |
| date_to | date | | | Last day the data covers (NULL: the whole year) |

#### `dsm.grids` - one H3 resolution over a region from one source (699 rows)

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| grid_id | varchar | NN | PK | `<REG>_<src_id>_r<res>` |
| reg_id | varchar | NN | FK → geo.region, UQ | |
| src_id | varchar | NN | FK → dsm.sources, UQ | |
| h3_res | smallint | NN | UQ | H3 resolution 0-15 |
| cells | integer | | | Distinct hexagons |
| pieces | integer | | | Hexagon × admin unit rows |
| units | integer | | | Admin units with data |
| area_ha | double precision | | | Total hectares |
| seconds | real | | | Build time |
| built_at | timestamptz | NN | | |

#### `dsm.grid_cells` - hectares per class in each hexagon × admin unit piece (33 M rows, 10 GB)

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| grid_id | varchar | NN | PK, FK → dsm.grids (cascade) | |
| h3 | varchar(16) | NN | PK | H3 cell index |
| geo_id | varchar | NN | PK | Finest admin unit painted on those pixels (no FK; ancestors are its prefixes; indexed with `varchar_pattern_ops` for `LIKE`) |
| area_ha | real | NN | | Hectares with data (no-data excluded) |
| class_ha | real[] | NN | | Hectares per class, in the scheme's class order (io-lulc: water, trees, flooded_vegetation, crops, built_area, bare_ground, snow_ice, clouds, rangeland) |

#### `dsm.layers` - weighted layers (2,853 rows)

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| layer_id | varchar | NN | PK | `COL_population_r5` |
| grid_id | varchar | NN | FK → dsm.grids (cascade) | Indexed |
| name | varchar | NN | | `Population (built area) · H3 5` |
| description | text | | | |
| preset | varchar | | | `lulc.PRESETS` key (`population`, `built`...), NULL for custom weights |
| weights | jsonb | NN | | `{class: weight}`, e.g. `{"built_area": 1.0, "crops": 0.05}` |
| created_at | timestamptz | NN | | |

### 4.6 etl - DIX_ETL

#### `etl.regions` - regions imported from DesInventar (117 rows)

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| region_id | varchar | NN | PK, FK → geo.region | |
| source | varchar | NN | | `DI.net` (default) |
| di_country | varchar | | | DesInventar country code when not the region id (the Pacific countries need none: DesInventar serves its shared Pacific database for each code, split by `geo_cod0`) |
| delta_url | varchar | | | DTS / DELTA endpoint |
| delta_key | varchar | | | DELTA API key |
| enabled | boolean | NN | | Included in batch runs |
| created_at, updated_at | timestamptz | NN | | |

#### `etl.delta_ids` - DELTA ids of uploaded objects (2.8 M rows)

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| region_id | varchar | NN | PK | |
| kind | varchar | NN | PK | `record`, `division`, `asset`, `sector_record`, `damage`, `disruption`, `human`, `incomplete` |
| local_id | varchar | NN | PK | rec_uuid, geography code, asset id or `<rec_uuid>\|<sector or asset id>` |
| delta_id | varchar | NN | | Id in DELTA (indexed with region and kind) |
| updated_at | timestamptz | NN | | |

#### `etl.runs` - one row per CLI run (1,551 rows)

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| run_id | uuid | NN | PK | |
| region_id | varchar | NN | | |
| command | varchar | NN | | CLI command (`import`, `upload`...) |
| status | varchar | NN | | `running`, `done`, `failed` |
| stats | jsonb | NN | | Counts |
| report | text | | | Markdown report (uploads) |
| error | text | | | |
| started_at | timestamptz | NN | | |
| finished_at | timestamptz | | | |

#### `etl.transfer_log` - per-record upload log (800 k rows)

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| log_id | bigint (serial) | NN | PK | |
| run_id | uuid | | FK → etl.runs (set null) | |
| region_id | varchar | NN | | |
| record_id | varchar | | | rec_uuid |
| log | text | | | Message |
| created_at | timestamptz | NN | | |

#### `etl.translations` - translation cache (1,247 rows)

Each text is translated once, ever.

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| src_text | text | NN | PK | Original text |
| src_lang | varchar | NN | PK | |
| dest_lang | varchar | NN | PK | |
| translated | text | NN | | |
| service | varchar | | | Translation service used |
| created_at | timestamptz | NN | | |

#### `etl.geo_aliases` - merged DesInventar place codes (68 rows)

A DesInventar code merged into another unit in a geography review keeps resolving: datacards with it
go to `geo_id`, and geography imports do not add it back.

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| region_id | varchar | NN | PK | |
| level | integer | NN | PK | DIX admin level 1-6 (1 = DesInventar level 0) |
| code | varchar | NN | PK | DesInventar code at that level |
| geo_id | varchar | NN | | `geo.layer_data.guuid` it resolves to (any level; no FK) |
| note | text | | | Why |

### 4.7 sys - shared

#### `sys.schema_migrations` - applied migrations (22 rows)

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| version | varchar | NN | PK | File name without `.sql` (`021_etl_geo_aliases`) |
| checksum | varchar | NN | | File checksum; `dix-migrate` warns when an applied file changes |
| applied_at | timestamptz | NN | | |

#### `sys.api_keys` - built-in API keys (1 row)

Keys look like `dix_<key_id>_<secret>`; only a SHA-256 of the secret is stored.

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| key_id | varchar | NN | PK | |
| name | varchar | NN | | Who / what the key is for |
| secret_hash | varchar | NN | | SHA-256 of the secret |
| scopes | text[] | NN | | `<service>:read`, `<service>:write`... |
| created_at | timestamptz | NN | | |
| expires_at, revoked_at, last_used_at | timestamptz | | | |

#### `sys.users` - dashboard users (migrations 023, 024)

Written by dix-dash (role `dix_dash`); the services read role, enabled flag and session generation on
every request.

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| user_id | bigserial | NN | PK | Tokens name it: `user:<user_id>:<session_gen>` |
| email | varchar | NN | UQ | Lower case; the sign-in name |
| name | varchar | | | |
| password_hash | varchar | | | Argon2id PHC string; null: no password yet ("forgot password" sets one) |
| role | varchar | NN | | `administrator` or `analyst` |
| enabled | boolean | NN | | False until an administrator enables it (the first `DIX_ADMIN_EMAILS` address starts enabled) |
| failed_logins | integer | NN | | Wrong passwords in a row; 5 lock the account |
| locked_until | timestamptz | | | |
| session_gen | integer | NN | | Raised on a password change or reset: older tokens stop working |
| created_at, last_login_at | timestamptz | | | |

#### `sys.user_tokens` - one-use password-reset links (migration 024)

Made by an administrator (Settings > Users) or `dix-dash reset-link <e-mail>`; nothing is e-mailed.

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| token_hash | varchar | NN | PK | SHA-256 of the token in the link |
| user_id | bigint | NN | FK | `sys.users`, cascade |
| purpose | varchar | NN | | `reset` (`confirm` allowed by the check, unused) |
| expires_at | timestamptz | NN | | One hour after creation |
| used_at, created_at | timestamptz | | | |

#### `sys.unvalidated_constraints` - view

Foreign keys in `geo`, `ref`, `dmg`, `rpt` left `NOT VALID` because of orphan rows (columns
`schema_name`, `table_name`, `constraint_name`, `definition`). Empty in my-dix: every FK is validated.

---

### 4.8 haz - Hazards

Written only by the Hazards service (9006, role `dix_haz`) and its GDACS importer `dix-haz-gdacs`
(migration 026, which moved the former `dmg.events` / `dmg.event_records` here and the footprints out of
Geography's `<REG>_haz` layers). Events and their footprints are both in `haz` (026 put the footprints in a schema `hfp`; 028 moved them
to `haz.footprints` and dropped it). HIP names, the DIX regions and their country geometries are read from `dmg.groups` /
`dmg.translation`, `geo.region` and `geo.layer_data` (grants). Events imported from a repository in the
dashboard (GDACS, USGS, NASA EONET) have ids `gdacs:`, `usgs:`, `eonet:<category>:` and `created_by` set to
who imported them.

#### `haz.events` - hazardous events (160 k rows: GDACS, and events entered by hand)

| Column | Type | Null | Key | Description |
|---|---|---|---|---|
| event_id | varchar | NN | PK | `gdacs:<type>:<id>` (imported) or `haz_<10 hex>` (entered by hand) |
| hip_id | varchar | NN | FK → dmg.groups | A HIP type, cluster or specific hazard (at least the type; indexed) |
| start_year, start_month, start_day | smallint | year NN | | Start: the year at least (a day needs its month) |
| end_year, end_month, end_day | smallint | | | End (optional; a month needs its year) |
| date_from, date_to | date | | generated | First and last day covered: "2024" = 2024-01-01..2024-12-31; no end = the start's period. CHECK date_to >= date_from (indexed) |
| source | varchar | NN | UQ (with event_type, source_id) | Where the information comes from (not blank) |
| description | text | | | GDACS: its HTML description |
| severity | varchar | | | `yellow`, `orange`, `red` (GDACS alert Green / Orange / Red) |
| countries | varchar[] | NN | | ISO3 of every affected country (GIN indexed) |
| regions | varchar[] | NN | | Of those, the DIX regions (GIN indexed) |
| name | text | | | |
| source_id, event_type | varchar | | UQ | The source's id and type code (`EQ`, `TC`, `FL`, `VO`, `DR`, `WF`) |
| glide | varchar | | | GLIDE number when given |
| alert_score | real | | | GDACS alert score |
| intensity, intensity_unit, intensity_text | | | | Magnitude / wind speed... as the source gives it |
| iso3, lon, lat, episode, url | | | | Main country, centre, latest episode, report page (GDACS) |
| data | jsonb | NN | | The source record as received |
| footprint_status | varchar | | | Importer: NULL not fetched, `done`, `none`, `error` |
| created_by, updated_by | varchar | | | Who entered / last edited it (`user:<id>` or a token's subject); NULL: imported. An event with `updated_by` is never overwritten by an import |
| created, updated | timestamptz | NN | | |

#### `haz.event_records` - event ↔ record links (empty)

Candidate links found by hazard, date window and footprint, then reviewed: `event_id` (PK, FK →
haz.events, cascade), `record_id` (PK, FK → dmg.records, cascade; indexed), `method`, `score`, `status`
(`candidate`, `accepted`, `rejected`), `reviewer`, `created`.

#### `haz.footprints` - spatial footprints (1,526 rows, 55 MB)

One geometry per event: `event_id` (PK, FK → haz.events, cascade), `geom` (geometry 4326, any type,
made valid; GiST indexed), `source` (GDACS, Copernicus, "drawn on the map", a file name), `updated`.

## 5. Indexes, statistics and enum types

Besides primary keys and unique constraints:

| Table | Index | Definition | Why |
|---|---|---|---|
| geo.layer_data | `layer_data_idx` | GiST (geom) | Spatial queries |
| geo.layer_data | `layer_data_lay_idx` | (lay_id) | Units of a level |
| geo.layer_data | `layer_data_parent_idx` | (guuid_parent) | Children of a unit |
| ref.ref_items | `ref_items_ref_idx` | (ref_id, geogra_id) | Values of a reference |
| ref.ref_series | `ref_series_date_idx` | (ref_id, date_ini) | Periods of a reference |
| dmg.records | `idx_records_reg_status` | (reg_id, status) | Region scoping |
| dmg.damages | `idx_damages_asset` | (asset_id) | |
| dmg.georecord | `idx_georecord_geo` | (geogra_id) | Records of a place |
| dmg.groupsrecord | `idx_groupsrecord_grp` | (grp_id) | Records of a hazard |
| dmg.groups | `idx_groups_cat` | (cat_id) | |
| haz.events | `events_hip_idx`, `events_dates_idx`, `events_regions_idx`, `events_countries_idx` | (hip_id), (date_from, date_to), GIN (regions), GIN (countries) | |
| haz.event_records | `event_records_record_idx` | (record_id) | |
| haz.footprints | `footprints_geom_idx` | GiST (geom) | |
| dmg.record_impacts / record_dsi | `record_impacts_pk`, `record_dsi_pk` | UNIQUE (record_id) | Needed by `REFRESH ... CONCURRENTLY` |
| dsm.grid_cells | `grid_cells_geo_idx` | (grid_id, geo_id varchar_pattern_ops) | Cells under an admin unit (`LIKE 'prefix%'`) |
| dsm.layers | `layers_grid_idx` | (grid_id) | |
| etl.delta_ids | `delta_ids_delta` | (region_id, kind, delta_id) | Reverse lookup from DELTA |
| rpt.rp_embeddings | `rp_embeddings_tsv`, `rp_embeddings_object` | GIN (tsv), (object_type, object_id) | Full-text search |
| rpt.rp_analysis_runs | `rp_analysis_runs_method_idx` | (method, created_at DESC) | |

**Extended statistics**: `dmg.records_event_date` on the cleaned event date (migration 006); without it
the planner guesses 1 % selectivity for date filters (21 s → 0.07 s on a COL analysis).

**Enum types** (schema `dmg`):

| Type | Values |
|---|---|
| `dmg.rec_status` | `published`, `draft`, `revision` |
| `dmg.eff_type` | `deaths`, `missing`, `injured`, `indirectaffected`, `directaffected`, `evacuated`, `relocated`, `otherhuman`, `displaced` |

**Sequences**: `etl.transfer_log_log_id_seq`, `rpt.rp_embeddings_emb_id_seq`.

---

## 6. Maintenance

### 6.1 Migrations

`dix-migrate` applies `packages/dix_common/src/dix_common/migrations/NNN_*.sql` in order, each in its
own transaction, and records them in `sys.schema_migrations`. Never edit an applied file; add a new
one, then regenerate `db/dix_schema.sql` (the structure-only snapshot new databases start from) and
update this document.

| # | What it did |
|---|---|
| 001 | Moved the DIX_4 tables from `public` into `geo`, `ref`, `dmg`, `rpt`; roles and grants; report cascades; `sys.unvalidated_constraints` |
| 002 | `sys.api_keys`, `ref.ref_regions`, `rpt.rp_report_regions`, calculators, analysis runs, sources, AI runs |
| 003 | `rpt.rp_embeddings` with pgvector (skipped: not installed) |
| 004 | `dmg.record_impacts` |
| 005 | `rpsections.order`; `rp_embeddings` with `real[]` and full text |
| 006 | Statistics on the event date of `dmg.records` |
| 007 | `dmg.records.comments` |
| 008 | Schema `etl` and role `dix_etl` |
| 009 | `dmg.events`, `dmg.event_records` (moved to `haz` by 026) |
| 010-012 | `record_impacts`: standard effects only, physical assets only (`assets.kind`), no overlaps |
| 013 | `ref.ref_series` |
| 014 | Indexes on `geo.layer_data` |
| 015 | DIX_ETL writes `geo` and `dmg` directly |
| 016 | `dmg.record_dsi` |
| 017-018 | `dmg.translation`, `ref.translation` (sectors, assets, hazards, references) |
| 019 | Schema `dsm` and role `dix_dsm` |
| 020 | `dsm.sources.date_from / date_to` |
| 021 | `etl.geo_aliases` |
| 022 | Housekeeping: duplicate GiST index on `geo.layer_data` and DIX_4's empty `dmg.transfer_log` dropped, schema comments say "dix" again |
| 023-024 | `sys.users`, roles, passwords, `sys.user_tokens` |
| 025 | `rpt.rp_published` |
| 026 | Schemas `haz`, `hfp` and role `dix_haz`; GDACS events and footprints moved from `dmg.events` and the `<REG>_haz` layers (dropped); `ref.ref_items` / `ref_series` get a temporary `geogra_id` index for the delete |
| 027 | `dix_haz` joins `dix_service` |
| 028 | `hfp.footprints` moved to `haz.footprints`; schema `hfp` dropped |
| 029 | `dix_haz` reads `geo.layer_data` (country geometries) |
| 030 | `rpt.reports.owner` |

### 6.2 Materialized views

`dmg.record_impacts` and `dmg.record_dsi` are owned by `dix_dmg` and must be refreshed after every
import (`REFRESH MATERIALIZED VIEW CONCURRENTLY`; Damages `POST /dmg/v1/admin/refresh-views`, or the
ETL, which is a member of `dix_dmg`).

### 6.3 Leftovers

- A schema that is not listed in [1](#1-overview) is not part of dix: no migration creates one. (On
  2026-12-03 a transient `sync_stage` schema - a staging copy of ETL state and records - existed for
  a while and was dropped by whatever created it; no dix code refers to it.)
- Columns kept from DIX_4 but superseded: `geo.region.export_url / export_apikey` (→ `etl.regions`),
  `ref.reference.regions` (→ `ref.ref_regions`), `rpt.reports.regions` (→ `rpt.rp_report_regions`),
  every `extid` (→ `etl.delta_ids`). They are kept because the code still reads `extid` and still writes
  the `regions` text next to the junction tables.
- Empty tables in my-dix: `geo.laydata_edges`, `dmg.layer_group`, `dmg.sectrecord`,
  `haz.event_records`, `rpt.rp_calculators`, `rpt.rpcitations`,
  `rpt.rp_embeddings`, `rpt.rp_sources`, `rpt.rp_source_cache`. (`etl.delta_ids` still holds 617 k
  `sector_record` ids from DIX_4 while `dmg.sectrecord` is empty.)
