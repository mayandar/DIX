// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Reference service (dix-ref, port 9001; requires Geography): REST API /ref/v1 -
// datasets, values by place and year, best-fit lookup, aggregation by admin level, map GeoJSON, top
// values, period series, and the write endpoints (reference create/edit/delete, bulk values, the CSV
// import wizard) that require the ref:write scope; dasymetric estimates over footprints with
// Sentinel-2 land cover (raster work done by the Python worker dix_ref.dasymetric_worker). MCP at
// /mcp, OGC API Features at /ref/v1/ogc, the reference browser UI at /ref/ui.

mod csvimp;
mod queries;

use std::path::PathBuf;
use std::sync::Arc;

use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use dix_common::app::{AppParts, Core, Peers, ServiceInfo, mcp_server, run};
use dix_common::auth::Caller;
use dix_common::jsonx::{py_dumps, without};
use dix_common::mcp::{Args, ToolResult, Tools, template_var};
use dix_common::sql::regions_of;
use dix_common::ogc::{self, Collection, ListFilter, Ogc};
use dix_common::web::{ApiError, ApiResult, Q, body, ok};
use futures::future::BoxFuture;
use serde_json::{Map, Value, json};
use tokio::io::AsyncWriteExt;

use queries as q;

const INFO: ServiceInfo = ServiceInfo {
    key: "ref",
    title: "Reference",
    prefix: "/ref/v1",
    version: "0.1.0",
    description: "Reference datasets and their values per geography and year; requires Geography.",
    mcp_service: "references",
    instructions: "DIX Reference: datasets such as population, GDP, exchange rates or vulnerability indices, with values \
per admin unit (geo_id from the Geography service) and year. Use list_references to find a ref_id, \
get_reference_value for one place and year (falls back to ancestors and nearest year), and \
aggregate_reference for one value per unit at an admin level. Results are compact JSON; a field with \
no value is left out, and a long list is cut with a `truncated` note (narrow the filters or page \
with limit / offset). dasymetric_estimate spreads a count over footprints (basins, hazard event \
footprints, any polygon) with Sentinel-2 land cover.",
    port_key: "REF_PORT",
    default_port: 9001,
};

type S = State<Arc<Core>>;

fn reg(c: &Core, reg_id: Option<String>) -> String {
    reg_id.filter(|r| !r.is_empty()).unwrap_or_else(|| c.settings.default_reg_id.clone())
}

fn rows_value(rows: Vec<dix_common::Row>) -> Value {
    Value::Array(rows.into_iter().map(Value::Object).collect())
}

/// Vocabularies, default region and the regions with admin levels - for forms and the /ref/ui module.
async fn meta(State(c): S) -> ApiResult<Response> {
    ok(json!({
        "default_reg_id": c.settings.default_reg_id,
        "reftypes": q::REFTYPES, "metrics": q::METRICS,
        "aggre_functions": q::AGGRE_FUNCTIONS, "disagg_functions": q::DISAGG_FUNCTIONS,
        "regions": q::regions(&c.db).await?,
    }))
}

async fn list_references(State(c): S, mut qs: Q) -> ApiResult<Response> {
    let (reg_id, reftype, lang) = (qs.opt_str("reg_id"), qs.opt_str("reftype"), qs.opt_str("lang"));
    qs.finish()?;
    let rows = q::list_references(&c.db, &reg(&c, reg_id), reftype.as_deref()).await?;
    ok(q::translate_refs(&c.db, rows_value(rows), lang.as_deref()).await?)
}

/// References with values in the region (coverage there) and the region's country geo_id.
async fn region_references(State(c): S, Path(reg_id): Path<String>, mut qs: Q) -> ApiResult<Response> {
    let geo_ids = qs.opt_str("geo_ids");
    let (year_from, year_to) = (qs.opt_int("year_from"), qs.opt_int("year_to"));
    let lang = qs.opt_str("lang");
    qs.finish()?;
    if let (Some(a), Some(b)) = (year_from, year_to)
        && a > b
    {
        return Err(ApiError::bad_request("year_from is after year_to"));
    }
    let ids = geo_ids.filter(|g| !g.is_empty()).map(|g| g.split(',').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect());
    let v = q::region_references(&c.db, &reg_id, ids, year_from, year_to).await?;
    ok(q::translate_refs(&c.db, v, lang.as_deref()).await?)
}

async fn get_reference(State(c): S, Path(ref_id): Path<String>, mut qs: Q) -> ApiResult<Response> {
    let (reg_id, lang) = (qs.opt_str("reg_id"), qs.opt_str("lang"));
    qs.finish()?;
    match q::get_reference(&c.db, &ref_id, Some(&reg(&c, reg_id))).await? {
        Some(r) => ok(q::translate_refs(&c.db, Value::Object(r), lang.as_deref()).await?),
        None => Err(ApiError::not_found(format!("Reference '{ref_id}' not found"))),
    }
}

async fn items(State(c): S, Path(ref_id): Path<String>, mut qs: Q) -> ApiResult<Response> {
    let reg_id = qs.opt_str("reg_id");
    let year = qs.opt_int("year");
    let geo_id = qs.opt_str("geo_id");
    let level = qs.opt_int_in("level", Some(0), Some(6));
    let limit = qs.int("limit", 10000, None, Some(200000));
    qs.finish()?;
    ok(q::items(&c.db, &ref_id, &reg(&c, reg_id), year, geo_id.as_deref(), level, limit).await?)
}

/// Highest (or lowest) values across every year and level (DIX_4's top 20 table).
async fn top_values(State(c): S, Path(ref_id): Path<String>, mut qs: Q) -> ApiResult<Response> {
    let reg_id = qs.opt_str("reg_id");
    let limit = qs.int("limit", 20, Some(1), Some(1000));
    let order = qs.choice("order", "desc", &["desc", "asc"]);
    qs.finish()?;
    ok(q::top_values(&c.db, &ref_id, &reg(&c, reg_id), limit, order == "asc").await?)
}

async fn series(State(c): S, Path(ref_id): Path<String>, mut qs: Q) -> ApiResult<Response> {
    let geo_id = qs.str_req("geo_id", 0);
    qs.finish()?;
    ok(q::series(&c.db, &ref_id, &geo_id).await?)
}

/// Why pydantic (speedate) refuses a date, in its words; None for a valid YYYY-MM-DD.
fn date_error(v: &str) -> Option<&'static str> {
    let b = v.as_bytes();
    if b.len() < 10 {
        return Some("input is too short");
    }
    let digits = |r: std::ops::Range<usize>| b[r].iter().all(u8::is_ascii_digit);
    if !digits(0..4) {
        return Some("invalid character in year");
    }
    if b[4] != b'-' {
        return Some("invalid date separator, expected `-`");
    }
    if !digits(5..7) {
        return Some("invalid character in month");
    }
    if b[7] != b'-' {
        return Some("invalid date separator, expected `-`");
    }
    if !digits(8..10) {
        return Some("invalid character in day");
    }
    let month: u32 = v[5..7].parse().unwrap_or(0);
    if !(1..=12).contains(&month) {
        return Some("month value is outside expected range of 1-12");
    }
    if chrono::NaiveDate::parse_from_str(&v[..10], "%Y-%m-%d").is_err() {
        return Some("day value is outside expected range");
    }
    if b.len() > 10 {
        return Some("unexpected extra characters at the end of the input");
    }
    None
}

fn opt_date(qs: &mut Q, key: &str) -> Option<String> {
    let v = qs.opt_str(key)?;
    match date_error(&v) {
        None => Some(v),
        Some(why) => {
            qs.push_error(json!({"type": "date_from_datetime_parsing", "loc": ["query", key],
                "msg": format!("Input should be a valid date or datetime, {why}"), "input": v, "ctx": {"error": why}}));
            None
        }
    }
}

/// One place's values per period (pentads... in ref_series): its own, else its units' combined.
async fn periods(State(c): S, Path(ref_id): Path<String>, mut qs: Q) -> ApiResult<Response> {
    let geo_id = qs.str_req("geo_id", 0);
    let date_from = opt_date(&mut qs, "date_from");
    let date_to = opt_date(&mut qs, "date_to");
    qs.finish()?;
    ok(q::periods(&c.db, &ref_id, &geo_id, date_from.as_deref(), date_to.as_deref()).await?)
}

/// DIX_4 best fit: the geography or its nearest ancestor with data, the covering or nearest year.
async fn best_fit_value(State(c): S, Path(ref_id): Path<String>, mut qs: Q) -> ApiResult<Response> {
    let geo_id = qs.str_req("geo_id", 0);
    let year = qs.int_req("year", None, None);
    qs.finish()?;
    match q::value_best_fit(&c.db, &ref_id, &geo_id, year).await? {
        Some(r) => ok(r),
        None => Err(ApiError::not_found(format!("No data for '{ref_id}' at '{geo_id}' or its ancestors"))),
    }
}

async fn aggregate(State(c): S, Path(ref_id): Path<String>, mut qs: Q) -> ApiResult<Response> {
    let year = qs.int_req("year", None, None);
    let level = qs.int("level", 1, Some(0), Some(6));
    let reg_id = qs.opt_str("reg_id");
    qs.finish()?;
    ok(q::aggregate(&c.db, &ref_id, &reg(&c, reg_id), level, year).await?)
}

/// GeoJSON of aggregated values at one admin level - for the visualization module and MCP clients.
async fn reference_map(State(c): S, Path(ref_id): Path<String>, mut qs: Q) -> ApiResult<Response> {
    let year = qs.int_req("year", None, None);
    let level = qs.int("level", 1, Some(0), Some(6));
    let reg_id = qs.opt_str("reg_id");
    let simplify = qs.float("simplify", 0.005, Some(0.0), Some(1.0));
    qs.finish()?;
    ok(q::map(&c.db, &ref_id, &reg(&c, reg_id), level, year, simplify).await?)
}

// ---------------------------------------------------------------- dasymetric (Python worker)

static DASYMETRIC: std::sync::LazyLock<Value> =
    std::sync::LazyLock::new(|| serde_json::from_str(include_str!("../dasymetric.json")).expect("dasymetric.json"));

/// Land cover classes (Esri Sentinel-2 10 m, io-lulc-annual-v02) and the weight presets.
async fn dasymetric_presets(State(c): S) -> ApiResult<Response> {
    let source = if c.settings.get("REF_LULC_PATH").is_some() { "local" } else { "planetary-computer" };
    ok(json!({"classes": DASYMETRIC["classes"], "presets": DASYMETRIC["presets"], "source": source}))
}

enum Estimate {
    Done(Value),
    Failed(u16, String),
}

/// Runs one estimate in the Python worker (rasterio): JSON request on stdin, answer on stdout.
/// Kills a worker's process tree when dropped (a no-op once the worker has exited).
struct WorkerTree(Option<u32>);

impl Drop for WorkerTree {
    fn drop(&mut self) {
        let Some(pid) = self.0 else { return };
        #[cfg(windows)]
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
        #[cfg(not(windows))]
        let _ = std::process::Command::new("kill").args(["-KILL", "--", &format!("-{pid}")]).status(); // its process group
    }
}

async fn run_worker(c: &Core, request: Value) -> Result<Estimate, String> {
    let cmd = c.settings.get("REF_DASYMETRIC_CMD").unwrap_or_else(|| "uv run --no-sync python -m dix_ref.dasymetric_worker".into());
    let mut parts = cmd.split_whitespace();
    let program = parts.next().ok_or("REF_DASYMETRIC_CMD is empty")?;
    let mut command = tokio::process::Command::new(program);
    #[cfg(unix)]
    command.process_group(0);
    let mut child = command
        .args(parts)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::inherit())
        .spawn()
        .map_err(|e| format!("dasymetric worker could not start ({cmd}): {e}"))?;
    // a worker stopped early (time limit, or the request dropped) is stopped with its whole tree while
    // its launcher still lives: `uv run` and the venv launcher each start a child python
    let mut tree = WorkerTree(child.id());
    let mut stdin = child.stdin.take().ok_or("no worker stdin")?;
    stdin.write_all(request.to_string().as_bytes()).await.map_err(|e| e.to_string())?;
    drop(stdin);
    // under the dashboard's 180 s proxy timeout, so the caller gets this message rather than a 502
    let limit = c.settings.get_or("REF_DASYMETRIC_TIMEOUT", 170u64);
    let out = match tokio::time::timeout(std::time::Duration::from_secs(limit), child.wait_with_output()).await {
        Ok(r) => {
            tree.0 = None; // exited on its own
            r.map_err(|e| e.to_string())?
        }
        Err(_) => {
            let msg = format!("the estimate took over {limit} s and was stopped: ask for fewer or smaller footprints, or a lower max_pixels (REF_DASYMETRIC_TIMEOUT sets the limit)");
            return Ok(Estimate::Failed(504, msg));
        }
    };
    let answer: Value = serde_json::from_slice(&out.stdout).map_err(|_| format!("dasymetric worker failed (exit {:?})", out.status.code()))?;
    if let Some(r) = answer.get("result") {
        return Ok(Estimate::Done(r.clone()));
    }
    let status = answer.get("status").and_then(Value::as_u64).unwrap_or(400) as u16;
    Ok(Estimate::Failed(status, answer.get("error").and_then(Value::as_str).unwrap_or("dasymetric error").to_string()))
}

fn literal_problem(loc: &[&str], input: &Value, allowed: &[&str]) -> Value {
    let expected = match allowed.len() {
        1 => format!("'{}'", allowed[0]),
        n => format!("{} or '{}'", allowed[..n - 1].iter().map(|a| format!("'{a}'")).collect::<Vec<_>>().join(", "), allowed[n - 1]),
    };
    json!({"type": "literal_error", "loc": loc, "msg": format!("Input should be {expected}"), "input": input, "ctx": {"expected": expected}})
}

fn int_field(b: &Map<String, Value>, k: &str, required: bool, ge: Option<i64>, le: Option<i64>, problems: &mut Vec<Value>) -> Option<i64> {
    match b.get(k) {
        None if required => {
            problems.push(json!({"type": "missing", "loc": ["body", k], "msg": "Field required", "input": b}));
            None
        }
        None | Some(Value::Null) => None,
        Some(v) => {
            let n = v.as_i64().or_else(|| v.as_f64().filter(|f| f.fract() == 0.0).map(|f| f as i64)).or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()));
            match n {
                None => {
                    problems.push(json!({"type": "int_parsing", "loc": ["body", k],
                        "msg": "Input should be a valid integer, unable to parse string as an integer", "input": v}));
                    None
                }
                Some(n) => {
                    if let Some(g) = ge.filter(|g| n < *g) {
                        problems.push(json!({"type": "greater_than_equal", "loc": ["body", k],
                            "msg": format!("Input should be greater than or equal to {g}"), "input": v, "ctx": {"ge": g}}));
                    }
                    if let Some(l) = le.filter(|l| n > *l) {
                        problems.push(json!({"type": "less_than_equal", "loc": ["body", k],
                            "msg": format!("Input should be less than or equal to {l}"), "input": v, "ctx": {"le": l}}));
                    }
                    Some(n)
                }
            }
        }
    }
}

/// Dasymetric estimate of a count (aggre_function sum) over footprints; the areal-weighting estimate
/// comes along for comparison. Read-only.
async fn dasymetric(State(c): S, Path(ref_id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    let b: Map<String, Value> = body(&raw)?;
    let mut problems = vec![];
    let year = int_field(&b, "year", true, None, None, &mut problems);
    let level = int_field(&b, "level", false, Some(0), Some(6), &mut problems);
    let lulc_year = int_field(&b, "lulc_year", false, None, None, &mut problems);
    let max_pixels = int_field(&b, "max_pixels", false, Some(10_000), Some(100_000_000), &mut problems);
    if !problems.is_empty() {
        return Err(ApiError::unprocessable(problems));
    }
    let req = json!({
        "ref_id": ref_id, "year": year, "reg_id": reg(&c, b.get("reg_id").and_then(Value::as_str).map(str::to_string)),
        "lay_id": b.get("lay_id"), "geo_ids": b.get("geo_ids"), "geojson": b.get("geojson"),
        "weights": b.get("weights").cloned().unwrap_or(json!("population")), "level": level, "lulc_year": lulc_year,
        "max_pixels": max_pixels, "max_targets": 200,
    });
    match run_worker(&c, req).await.map_err(ApiError::unavailable)? {
        Estimate::Done(v) => ok(v),
        Estimate::Failed(404, m) => Err(ApiError::not_found(m)),
        Estimate::Failed(504, m) => Err(ApiError::new(axum::http::StatusCode::GATEWAY_TIMEOUT, m)),
        Estimate::Failed(_, m) => Err(ApiError::bad_request(m)),
    }
}

// ---------------------------------------------------------------- writes

/// The fields of ReferenceIn given in the body (pydantic's exclude_unset), checked; Err = 422.
fn reference_body(b: &Map<String, Value>, new: bool) -> ApiResult<Map<String, Value>> {
    let mut problems = vec![];
    let mut out = Map::new();
    match b.get("name") {
        Some(Value::String(s)) if !s.is_empty() => {
            out.insert("name".into(), json!(s));
        }
        Some(Value::String(s)) => problems.push(json!({"type": "string_too_short", "loc": ["body", "name"],
            "msg": "String should have at least 1 character", "input": s, "ctx": {"min_length": 1}})),
        Some(v) => problems.push(json!({"type": "string_type", "loc": ["body", "name"], "msg": "Input should be a valid string", "input": v})),
        None => problems.push(json!({"type": "missing", "loc": ["body", "name"], "msg": "Field required", "input": b})),
    }
    let literals: [(&str, &[&str]); 4] = [
        ("reftype", q::REFTYPES),
        ("metric", q::METRICS),
        ("aggre_function", q::AGGRE_FUNCTIONS),
        ("disagg_function", q::DISAGG_FUNCTIONS),
    ];
    for (k, allowed) in literals {
        match b.get(k) {
            None => {}
            Some(Value::Null) => {
                out.insert(k.into(), Value::Null);
            }
            Some(v) if v.as_str().is_some_and(|s| allowed.contains(&s)) => {
                out.insert(k.into(), v.clone());
            }
            Some(v) => problems.push(literal_problem(&["body", k], v, allowed)),
        }
    }
    for k in ["description", "citation", "status", "update_frequency", "parent_id"] {
        match b.get(k) {
            None => {}
            Some(v @ (Value::Null | Value::String(_))) => {
                out.insert(k.into(), v.clone());
            }
            Some(v) => problems.push(json!({"type": "string_type", "loc": ["body", k], "msg": "Input should be a valid string", "input": v})),
        }
    }
    match b.get("regions") {
        None => {}
        Some(Value::Null) => {
            out.insert("regions".into(), Value::Null);
        }
        Some(Value::Array(a)) if a.iter().all(Value::is_string) => {
            out.insert("regions".into(), Value::Array(a.clone()));
        }
        Some(v) => problems.push(json!({"type": "list_type", "loc": ["body", "regions"], "msg": "Input should be a valid list", "input": v})),
    }
    if new && let Some(id) = b.get("ref_id").filter(|v| !v.is_null()) {
        let ok = id.as_str().is_some_and(|s| {
            let n = s.chars().count();
            (1..=60).contains(&n) && s.chars().all(|ch| ch.is_ascii_alphanumeric() || "_.-".contains(ch))
        });
        if !ok {
            problems.push(json!({"type": "string_pattern_mismatch", "loc": ["body", "ref_id"],
                "msg": "String should match pattern '^[A-Za-z0-9_.-]{1,60}$'", "input": id, "ctx": {"pattern": "^[A-Za-z0-9_.-]{1,60}$"}}));
        }
    }
    if problems.is_empty() { Ok(out) } else { Err(ApiError::unprocessable(problems)) }
}

async fn create_reference(State(c): S, caller: Caller, raw: Bytes) -> ApiResult<Response> {
    caller.require("ref:write")?;
    let b: Map<String, Value> = body(&raw)?;
    let fields = reference_body(&b, true)?;
    let ref_id = match b.get("ref_id").and_then(Value::as_str) {
        Some(id) => id.to_string(),
        None => q::new_ref_id(&c.db, fields.get("name").and_then(Value::as_str).unwrap_or("")).await?,
    };
    if q::get_reference(&c.db, &ref_id, None).await?.is_some() {
        return Err(ApiError::conflict(format!("Reference '{ref_id}' already exists")));
    }
    let row = q::upsert_reference(&c.db, &ref_id, &fields).await?;
    Ok((StatusCode::CREATED, axum::Json(row)).into_response())
}

async fn put_reference(State(c): S, caller: Caller, Path(ref_id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    caller.require("ref:write")?;
    let b: Map<String, Value> = body(&raw)?;
    let fields = reference_body(&b, false)?;
    ok(q::upsert_reference(&c.db, &ref_id, &fields).await?)
}

/// Deletes a reference and all its values; 409 while a child reference or a Reports scenario uses it.
async fn delete_reference(State(c): S, caller: Caller, Path(ref_id): Path<String>) -> ApiResult<Response> {
    caller.require("ref:write")?;
    if q::get_reference(&c.db, &ref_id, None).await?.is_none() {
        return Err(ApiError::not_found(format!("Reference '{ref_id}' not found")));
    }
    match q::delete_reference(&c.db, &ref_id).await {
        Ok(n) => ok(json!({"deleted": ref_id, "items_deleted": n})),
        Err(e) if e.is_foreign_key_violation() => {
            Err(ApiError::conflict(format!("Reference '{ref_id}' is still used by {}", e.table().unwrap_or("None"))))
        }
        Err(e) => Err(e.into()),
    }
}

fn item_rows(v: &Value) -> ApiResult<Vec<q::ItemRow>> {
    let Some(list) = v.as_array() else {
        return Err(ApiError::unprocessable(vec![json!({"type": "list_type", "loc": ["body"], "msg": "Input should be a valid list", "input": v})]));
    };
    let mut out = vec![];
    let mut problems = vec![];
    for (i, it) in list.iter().enumerate() {
        let get = |k: &str| it.get(k);
        let geo_id = get("geo_id").and_then(Value::as_str);
        let year_ini = get("year_ini").and_then(|y| y.as_i64().or_else(|| y.as_str().and_then(|s| s.trim().parse().ok())));
        if geo_id.is_none() {
            problems.push(json!({"type": "missing", "loc": ["body", i, "geo_id"], "msg": "Field required", "input": it}));
        }
        if year_ini.is_none() {
            problems.push(json!({"type": "missing", "loc": ["body", i, "year_ini"], "msg": "Field required", "input": it}));
        }
        if get("value").is_none() {
            problems.push(json!({"type": "missing", "loc": ["body", i, "value"], "msg": "Field required", "input": it}));
        }
        if let (Some(g), Some(y)) = (geo_id, year_ini) {
            out.push(q::ItemRow {
                geo_id: g.to_string(),
                year_ini: y,
                year_end: get("year_end").and_then(Value::as_i64),
                months: get("months").and_then(Value::as_str).map(str::to_string),
                value: get("value").and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))),
            });
        }
    }
    if problems.is_empty() { Ok(out) } else { Err(ApiError::unprocessable(problems)) }
}

async fn put_items(State(c): S, caller: Caller, Path(ref_id): Path<String>, mut qs: Q, raw: Bytes) -> ApiResult<Response> {
    caller.require("ref:write")?;
    let years = qs.opt_str("years");
    qs.finish()?;
    let rows = item_rows(&body::<Value>(&raw)?)?;
    if q::get_reference(&c.db, &ref_id, None).await?.is_none() {
        return Err(ApiError::not_found(format!("Reference '{ref_id}' not found")));
    }
    let ids: Vec<String> = rows.iter().map(|r| r.geo_id.clone()).collect();
    let unknown = q::unknown_geo_ids(&c.db, &ids).await?;
    if !unknown.is_empty() {
        return Err(ApiError::with(
            StatusCode::BAD_REQUEST,
            json!({"error": "unknown geo_id values (not in Geography)", "geo_ids": unknown.iter().take(50).collect::<Vec<_>>()}),
        ));
    }
    let year_list = match years.filter(|y| !y.is_empty()) {
        Some(y) => Some(
            y.split(',').map(|v| v.trim().parse::<i64>()).collect::<Result<Vec<_>, _>>().map_err(|_| ApiError::bad_request("years must be comma-separated integers"))?,
        ),
        None => None,
    };
    ok(json!({"ref_id": ref_id, "written": q::replace_items(&c.db, &ref_id, &rows, year_list).await?}))
}

// ------------------------------------------------------- CSV import wizard

struct MappingIn {
    csv_text: String,
    reg_id: Option<String>,
    level: Option<i64>,
    parent_level: Option<i64>,
    mapping: csvimp::Mapping,
}

fn opt_text(b: &Map<String, Value>, k: &str) -> Option<String> {
    b.get(k).and_then(Value::as_str).map(str::to_string)
}

fn csv_text(b: &Map<String, Value>, problems: &mut Vec<Value>) -> String {
    match b.get("csv_text") {
        Some(Value::String(s)) if !s.is_empty() => s.clone(),
        Some(Value::String(s)) => {
            problems.push(json!({"type": "string_too_short", "loc": ["body", "csv_text"], "msg": "String should have at least 1 character",
                "input": s, "ctx": {"min_length": 1}}));
            String::new()
        }
        _ => {
            problems.push(json!({"type": "missing", "loc": ["body", "csv_text"], "msg": "Field required", "input": b}));
            String::new()
        }
    }
}

fn mapping_in(b: &Map<String, Value>) -> ApiResult<MappingIn> {
    let mut problems = vec![];
    let text = csv_text(b, &mut problems);
    let geo_column = opt_text(b, "geo_column");
    if geo_column.is_none() {
        problems.push(json!({"type": "missing", "loc": ["body", "geo_column"], "msg": "Field required", "input": b}));
    }
    let level = int_field(b, "level", false, Some(0), Some(6), &mut problems);
    let parent_level = int_field(b, "parent_level", false, Some(0), Some(6), &mut problems);
    let decimal = b.get("decimal").cloned().unwrap_or(json!("auto"));
    if !decimal.as_str().is_some_and(|d| ["auto", ".", ","].contains(&d)) {
        problems.push(literal_problem(&["body", "decimal"], &decimal, &["auto", ".", ","]));
    }
    if !problems.is_empty() {
        return Err(ApiError::unprocessable(problems));
    }
    Ok(MappingIn {
        csv_text: text,
        reg_id: opt_text(b, "reg_id"),
        level,
        parent_level,
        mapping: csvimp::Mapping {
            geo_column: geo_column.unwrap_or_default(),
            year_column: opt_text(b, "year_column"),
            value_column: opt_text(b, "value_column"),
            year_end_column: opt_text(b, "year_end_column"),
            months_column: opt_text(b, "months_column"),
            year_columns: b.get("year_columns").and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()),
            parent_column: opt_text(b, "parent_column"),
            decimal: decimal.as_str().unwrap_or("auto").to_string(),
        },
    })
}

/// Columns, row count, the first rows and a suggested mapping (long or wide layout).
async fn import_preview(caller: Caller, raw: Bytes) -> ApiResult<Response> {
    caller.require("ref:write")?;
    let b: Map<String, Value> = body(&raw)?;
    let mut problems = vec![];
    let text = csv_text(&b, &mut problems);
    if !problems.is_empty() {
        return Err(ApiError::unprocessable(problems));
    }
    let (columns, rows) = csvimp::parse_csv_text(&text);
    if columns.is_empty() {
        return Err(ApiError::bad_request("Could not find a header row in this CSV"));
    }
    ok(json!({"columns": columns, "row_count": rows.len(), "sample_rows": rows.iter().take(10).map(csvimp::CsvRow::to_json).collect::<Vec<_>>(),
              "suggested": csvimp::suggest_mapping(&columns)}))
}

/// Candidate admin units for each distinct place value (or parent + place pair), with a status.
async fn import_resolve_geography(State(c): S, caller: Caller, raw: Bytes) -> ApiResult<Response> {
    caller.require("ref:write")?;
    let m = mapping_in(&body(&raw)?)?;
    let (columns, rows) = csvimp::parse_csv_text(&m.csv_text);
    for col in [Some(m.mapping.geo_column.clone()), m.mapping.parent_column.clone()].into_iter().flatten() {
        if !col.is_empty() && !columns.contains(&col) {
            return Err(ApiError::bad_request(format!("Column '{col}' not found in CSV")));
        }
    }
    let reg_id = reg(&c, m.reg_id.clone());
    let matcher = csvimp::GeoMatcher::new(q::region_units(&c.db, &reg_id).await?);
    let parent = m.mapping.parent_column.as_deref().filter(|p| !p.is_empty());
    let resolved = csvimp::resolve(&rows, &m.mapping.geo_column, &matcher, m.level, parent, m.parent_level);
    let count = |s: &str| resolved.iter().filter(|r| r["status"] == s).count();
    ok(json!({"reg_id": reg_id, "counts": {"matched": count("matched"), "ambiguous": count("ambiguous"), "unmatched": count("unmatched")},
              "resolved": resolved}))
}

/// Manual search for the wizard's review step: geo_id, code, ISO code or name (accents ignored).
async fn import_geography_search(State(c): S, mut qs: Q) -> ApiResult<Response> {
    let text = qs.str_req("q", 1);
    let reg_id = qs.opt_str("reg_id");
    let level = qs.opt_int_in("level", Some(0), Some(6));
    let limit = qs.int("limit", 20, Some(1), Some(100));
    qs.finish()?;
    let matcher = csvimp::GeoMatcher::new(q::region_units(&c.db, &reg(&c, reg_id)).await?);
    ok(matcher.matches(&text, level, None, limit as usize))
}

/// Writes the CSV's values: rows whose place is not in geo_map, or whose year or value cannot be
/// read, are skipped and reported (not fatal).
async fn import_reference_csv(State(c): S, caller: Caller, Path(ref_id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    caller.require("ref:write")?;
    let b: Map<String, Value> = body(&raw)?;
    let m = mapping_in(&b)?;
    let Some(geo_map) = b.get("geo_map").and_then(Value::as_object).cloned() else {
        return Err(ApiError::unprocessable(vec![json!({"type": "missing", "loc": ["body", "geo_map"], "msg": "Field required", "input": b})]));
    };
    let mode = b.get("mode").cloned().unwrap_or(json!("merge"));
    if !mode.as_str().is_some_and(|x| x == "merge" || x == "replace_all") {
        return Err(ApiError::unprocessable(vec![literal_problem(&["body", "mode"], &mode, &["merge", "replace_all"])]));
    }
    let mode = mode.as_str().unwrap_or("merge").to_string();
    let dry_run = b.get("dry_run").and_then(Value::as_bool).unwrap_or(false);
    if q::get_reference(&c.db, &ref_id, None).await?.is_none() {
        return Err(ApiError::not_found(format!("Reference '{ref_id}' not found")));
    }
    let (columns, rows) = csvimp::parse_csv_text(&m.csv_text);
    csvimp::check_mapping(&columns, &m.mapping).map_err(ApiError::bad_request)?;
    let reg_id = reg(&c, m.reg_id.clone());
    let region_ids: std::collections::HashSet<String> =
        q::region_units(&c.db, &reg_id).await?.iter().filter_map(|u| u.get("geo_id").and_then(Value::as_str).map(str::to_string)).collect();
    let foreign: std::collections::BTreeSet<String> =
        geo_map.values().filter_map(Value::as_str).filter(|g| !region_ids.contains(*g)).map(str::to_string).collect();
    if !foreign.is_empty() {
        return Err(ApiError::with(
            StatusCode::BAD_REQUEST,
            json!({"error": format!("geo_map has geo_ids outside the {reg_id} admin units"), "geo_ids": foreign.iter().take(50).collect::<Vec<_>>()}),
        ));
    }
    let (items, issues, skipped) = csvimp::build_items(&rows, &m.mapping, &geo_map);
    let mut result = if items.is_empty() {
        json!({"imported": 0, "replaced": 0, "dry_run": dry_run})
    } else {
        q::merge_items(&c.db, &ref_id, &items, &mode, dry_run).await?
    };
    let years: std::collections::BTreeSet<i64> = items.iter().map(|i| i.year_ini).collect();
    let places: std::collections::HashSet<&str> = items.iter().map(|i| i.geo_id.as_str()).collect();
    let extra = json!({"ref_id": ref_id, "rows": rows.len(), "skipped": skipped, "issues": issues, "places": places.len(),
        "years": if years.is_empty() { Value::Null } else { json!([years.first(), years.last()]) }});
    if let (Some(r), Some(e)) = (result.as_object_mut(), extra.as_object()) {
        r.extend(e.clone());
    }
    ok(result)
}

fn api(core: Arc<Core>) -> Router {
    let p = INFO.prefix;
    Router::new()
        .route(&format!("{p}/meta"), get(meta))
        .route(&format!("{p}/references"), get(list_references).post(create_reference))
        .route(&format!("{p}/regions/{{reg_id}}/references"), get(region_references))
        .route(&format!("{p}/references/{{ref_id}}"), get(get_reference).put(put_reference).delete(delete_reference))
        .route(&format!("{p}/references/{{ref_id}}/items"), get(items).put(put_items))
        .route(&format!("{p}/references/{{ref_id}}/top"), get(top_values))
        .route(&format!("{p}/references/{{ref_id}}/series"), get(series))
        .route(&format!("{p}/references/{{ref_id}}/periods"), get(periods))
        .route(&format!("{p}/references/{{ref_id}}/value"), get(best_fit_value))
        .route(&format!("{p}/references/{{ref_id}}/aggregate"), get(aggregate))
        .route(&format!("{p}/references/{{ref_id}}/map"), get(reference_map))
        .route(&format!("{p}/dasymetric/presets"), get(dasymetric_presets))
        .route(&format!("{p}/references/{{ref_id}}/dasymetric"), post(dasymetric))
        .route(&format!("{p}/import/preview"), post(import_preview))
        .route(&format!("{p}/import/resolve-geography"), post(import_resolve_geography))
        .route(&format!("{p}/import/geography-search"), get(import_geography_search))
        .route(&format!("{p}/references/{{ref_id}}/import"), post(import_reference_csv))
        .with_state(core)
}

/// The DIX_4 `reference` collection: each reference dataset's values per admin unit and year range.
fn ogc_api(core: &Core) -> Router {
    let fields = [
        ("ref_id", "i.ref_id"),
        ("ref_name", "rf.name"),
        ("reftype", "rf.reftype"),
        ("metric", "rf.metric"),
        ("geo_id", "i.geogra_id"),
        ("geo_name", "COALESCE(gg.label, gg.fullname)"),
        ("year_ini", "i.year_ini"),
        ("year_end", "i.year_end"),
        ("value", "i.value"),
        ("reg_id", "l.reg_id"),
    ];
    let lf = |column: &str, description: &str, prefix: bool| ListFilter { column: column.into(), description: description.into(), prefix, expand: None };
    let reference = Collection {
        id: "reference".into(),
        title: "Reference Data".into(),
        description: "External reference datasets (population, GDP, vulnerability indices, ...) by administrative unit and year".into(),
        from_sql: "FROM ref.ref_items i JOIN ref.reference rf ON rf.ref_id = i.ref_id
                    JOIN geo.layer_data gg ON gg.guuid = i.geogra_id
                    JOIN geo.layers l ON l.lay_id = gg.lay_id"
            .into(),
        where_sql: "i.value IS NOT NULL".into(),
        select_sql: "i.refit_id, i.ref_id, rf.name AS ref_name, rf.reftype, rf.metric,
                      i.geogra_id AS geo_id, COALESCE(gg.label, gg.fullname) AS geo_name, gg.lay_id AS geo_lay_id,
                      i.year_ini, i.year_end, i.value"
            .into(),
        id_columns: vec!["i.ref_id".into(), "i.refit_id".into()],
        region_sql: "l.reg_id = %s".into(),
        fields: fields.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect(),
        order_by: "i.year_ini, feature_id".into(),
        filters: vec![
            ("ref_ids".into(), lf("i.ref_id", "reference dataset ids", false)),
            ("geo_ids".into(), lf("i.geogra_id", "geo_ids, descendants included", true)),
        ],
        date_expr: None,
        year_range: Some(("i.year_ini".into(), "i.year_end".into())),
        rows: None,
        time_sql: Some("json_build_object('interval', json_build_array(i.year_ini || '-01-01', COALESCE(i.year_end, i.year_ini) || '-12-31'))".into()),
    };
    ogc::router(
        INFO.prefix,
        Arc::new(Ogc {
            collections: vec![reference, map_reference(core)],
            title: "dix Reference - OGC API Features".into(),
            description: "Reference dataset values by administrative unit and year range.".into(),
            default_reg_id: core.settings.default_reg_id.clone(),
            db: core.db.clone(),
        }),
    )
}

/// The reference drawn on the dashboard map as OGC features: one value per admin unit at a level and year,
/// totalled with the dataset's own rule (sum, average...) as /references/{ref_id}/aggregate does.
fn map_reference(core: &Core) -> Collection {
    let default_reg = core.settings.default_reg_id.clone();
    let rows: ogc::RowsFn = Arc::new(move |db, query| {
        let default_reg = default_reg.clone();
        Box::pin(async move {
            let mut qs = Q::parse(&query);
            let ref_id = qs.str_req("ref_id", 1);
            let level = qs.int("geo_level", 1, Some(0), Some(6));
            let year = qs.opt_int("year");
            let datetime = qs.opt_str("datetime");
            let reg_id = qs.opt_str("reg_id").filter(|r| !r.is_empty()).unwrap_or(default_reg);
            qs.finish()?;
            // datetime=YYYY[/YYYY]: its years bound the series; `value` is `year`, else the interval's last year
            let yr = |s: &str| s.get(..4).and_then(|y| y.parse::<i64>().ok());
            let (from, to) = match datetime.as_deref().filter(|d| !d.is_empty()) {
                Some(d) => {
                    let (a, b) = d.split_once('/').unwrap_or((d, d));
                    (yr(a), yr(b))
                }
                None => (None, None),
            };
            let Some(name) = db.scalar("SELECT name FROM ref.reference WHERE ref_id = %s", &[dix_common::P::from(ref_id.as_str())]).await?.as_str().map(str::to_string)
            else {
                return Err(ApiError::not_found(format!("Reference '{ref_id}': not found")));
            };
            let years: Vec<i64> = db
                .all(
                    "SELECT DISTINCT i.year_ini AS y FROM ref.ref_items i JOIN geo.layer_data gg ON gg.guuid = i.geogra_id
                     JOIN geo.layers l ON l.lay_id = gg.lay_id
                     WHERE i.ref_id = %s AND l.reg_id = %s AND i.value IS NOT NULL ORDER BY 1",
                    &[dix_common::P::from(ref_id.as_str()), dix_common::P::from(reg_id.as_str())],
                )
                .await?
                .iter()
                .filter_map(|r| r.get("y").and_then(Value::as_i64))
                .filter(|y| from.is_none_or(|f| *y >= f) && to.is_none_or(|t| *y <= t))
                .collect();
            // `year` keeps one year; else every year it has in the region (within datetime)
            let wanted: Vec<i64> = match year {
                Some(y) => vec![y],
                None => years,
            };
            if wanted.is_empty() {
                return Err(ApiError::not_found(format!("Reference '{ref_id}' has no values for {reg_id} in that period")));
            }
            // one feature per unit and year (the time dimension: `time`, time_start, time_end), each year
            // totalled as the map's value is (one aggregate per year, run together)
            let aggs = futures::future::join_all(wanted.iter().map(|y| q::aggregate(&db, &ref_id, &reg_id, level, *y))).await;
            let mut out = Vec::new();
            for (y, a) in wanted.iter().zip(aggs) {
                let a = a?;
                let rule = a.get("aggre_function").cloned().unwrap_or(Value::Null);
                for u in a.get("units").and_then(Value::as_array).into_iter().flatten() {
                    let Some(mut r) = u.as_object().cloned() else { continue };
                    if r.get("value").is_none_or(Value::is_null) {
                        continue;
                    }
                    let (t0, t1) = (format!("{y}-01-01"), format!("{y}-12-31"));
                    r.insert("ref_id".into(), json!(ref_id));
                    r.insert("variable".into(), json!(name));
                    r.insert("year".into(), json!(y));
                    r.insert("time_start".into(), json!(t0));
                    r.insert("time_end".into(), json!(t1));
                    r.insert("time".into(), json!({"interval": [t0, t1]}));
                    r.insert("geo_level".into(), json!(level));
                    r.insert("aggre_function".into(), rule.clone());
                    out.push(r.into_iter().collect());
                }
            }
            Ok(out)
        })
    });
    let doc = |k: &str, d: &str| (k.to_string(), ListFilter { column: String::new(), description: d.into(), prefix: false, expand: None });
    Collection {
        id: "map-reference".into(),
        title: "Map: reference by admin unit".into(),
        description: "A reference dataset as the dashboard map draws it, through time: one feature per admin unit and year \
                      (`time`, time_start, time_end) totalled with the dataset's own rule (aggre_function), as \
                      /references/{ref_id}/aggregate"
            .into(),
        from_sql: String::new(),
        where_sql: String::new(),
        select_sql: String::new(),
        id_columns: vec!["ref_id".into(), "geo_id".into(), "year".into()],
        region_sql: String::new(),
        fields: ["ref_id", "variable", "geo_id", "geo_name", "year", "time_start", "time_end", "value", "source", "n_items", "geo_level", "aggre_function"]
            .iter()
            .map(|f| (f.to_string(), String::new()))
            .collect(),
        order_by: String::new(),
        filters: vec![
            doc("ref_id", "reference dataset id (required)"),
            doc("reg_id", "region"),
            doc("geo_level", "admin level (default 1)"),
            doc("year", "one year only (default: every year with values)"),
            doc("datetime", "YYYY[/YYYY]: the years wanted"),
        ],
        date_expr: None,
        year_range: None,
        rows: Some(rows),
        time_sql: None,
    }
}

// ----------------------------------------------------------------- MCP

struct RefTools(Arc<Core>);

/// A reference without a bulky source record (some ext_reference hold whole API answers).
fn light(mut r: Value) -> Value {
    if let Some(m) = r.as_object_mut()
        && py_dumps(m.get("ext_reference").unwrap_or(&Value::Null)).chars().count() > 2000
    {
        m.insert("ext_reference".into(), json!("(left out: too long; the REST API /ref/v1/references/{id} has it)"));
    }
    r
}

impl Tools for RefTools {
    fn call<'a>(&'a self, name: &'a str, a: Args) -> BoxFuture<'a, ToolResult> {
        Box::pin(async move {
            let c = &self.0;
            let db = &c.db;
            let e = |e: dix_common::db::DbError| e.0;
            let reg_id = reg(c, a.regions("reg_id"));
            let regs = regions_of(&reg_id);
            let lang = a.opt_str("lang");
            Ok(match name {
                "list_references" => {
                    let rows = q::list_references(db, &reg_id, a.opt_str("reftype").as_deref()).await.map_err(e)?;
                    let v = without(rows, &["ext_reference", "options", "citation", "status", "regions"]);
                    q::translate_refs(db, v, lang.as_deref()).await.map_err(e)?
                }
                "references_with_data" => {
                    let ids = a.str_list("geo_ids").filter(|g| !g.is_empty());
                    let mut by_reg = Map::new();
                    for r in &regs {
                        // coverage is per region: several regions give one list each, keyed by region
                        let v = q::region_references(db, r, ids.clone(), a.opt_i64("year_from"), a.opt_i64("year_to")).await.map_err(e)?;
                        by_reg.insert(r.clone(), q::translate_refs(db, v, lang.as_deref()).await.map_err(e)?);
                    }
                    if regs.len() == 1 { by_reg.into_iter().next().map(|(_, v)| v).unwrap_or(Value::Null) } else { Value::Object(by_reg) }
                }
                "describe_reference" => {
                    let r = q::get_reference(db, &a.str("ref_id"), Some(&reg_id)).await.map_err(e)?;
                    let v = light(r.map(Value::Object).unwrap_or(Value::Null));
                    q::translate_refs(db, v, lang.as_deref()).await.map_err(e)?
                }
                "get_reference_value" => json!(q::value_best_fit(db, &a.str("ref_id"), &a.str("geo_id"), a.i64("year")).await.map_err(e)?),
                "get_reference_values" => json!(
                    q::items(db, &a.str("ref_id"), &reg_id, a.opt_i64("year"), a.opt_str("geo_id").as_deref(), a.opt_i64("level"), a.i64("limit").min(5000))
                        .await
                        .map_err(e)?
                ),
                "aggregate_reference" => {
                    // several regions: their units together, each region aggregated with its own levels
                    let mut out = Map::new();
                    let mut all_units: Vec<Value> = vec![];
                    for r in &regs {
                        let mut one = q::aggregate(db, &a.str("ref_id"), r, a.i64("level"), a.i64("year")).await.map_err(e)?;
                        if let Some(Value::Array(u)) = one.remove("units") {
                            all_units.extend(u);
                        }
                        if out.is_empty() {
                            out = one;
                        }
                    }
                    out.insert("reg_id".into(), json!(reg_id));
                    out.insert("units".into(), Value::Array(all_units));
                    let within = a.opt_str("within_geo_id").filter(|w| !w.is_empty());
                    let units: Vec<Value> = out
                        .get("units")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default()
                        .into_iter()
                        .filter(|u| within.as_ref().is_none_or(|w| u["geo_id"].as_str().is_some_and(|g| g.starts_with(w.as_str()))))
                        .collect();
                    let offset = a.i64("offset").max(0) as usize;
                    let take = a.i64("limit").min(5000).max(0) as usize;
                    out.insert("total_units".into(), json!(units.len()));
                    out.insert("units".into(), Value::Array(units.into_iter().skip(offset).take(take).collect()));
                    Value::Object(out)
                }
                "get_reference_periods" => q::periods(db, &a.str("ref_id"), &a.str("geo_id"), a.opt_str("date_from").as_deref(), a.opt_str("date_to").as_deref())
                    .await
                    .map_err(e)?,
                "top_reference_values" => {
                    json!(q::top_values(db, &a.str("ref_id"), &reg_id, a.i64("limit").min(500), a.bool("lowest")).await.map_err(e)?)
                }
                "dasymetric_estimate" => {
                    let mut by_reg = Map::new();
                    for r in &regs {
                        let req = json!({
                            "ref_id": a.str("ref_id"), "year": a.i64("year"), "reg_id": r, "lay_id": a.value("lay_id"),
                            "geo_ids": a.value("geo_ids"), "geojson": a.value("geojson"), "weights": a.value("weights"),
                            "level": a.value("level"), "lulc_year": a.value("lulc_year"), "max_pixels": null, "max_targets": 50,
                        });
                        let v = match run_worker(c, req).await? {
                            Estimate::Done(v) => v,
                            Estimate::Failed(_, m) => json!({"error": m}),
                        };
                        by_reg.insert(r.clone(), v);
                    }
                    if regs.len() == 1 { by_reg.into_iter().next().map(|(_, v)| v).unwrap_or(Value::Null) } else { Value::Object(by_reg) }
                }
                other => return Err(format!("Unknown tool: {other}")),
            })
        })
    }

    /// reference://{ref_id}: a reference dataset's metadata and coverage.
    fn read_resource<'a>(&'a self, uri: &'a str) -> BoxFuture<'a, Result<Option<Value>, String>> {
        Box::pin(async move {
            let Some(ref_id) = template_var("reference://{ref_id}", uri) else { return Ok(None) };
            let c = &self.0;
            let r = q::get_reference(&c.db, &ref_id, Some(&c.settings.default_reg_id)).await.map_err(|e| e.0)?;
            Ok(Some(r.map(Value::Object).unwrap_or(Value::Null)))
        })
    }
}

fn ui_dir(c: &Core) -> Option<PathBuf> {
    let dir = PathBuf::from(c.settings.get("REF_UI_DIR").unwrap_or_else(|| "api/ref/ui".into()));
    dir.join("index.html").exists().then_some(dir)
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    run(INFO, |core| {
        let mcp = mcp_server(&core, include_str!("../mcp.json"), Arc::new(RefTools(core.clone())));
        let geo = core.settings.get("REF_GEO_URL").unwrap_or_else(|| "http://127.0.0.1:9004".into());
        Ok(AppParts {
            api: api(core.clone()).merge(ogc_api(&core)),
            ui_dir: ui_dir(&core),
            core,
            openapi: include_str!("../openapi.json"),
            mcp,
            peers: Peers { required: vec![("geography", Some(geo))], optional: vec![] },
        })
    })
    .await
}
