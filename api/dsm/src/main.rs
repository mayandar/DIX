// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Dasymetric service (dix-dsm, port 9005): REST API /dsm/v1 - land cover classes and
// weight presets, sources, H3 grids and layers; distribution of values known per admin unit over a
// layer's hexagons, or over a preset's layer whose resolution fits the area to cover (POST for the
// body, read scope); a layer's own weights as hexagons and one hexagon's detail. Layer create /
// delete need dsm:write; grids are built with the Python command dix-dsm-build. MCP at /mcp.

mod lulc;
mod queries;
mod spread;

use std::sync::Arc;

use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use dix_common::app::{AppParts, Core, Peers, ServiceInfo, mcp_server, run};
use dix_common::auth::Caller;
use dix_common::mcp::{Args, ToolResult, Tools};
use dix_common::sql::regions_of;
use dix_common::web::{ApiError, ApiResult, Q, body, ok};
use futures::future::BoxFuture;
use serde_json::{Map, Value, json};

use queries as q;
use spread::{DsmError, MODES};

const INFO: ServiceInfo = ServiceInfo {
    key: "dsm",
    title: "Dasymetric",
    prefix: "/dsm/v1",
    version: "0.1.0",
    description: "H3 hexagon layers built from land use / land cover: values known per admin unit (damages, \
population...) spread over hexagons in proportion to built area, crops or other land cover.",
    mcp_service: "dasymetric",
    instructions: "DIX Dasymetric: H3 hexagon layers built from Sentinel-2 land use / land cover. A value known per admin \
unit (geo_id from the Geography service: deaths from the Damages service, population from the Reference \
service...) is spread over the unit's hexagons in proportion to the layer's land cover weights \
(population -> built area, crops -> cropland). Use list_dasymetric_layers to find a layer_id, then \
distribute_values with [{geo_id, value}]. Results are compact JSON without hexagon polygons; a long \
list is cut with a `truncated` note.",
    port_key: "DSM_PORT",
    default_port: 9005,
};

type S = State<Arc<Core>>;

fn max_cells(c: &Core) -> usize {
    c.settings.get_or("DSM_MAX_CELLS", 60_000usize)
}

fn err(e: DsmError) -> ApiError {
    match e {
        DsmError::NotFound(m) => ApiError::not_found(m),
        DsmError::Bad(m) => ApiError::bad_request(m),
        DsmError::Db(e) => e.into(),
    }
}

/// Land cover classes, the class schemes of the rasters and the weight presets.
async fn meta(State(c): S) -> ApiResult<Response> {
    let l = &*lulc::LULC;
    ok(json!({"default_reg_id": c.settings.default_reg_id, "classes": l["classes"], "schemes": l["schemes"],
              "presets": l["presets"], "publications": l["publications"], "modes": MODES, "max_cells": max_cells(&c)}))
}

async fn sources(State(c): S) -> ApiResult<Response> {
    ok(q::list_sources(&c.db).await?)
}

async fn grids(State(c): S, mut qs: Q) -> ApiResult<Response> {
    let reg_id = qs.opt_str("reg_id");
    qs.finish()?;
    ok(q::list_grids(&c.db, reg_id.as_deref()).await?)
}

async fn layers(State(c): S, mut qs: Q) -> ApiResult<Response> {
    let reg_id = qs.opt_str("reg_id");
    qs.finish()?;
    ok(q::list_layers(&c.db, reg_id.as_deref()).await?)
}

async fn layer(State(c): S, Path(layer_id): Path<String>) -> ApiResult<Response> {
    ok(spread::layer_or_raise(&c.db, &layer_id).await.map_err(err)?)
}

/// A required body field left out: pydantic shows the whole body as the input.
fn missing(loc: &[&str], body: &Map<String, Value>) -> ApiError {
    ApiError::unprocessable(vec![json!({"type": "missing", "loc": loc, "msg": "Field required", "input": body})])
}

/// The common fields of the distribute bodies: (values, mode, geometry, zeros).
fn distribute_body(b: &Map<String, Value>) -> ApiResult<(Value, String, bool, bool)> {
    let values = match b.get("values") {
        None => return Err(missing(&["body", "values"], b)),
        Some(v @ Value::Array(items)) if items.iter().all(Value::is_object) => v.clone(),
        Some(v) => {
            return Err(ApiError::unprocessable(vec![json!({
                "type": "list_type", "loc": ["body", "values"], "msg": "Input should be a valid list", "input": v
            })]));
        }
    };
    let mode = b.get("mode").and_then(Value::as_str).unwrap_or("spread").to_string();
    if !MODES.contains(&mode.as_str()) {
        return Err(ApiError::unprocessable(vec![json!({
            "type": "literal_error", "loc": ["body", "mode"], "msg": "Input should be 'spread' or 'assign'",
            "input": b.get("mode"), "ctx": {"expected": "'spread' or 'assign'"}
        })]));
    }
    let flag = |k: &str, d: bool| b.get(k).and_then(Value::as_bool).unwrap_or(d);
    Ok((values, mode, flag("geometry", true), flag("zeros", false)))
}

/// Spreads values known per admin unit over the layer's hexagons, in proportion to each piece's land
/// cover weight (area share when a unit has no weighted land). GeoJSON FeatureCollection plus a summary.
async fn distribute(State(c): S, Path(layer_id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    let b: Map<String, Value> = body(&raw)?;
    let (values, mode, geometry, zeros) = distribute_body(&b)?;
    let vals = spread::clean_values(&values);
    ok(spread::distribute(&c.db, &layer_id, &vals, &mode, geometry, zeros, Some(max_cells(&c))).await.map_err(err)?)
}

fn opt_res(b: &Map<String, Value>, k: &str) -> ApiResult<Option<i64>> {
    match b.get(k) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => match v.as_i64() {
            Some(n) if (0..=15).contains(&n) => Ok(Some(n)),
            Some(n) => Err(ApiError::unprocessable(vec![json!({
                "type": if n < 0 { "greater_than_equal" } else { "less_than_equal" }, "loc": ["body", k],
                "msg": if n < 0 { "Input should be greater than or equal to 0" } else { "Input should be less than or equal to 15" },
                "input": n, "ctx": if n < 0 { json!({"ge": 0}) } else { json!({"le": 15}) }
            })])),
            None => Err(ApiError::unprocessable(vec![json!({
                "type": "int_type", "loc": ["body", k], "msg": "Input should be a valid integer", "input": v
            })])),
        },
    }
}

/// Like /layers/{id}/distribute, with the resolution chosen by the area to cover.
async fn distribute_auto(State(c): S, Path(reg_id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    let b: Map<String, Value> = body(&raw)?;
    let (values, mode, geometry, zeros) = distribute_body(&b)?;
    let Some(preset) = b.get("preset").and_then(Value::as_str).map(str::to_string) else {
        return Err(missing(&["body", "preset"], &b));
    };
    let (max_res, min_res) = (opt_res(&b, "max_res")?, opt_res(&b, "min_res")?);
    let out = spread::distribute_auto(&c.db, &reg_id, &preset, &values, &mode, max_res, min_res, geometry, zeros, Some(max_cells(&c)))
        .await
        .map_err(err)?;
    ok(out)
}

/// The layer's own weights as hexagons (weighted hectares, share, hectares per class).
async fn layer_cells(State(c): S, Path(layer_id): Path<String>, mut qs: Q) -> ApiResult<Response> {
    let geo_id = qs.opt_str("geo_id");
    let geometry = qs.bool("geometry", true);
    qs.finish()?;
    ok(spread::layer_map(&c.db, &layer_id, geo_id.as_deref(), geometry, Some(max_cells(&c))).await.map_err(err)?)
}

/// One hexagon: its pieces per admin unit with hectares per class and weight.
async fn cell(State(c): S, Path((layer_id, h3)): Path<(String, String)>) -> ApiResult<Response> {
    ok(spread::cell_detail(&c.db, &layer_id, &h3).await.map_err(err)?)
}

fn layer_id_ok(id: &str) -> bool {
    let n = id.chars().count();
    (1..=64).contains(&n) && id.chars().all(|ch| ch.is_ascii_alphanumeric() || "_.-".contains(ch))
}

/// A new layer over an existing grid with a preset or custom weights (no raster work).
async fn create_layer(State(c): S, caller: Caller, raw: Bytes) -> ApiResult<Response> {
    caller.require("dsm:write")?;
    let b: Map<String, Value> = body(&raw)?;
    let text = |k: &str| b.get(k).and_then(Value::as_str).map(str::to_string);
    let mut problems = vec![];
    for k in ["layer_id", "grid_id", "name", "weights"] {
        if b.get(k).is_none() {
            problems.push(json!({"type": "missing", "loc": ["body", k], "msg": "Field required", "input": &b}));
        }
    }
    let layer_id = text("layer_id").unwrap_or_default();
    if b.contains_key("layer_id") && !layer_id_ok(&layer_id) {
        problems.push(json!({"type": "string_pattern_mismatch", "loc": ["body", "layer_id"],
            "msg": "String should match pattern '^[A-Za-z0-9_.-]{1,64}$'", "input": layer_id,
            "ctx": {"pattern": "^[A-Za-z0-9_.-]{1,64}$"}}));
    }
    let name = text("name").unwrap_or_default();
    let nlen = name.chars().count();
    if b.contains_key("name") && !(1..=200).contains(&nlen) {
        problems.push(json!({"type": if nlen == 0 { "string_too_short" } else { "string_too_long" }, "loc": ["body", "name"],
            "msg": if nlen == 0 { "String should have at least 1 character" } else { "String should have at most 200 characters" },
            "input": name, "ctx": if nlen == 0 { json!({"min_length": 1}) } else { json!({"max_length": 200}) }}));
    }
    if !problems.is_empty() {
        return Err(ApiError::unprocessable(problems));
    }
    let grid_id = text("grid_id").unwrap_or_default();
    if q::get_grid(&c.db, &grid_id).await?.is_none() {
        return Err(ApiError::not_found(format!("grid {grid_id} not found")));
    }
    let (preset, w) = lulc::resolve_weights(b.get("weights").unwrap_or(&Value::Null)).map_err(ApiError::bad_request)?;
    let row = q::upsert_layer(&c.db, &layer_id, &grid_id, &name, text("description").as_deref(), preset.as_deref(), &w).await?;
    Ok((StatusCode::CREATED, axum::Json(row)).into_response())
}

async fn delete_layer(State(c): S, caller: Caller, Path(layer_id): Path<String>) -> ApiResult<Response> {
    caller.require("dsm:write")?;
    if !q::delete_layer(&c.db, &layer_id).await? {
        return Err(ApiError::not_found(format!("dasymetric layer {layer_id} not found")));
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}

fn api(core: Arc<Core>) -> Router {
    let p = INFO.prefix;
    Router::new()
        .route(&format!("{p}/meta"), get(meta))
        .route(&format!("{p}/sources"), get(sources))
        .route(&format!("{p}/grids"), get(grids))
        .route(&format!("{p}/layers"), get(layers).post(create_layer))
        .route(&format!("{p}/layers/{{layer_id}}"), get(layer).delete(delete_layer))
        .route(&format!("{p}/layers/{{layer_id}}/distribute"), post(distribute))
        .route(&format!("{p}/regions/{{reg_id}}/distribute"), post(distribute_auto))
        .route(&format!("{p}/layers/{{layer_id}}/cells"), get(layer_cells))
        .route(&format!("{p}/layers/{{layer_id}}/cells/{{h3}}"), get(cell))
        .with_state(core)
}

// ----------------------------------------------------------------- MCP

struct DsmTools(Arc<Core>);

/// The distribution answer for a model: no polygons, the `top` hexagons by value.
fn top_cells(mut out: Map<String, Value>, top: i64) -> Value {
    let feats = out.shift_remove("features").and_then(|f| f.as_array().cloned()).unwrap_or_default();
    let keep = top.clamp(1, 500) as usize;
    let cells: Vec<Value> = feats.iter().take(keep).map(|f| f["properties"].clone()).collect();
    let n = cells.len();
    out.insert("top_cells".into(), Value::Array(cells));
    if feats.len() > n {
        out.insert("truncated".into(), json!(format!("{} more hexagons (raise top, max 500)", feats.len() - n)));
    }
    Value::Object(out)
}

/// The values ({geo_id: value} or [{geo_id, value}]) whose geo_id lies under `prefix` (a country guuid).
fn values_within(values: &Value, prefix: &str) -> Value {
    let inside = |g: Option<&str>| g.is_some_and(|g| g.starts_with(prefix));
    match values {
        Value::Object(m) => Value::Object(m.iter().filter(|(k, _)| inside(Some(k.as_str()))).map(|(k, v)| (k.clone(), v.clone())).collect()),
        Value::Array(a) => Value::Array(a.iter().filter(|r| inside(r.get("geo_id").and_then(Value::as_str))).cloned().collect()),
        v => v.clone(),
    }
}

fn tool_err(e: DsmError) -> ToolResult {
    match e {
        DsmError::Db(e) => Err(e.0),
        e => Ok(json!({"error": e.message()})),
    }
}

impl Tools for DsmTools {
    fn call<'a>(&'a self, name: &'a str, a: Args) -> BoxFuture<'a, ToolResult> {
        Box::pin(async move {
            let c = &self.0;
            let db = &c.db;
            match name {
                "list_dasymetric_layers" => {
                    let rows = q::list_layers(db, a.regions("reg_id").as_deref()).await.map_err(|e| e.0)?;
                    let keys = ["layer_id", "name", "reg_id", "h3_res", "preset", "weights", "cells", "source", "lulc_year"];
                    Ok(Value::Array(
                        rows.into_iter()
                            .map(|r| Value::Object(keys.iter().filter_map(|k| r.get(*k).filter(|v| !v.is_null()).map(|v| (k.to_string(), v.clone()))).collect()))
                            .collect(),
                    ))
                }
                "distribute_values" => {
                    let vals = spread::clean_values(&a.value("values"));
                    match spread::distribute(db, &a.str("layer_id"), &vals, &a.str("mode"), false, false, None).await {
                        Ok(out) => Ok(top_cells(out, a.i64("top"))),
                        Err(e) => tool_err(e),
                    }
                }
                "distribute_values_auto" => {
                    let regs = a.regions("reg_id").map(|r| regions_of(&r)).unwrap_or_default();
                    if regs.len() > 1 {
                        // several regions: each spreads its own places' values, results keyed by region
                        let mut out = Map::new();
                        for r in regs {
                            let country = db
                                .one("SELECT guuid FROM geo.layer_data WHERE lay_id = %s LIMIT 1", &dix_common::params![format!("{r}_country")])
                                .await
                                .map_err(|e| e.0)?
                                .and_then(|row| row.get("guuid").and_then(Value::as_str).map(str::to_string))
                                .unwrap_or_else(|| r.clone());
                            let vals = values_within(&a.value("values"), &country);
                            let res = spread::distribute_auto(db, &r, &a.str("preset"), &vals, &a.str("mode"), a.opt_i64("max_res"), None, false, false, Some(max_cells(c))).await;
                            out.insert(r, match res {
                                Ok(o) => top_cells(o, a.i64("top")),
                                Err(e) => tool_err(e)?,
                            });
                        }
                        return Ok(Value::Object(out));
                    }
                    let r = spread::distribute_auto(
                        db,
                        &regs.first().cloned().unwrap_or_default(),
                        &a.str("preset"),
                        &a.value("values"),
                        &a.str("mode"),
                        a.opt_i64("max_res"),
                        None,
                        false,
                        false,
                        Some(max_cells(c)),
                    )
                    .await;
                    match r {
                        Ok(out) => Ok(top_cells(out, a.i64("top"))),
                        Err(e) => tool_err(e),
                    }
                }
                "dasymetric_cell" => match spread::cell_detail(db, &a.str("layer_id"), &a.str("h3")).await {
                    Ok(mut out) => {
                        out.shift_remove("geometry");
                        Ok(Value::Object(out))
                    }
                    Err(e) => tool_err(e),
                },
                "dasymetric_presets" => {
                    let l = &*lulc::LULC;
                    Ok(json!({"classes": l["classes"], "presets": l["presets"]}))
                }
                other => Err(format!("Unknown tool: {other}")),
            }
        })
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    run(INFO, |core| {
        let mcp = mcp_server(&core, include_str!("../mcp.json"), Arc::new(DsmTools(core.clone())));
        Ok(AppParts {
            api: api(core.clone()),
            core,
            openapi: include_str!("../openapi.json"),
            mcp,
            peers: Peers { required: vec![], optional: vec![] },
            ui_dir: None,
        })
    })
    .await
}
