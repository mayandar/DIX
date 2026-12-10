<!-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
     Description: Quick orientation for AI coding assistants working on dix. -->

# CLAUDE.md

dix (version 6, the consolidated DIX) = six services (Geography 9004, Reference 9001, Damages 9002,
Reports 9003, Dasymetric 9005, Hazards 9006) over one PostgreSQL/PostGIS database, plus the dashboard (`dix-dash`,
9000: UI in `api/dash/ui`, proxying the six) and DIX_ETL (`dix-etl` CLI, schema `etl`; Copyright UNDRR,
version 5.0.0). The services' API runs in Rust (Cargo workspace, `api/<svc>`); the uv workspace (Python
3.12+) keeps the ETL, loaders, migrations and `dix-token` (the services' former Python versions were
retired 2026-12-08, archived). Unused files are archived outside the repo in `..\DIX_6_archive`. All GPL-3.0-or-later, designed by Mario Yandar. See README.md.

**Continuing work? Read `docs/HANDOFF.md` first** (database diagrams and data dictionary: `docs/DATABASE.md`) - decisions, current state, local
environment (my-dix database, my-dix-verify test copy) and the ordered next steps.
DIX_4 source for porting: `C:\Users\mayan\DEVEL\DIX_4\analytics` (backend/app/routers/*.py,
frontend/, docs/data-model.md). Do not modify the `DIX` database or DIX_4 code unless the
user asks; dix works on its own `my-dix` database.

**Naming**: the project is `dix`; every installation is `<DIX_INSTANCE>-dix` (default `my-dix`): database
`my-dix`, MCP servers `my-dix-<service>`, JWT issuer and skill `skills/my-dix`. Copied from DIX_5
(`C:\Users\mayan\DEVEL\DIX_5`, never modified) on 2026-11-27.

**Rust API**: the services' REST + MCP run in Rust (root `Cargo.toml`, `api/<svc>`, binaries in
`target/release`); Python keeps the ETL, loaders, migrations and `dix-token`. An API change goes in the
crate (`queries.rs`, routes, MCP tools, `mcp.json` / `openapi.json`) and its tests (`cargo test`).
A running binary must be stopped before `cargo build` (Windows locks the .exe).
Status and method: `docs/RUST_PORT.md`.

## Rules of the codebase

- **One writer per schema.** geo -> Geography, ref -> Reference, dmg -> Damages,
  rpt -> Reports, dsm -> Dasymetric, haz -> Hazards, etl -> DIX_ETL, sys -> dix-dash (users, API keys; with the
  `dix-token` / `dix-migrate` commands). Other services read through grants (Reference, Damages
  and Dasymetric read `geo`;
  Reports reads `geo`, `ref`, `dmg` as `rpt_reader`). Never write another service's schema.
  **One exception, DIX_ETL**: it runs independently of the services (user decision 2026-11-12) and
  writes `geo` and `dmg` directly, only from `services/etl/src/dix_etl/dix.py`, which mirrors the
  SQL and checks of the Geography / Damages write queries (`put_level_units`, `upsert_record`,
  `set_region_links`, ...): change both sides together.
- **Schema-qualify every table** (`geo.layer_data`, never `layer_data`). `public` only holds
  DIX_4 compatibility views, to be dropped when DIX_4 is retired.
- **Services never import each other's code.** A service that needs another's logic calls its
  REST API (Reports replays queries through Damages `/dmg/v1/analysis/...` via `api/rpt/src/peers.rs`);
  read grants are for plain lookups only. DIX_ETL calls no DIX service and imports none (only `dix_common`).
- **No ORM.** Hand-written SQL: in Rust each crate's `src/queries.rs` (through `dix-common` `db`, rows
  as JSON from PostgreSQL); in Python `queries.py` through `dix_common.db` (psycopg 3 pool, dict rows).
  REST routes and MCP tools both call those queries, so the two interfaces cannot drift.
- **MCP tools are async** (Python: blocking queries through `await run_sync(fn, ...)`).
- **guuid is the admin hierarchy**: a child's guuid = parent's guuid + 5 characters.
  Ancestors are prefixes (`dix_common.sql.ancestor_ids`), descendants are `LIKE 'prefix%'`.
- **Dirty dates**: never read `records.year/month/day` directly; use `EVENT_DATE_EXPR`.
- **Impacts**: use `dmg.record_impacts` (headline indicators only); summing `dmg.human`
  directly double counts Sendai disaggregations. Headline totals use standard human effects only
  (no `<REG>=var`, migration 010) and assets with `kind = 'asset'` only (migration 011); deaths/missing/
  injured are at least their breakdowns and b3/b4/b5 do not overlap victims/indirect (migration 012,
  same SQL as the human headline in `api/dmg/src/analysis.rs`).
- **Only the latest HIPs catalogue** (`HIPS_CATALOGUE`, default `hips2.1.0`).
- **Schema changes** = a new numbered file in `packages/dix_common/src/dix_common/migrations/`;
  never edit an applied one (`dix-migrate` warns on checksum changes).
- **Auth**: `AuthMiddleware` checks `<service>:read` on every request when `AUTH_MODE=on`;
  write routes add `dependencies=[Depends(require_scope("<service>:write"))]`.
- Licence and credits: everything is GNU GPL-3.0-or-later (`LICENSE`), designed by Mario Yandar;
  credits to OSSO Foundation, except DIX_ETL (`services/etl`), credited to UNDRR.
  File header convention: `# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed
  GPL-3.0-or-later` then `# Description: ...`. DIX_ETL files use `# Copyright UNDRR 2026. Delta
  importation middleware. Designed by Mario Yandar. Licensed GPL-3.0-or-later`. Applied migrations
  keep their old header (`dix-migrate` checksums the file).

## Commands

README.md and each package's `[project.scripts]`. `uv run pytest` runs the unit tests;
`DIX_TEST_DATABASE_URL` enables the integration tests.
