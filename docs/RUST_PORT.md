<!-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
     Description: How the dix API moves from Python to Rust, service by service, and where it stands. -->

# dix API in Rust

User decision (2026-11-27): the **services' API** (REST + MCP of Geography, Reference, Damages,
Reports, Dasymetric and the Dashboard host) moves to Rust; Python keeps the ETL (`dix-etl`), the
data loaders (`dix-ref-*`, `dix-dmg-rud/ungrd`, `dix-haz-gdacs`, `dix-dsm-*`), the migrations (`dix-migrate`)
and `dix-token`. One Cargo workspace (root `Cargo.toml`), one binary per service, same ports,
schemas and one-writer rules. REST paths, JSON answers and MCP tool names/schemas stay identical.

## Layout

| Crate | Binary | Port | Status |
|---|---|---|---|
| `api/common` (dix-common) | - | - | done: settings, db, auth, MCP, OGC + CQL2, validation, app |
| `api/geo` | `dix-geo` | 9004 | **done** - 80/80 parity cases, writes and auth checked |
| `api/ref` | `dix-ref` | 9001 | **done** - 86/86 parity cases, writes, CSV import and a real dasymetric estimate checked |
| `api/dmg` | `dix-dmg` | 9002 | **done** - 171/171 parity cases, writes, Excel export (cell by cell) checked |
| `api/rpt` | `dix-rpt` | 9003 | **done** - 199/199 parity cases, authoring writes, exports and import checked |
| `api/dsm` | `dix-dsm` | 9005 | **done** - 36/36 parity cases, layer create/delete checked |
| `api/dash` | `dix-dash` | 9000 | **done** - proxy, static app, gzip, redirects and headers checked |

`cargo build --release` -> `target/release/dix-<svc>.exe`; `dix-<svc> --stdio` serves MCP over stdio.
Settings come from `.env` + environment exactly as in Python (`GEO_PORT`, `DB_*`, `DIX_INSTANCE`...).

## How a service is ported

1. Run the Python service against `my-dix` on a side port: `GEO_PORT=19004 uv run dix-geo`.
2. Record its contract into the crate:
   `uv run python scripts/capture_api_contract.py http://127.0.0.1:19004 api/geo services/geography`
   -> `api/<svc>/mcp.json` (tool catalogue, resource templates, noCache/maxChars) and
   `api/<svc>/openapi.json`. The Rust service serves both as they are.
3. Port `queries.py` to `src/queries.rs` **keeping the SQL text** (`%s` placeholders work: `dix_common::db`
   converts them, and rows come back as JSON built by PostgreSQL `to_json`, columns in SELECT order).
   Parameters are `P` values (`params![...]`) that adapt to the type PostgreSQL infers.
4. Port `api.py` routes (`Q` validates query parameters with FastAPI's 422 answers; `body()` for
   JSON bodies; write routes call `caller.require("<svc>:write")`) and `mcp_server.py` tools
   (`impl Tools`; arguments arrive checked and with defaults from mcp.json).
5. Run the Rust service on another port (`GEO_PORT=29004 target/debug/dix-geo`) and compare:
   `uv run python scripts/parity.py http://127.0.0.1:19004 http://127.0.0.1:29004 tests/parity/geo.json`.
   Writes are compared with throwaway regions (ZZ*) and cleaned up afterwards.

Reference's dasymetric estimate over footprints reads land cover rasters (rasterio/GDAL): the Rust
service runs it in the Python worker `python -m dix_ref.dasymetric_worker` (JSON on stdin/stdout;
command in `REF_DASYMETRIC_CMD`, default `uv run --no-sync python -m dix_ref.dasymetric_worker`, run
from the project folder). The reference browser UI is served from `api/ref/ui` (`REF_UI_DIR`).

Porting traps found so far (dix-common handles the first four):
- psycopg sends Python ints typed (int2 / int4 / int8 by size), floats as float8 and bools as bool,
  strings untyped: `db::typed` adds the same casts (`date - %s` must not become `date - date`).
  Named parameters (`%(name)s`) are expanded occurrence by occurrence (`db::named`), as psycopg does.
- PostgreSQL trims trailing zeros of microseconds in JSON (`.12553`); Python writes six digits
  (`.125530`) - timestamp columns are padded.
- Floats must be parsed exactly (serde_json `float_roundtrip`), or the last bit differs.
- Python 3.12+ `sum()` of floats is compensated (Neumaier): use `jsonx::py_sum` wherever the Python
  code calls `sum()`, plain `+=` where it adds in a loop; `jsonx::py_round` for `round()`.
- pydantic's 422 for a missing body field shows the whole body as `input`. Bodies can be checked
  against the recorded OpenAPI schemas (`schema::Schemas`), which gives FastAPI's 422 list and
  pydantic's defaults.
- The MCP SDK hides the text of an exception raised inside a tool ("Error executing tool X");
  only argument errors are explained. dix-common does the same.
- Enum parameters (`%s::dmg.rec_status`) go as their label; lists holding None go as `P::OptTextArr`.
- psycopg's `Jsonb(...)` makes PostgreSQL normalize a value as jsonb (keys by length, then bytes)
  before a `json` column stores it: `P::Json` writes that same text (`db::jsonb_text`).
- Float columns are returned as floats (`5.0`, as Python writes them), not as PostgreSQL's JSON `5`.
- pydantic runs a model validator only when the model's own fields are valid, and reports it together
  with the other problems (rpt `checked`); its smart unions prefer the member of the input's own type.
- Reports' formula DSL keeps Python's arithmetic (int / float, `//`, `%`, `**`, banker's `round`,
  compensated `sum`) in `formula_eval.rs`; its assistant talks to the DIX MCP servers as a plain
  JSON-RPC client and to Anthropic / OpenAI / Ollama over their HTTP APIs.
- Some Python answers are not stable themselves (parallel sums of `real` columns): such fields are
  left out of the comparison (`"ignore"` in the cases file).

Known, accepted differences: whole numbers from `double precision` columns print as `5` (Python
`5.0`) - same JSON value; an invalid OGC `datetime` is 400 (Python answered 500).

## Still to do (as of 2026-12-08, dix 6)

Done: the six binaries are how dix runs: `scripts/run_all.ps1` / `.sh`, the Dockerfile (Rust build
stage; Python commands such as `dix-migrate` still run with uv in the same image) and
`deploy/systemd` start them. Archived on 2026-12-08 out of the repository (`..\DIX_6_archive`, same
paths): the Python dashboard `dix_dash` (an older copy of the UI), the parity tooling
(`scripts/parity.py`, `scripts/capture_api_contract.py`, `tests/parity`) used by steps 2 and 5 above,
`db/fixes`, `importers/di8_sqlite` and `examples/claude_mcp_demo`. The Docker and systemd changes
are not yet tried on Linux.

- Done 2026-12-08 (archived in `..\DIX_6_archive`, the plan as written below). Still open: the
  ETL pipeline test (it ran the Python services as test clients) needs rewriting against SQL or the
  Rust services, and dix_common's FastAPI/MCP helpers can go once nothing imports them.
- Retire the Python API code the Rust services replace: the dix_geo and dix_rpt packages;
  api / main / mcp_server / ogc (+ dmg analysis, export; dsm spread; ref ui) of the others. Keep what
  the loaders, ETL and migrations import (each package's config, queries; dmg rud; dsm grid, lulc;
  ref csv_import, dasymetric + worker). Prune tests that use removed code (tests/test_services.py
  service tests, test_unit.py analysis / reports / mcp_tools tests, test_dsm.py spread tests); keep
  test_etl_pipeline by checking the ETL's writes through SQL or the Rust services instead.
- Parity can still be run against DIX_5's Python services (pointed at my-dix) after the retirement.
