// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Geography service (dix-geo, port 9004): REST API /geo/v1 - regions, admin levels,
// layers, geography units (children, ancestors, search, point lookup), GeoJSON features, units
// meeting a shape and the admin tree; writes (geo:write) for regions, admin units by level, their
// geometries and hazard footprints - and its MCP server at /mcp (`dix-geo --stdio` for stdio).
// OGC API Features at /geo/v1/ogc (hazard event footprints).

mod queries;

use std::sync::Arc;

use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::response::Response;
use axum::routing::{get, post, put};
use dix_common::app::{AppParts, Core, Peers, ServiceInfo, mcp_server, run};
use dix_common::auth::Caller;
use dix_common::jsonx::without;
use dix_common::mcp::{Args, ToolResult, Tools, template_var};
use dix_common::ogc::{self, Collection, Ogc};
use dix_common::web::{ApiError, ApiResult, Q, body, invalid_input, ok, path_int};
use futures::future::BoxFuture;
use serde::Deserialize;
use serde_json::{Map, Value, json};

use queries as q;

const INFO: ServiceInfo = ServiceInfo {
    key: "geo",
    title: "Geography",
    prefix: "/geo/v1",
    version: "0.1.0",
    description: "Regions, layers and the admin hierarchy (guuid prefix tree) for every dix service.",
    mcp_service: "geography",
    instructions: "DIX Geography: regions (reg_id, e.g. COL), admin levels (0 = country, 1 = first level, ...) and \
admin units identified by geo_id (guuid). A geo_id is its parent's geo_id plus 5 characters. \
Use search_geography to turn a place name or code into a geo_id. Results are compact JSON; a field \
with no value is left out, and a long list is cut with a `truncated` note.",
    port_key: "GEO_PORT",
    default_port: 9004,
};

type S = State<Arc<Core>>;

fn rows(v: Vec<dix_common::Row>) -> ApiResult<Response> {
    ok(v)
}

async fn list_regions(State(c): S, mut qs: Q) -> ApiResult<Response> {
    let all = qs.bool("all", false);
    qs.finish()?;
    rows(q::list_regions(&c.db, !all).await?)
}

async fn get_region(State(c): S, Path(reg_id): Path<String>) -> ApiResult<Response> {
    match q::get_region(&c.db, &reg_id).await? {
        Some(r) => ok(r),
        None => Err(ApiError::not_found(format!("Region '{reg_id}' not found"))),
    }
}

async fn region_levels(State(c): S, Path(reg_id): Path<String>) -> ApiResult<Response> {
    rows(q::region_levels(&c.db, &reg_id).await?)
}

async fn region_layers(State(c): S, Path(reg_id): Path<String>, mut qs: Q) -> ApiResult<Response> {
    let laytype = qs.opt_str("laytype");
    qs.finish()?;
    rows(q::list_layers(&c.db, &reg_id, laytype.as_deref()).await?)
}

async fn level_units(State(c): S, Path((reg_id, level)): Path<(String, String)>) -> ApiResult<Response> {
    let level = path_int("level", &level)?;
    rows(q::units_at_level(&c.db, &reg_id, level).await?)
}

async fn region_tree(State(c): S, Path(reg_id): Path<String>, mut qs: Q) -> ApiResult<Response> {
    let max_level = qs.int("max_level", 2, Some(0), Some(6));
    qs.finish()?;
    ok(q::tree(&c.db, &reg_id, max_level).await?)
}

async fn search(State(c): S, mut qs: Q) -> ApiResult<Response> {
    let text = qs.str_req("q", 1);
    let reg_id = qs.opt_str("reg_id").unwrap_or_else(|| c.settings.default_reg_id.clone());
    let level = qs.opt_int("level");
    let limit = qs.int("limit", 20, None, Some(200));
    qs.finish()?;
    let reg = if reg_id.is_empty() { c.settings.default_reg_id.clone() } else { reg_id };
    rows(q::search(&c.db, &text, Some(&reg), level, limit).await?)
}

async fn locate(State(c): S, mut qs: Q) -> ApiResult<Response> {
    let lon = qs.float_req("lon");
    let lat = qs.float_req("lat");
    let reg_id = qs.opt_str("reg_id");
    qs.finish()?;
    rows(q::locate_point(&c.db, lon, lat, reg_id.as_deref()).await?)
}

async fn features(State(c): S, mut qs: Q) -> ApiResult<Response> {
    let geo_ids = qs.opt_str("geo_ids");
    let lay_id = qs.opt_str("lay_id");
    let simplify = qs.float("simplify", 0.0, Some(0.0), Some(1.0));
    let limit = qs.int("limit", 5000, None, Some(20000));
    qs.finish()?;
    let ids: Option<Vec<String>> = geo_ids
        .map(|g| g.split(',').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect::<Vec<_>>())
        .filter(|v| !v.is_empty());
    if ids.is_none() && lay_id.as_deref().unwrap_or("").is_empty() {
        return Err(ApiError::bad_request("Pass geo_ids or lay_id"));
    }
    ok(q::features(&c.db, ids, lay_id.as_deref(), simplify, limit).await?)
}

#[derive(Deserialize)]
struct ShapeIn {
    geometry: Map<String, Value>,
    lay_id: String,
}

fn too_short(loc: Value, value: &str) -> ApiError {
    ApiError::unprocessable(vec![json!({
        "type": "string_too_short", "loc": loc, "msg": "String should have at least 1 character",
        "input": value, "ctx": {"min_length": 1}
    })])
}

/// Units of a layer that a shape covers even partly (a shared border alone does not count). A read.
async fn intersecting(State(c): S, mut qs: Q, raw: Bytes) -> ApiResult<Response> {
    let limit = qs.int("limit", 5000, None, Some(20000));
    qs.finish()?;
    let b: ShapeIn = body(&raw)?;
    if b.lay_id.is_empty() {
        return Err(too_short(json!(["body", "lay_id"]), &b.lay_id));
    }
    match q::intersecting(&c.db, &Value::Object(b.geometry), &b.lay_id, limit).await {
        Ok(r) => rows(r),
        Err(e) => Err(invalid_input("invalid geometry", e)),
    }
}

async fn get_geography(State(c): S, Path(geo_id): Path<String>) -> ApiResult<Response> {
    match q::get_geography(&c.db, &geo_id).await? {
        Some(r) => ok(r),
        None => Err(ApiError::not_found(format!("Geography '{geo_id}' not found"))),
    }
}

async fn children(State(c): S, Path(geo_id): Path<String>) -> ApiResult<Response> {
    rows(q::children(&c.db, &geo_id).await?)
}

async fn ancestors(State(c): S, Path(geo_id): Path<String>) -> ApiResult<Response> {
    rows(q::ancestors(&c.db, &geo_id).await?)
}

// ----------------------------------------------------------------- writes

/// Creates or updates a region (fields left out keep their value).
async fn put_region(State(c): S, caller: Caller, Path(reg_id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    caller.require("geo:write")?;
    let b: Map<String, Value> = body(&raw)?;
    if let Some(l) = b.get("lang").and_then(Value::as_str)
        && l.chars().count() > 8
    {
        return Err(ApiError::unprocessable(vec![json!({
            "type": "string_too_long", "loc": ["body", "lang"], "msg": "String should have at most 8 characters",
            "input": l, "ctx": {"max_length": 8}
        })]));
    }
    ok(q::upsert_region(&c.db, &reg_id, &b).await?)
}

#[derive(Deserialize)]
struct UnitIn {
    code: String,
    name: String,
    #[serde(default)]
    label: Option<String>,
    #[serde(default)]
    parent_code: Option<String>,
    #[serde(default)]
    iso_code: Option<String>,
    #[serde(default)]
    gid: Option<String>,
}

#[derive(Deserialize)]
struct LevelUnitsIn {
    #[serde(default)]
    label: Option<String>,
    units: Vec<UnitIn>,
}

/// Adds or updates admin units of one level; Geography assigns the guuid (parent + 5 digits).
async fn put_level_units(State(c): S, caller: Caller, Path((reg_id, level)): Path<(String, String)>, raw: Bytes) -> ApiResult<Response> {
    caller.require("geo:write")?;
    let level = path_int("level", &level)?;
    let b: LevelUnitsIn = body(&raw)?;
    for (i, u) in b.units.iter().enumerate() {
        if u.code.is_empty() {
            return Err(too_short(json!(["body", "units", i, "code"]), &u.code));
        }
        if u.name.is_empty() {
            return Err(too_short(json!(["body", "units", i, "name"]), &u.name));
        }
    }
    if !(0..=6).contains(&level) {
        return Err(ApiError::bad_request("level must be 0..6"));
    }
    if q::get_region(&c.db, &reg_id).await?.is_none() {
        return Err(ApiError::not_found(format!("Region '{reg_id}' not found - PUT /regions/{reg_id} first")));
    }
    if level == 0 && b.units.len() != 1 {
        return Err(ApiError::bad_request("level 0 takes exactly one unit (the country)"));
    }
    let units: Vec<Value> = b
        .units
        .iter()
        .map(|u| json!({"code": u.code, "name": u.name, "label": u.label, "parent_code": u.parent_code, "iso_code": u.iso_code, "gid": u.gid}))
        .collect();
    match q::put_level_units(&c.db, &reg_id, level, &units, b.label.as_deref()).await {
        Ok(v) => ok(v),
        Err(q::WriteError::Invalid(m)) => Err(ApiError::bad_request(m)),
        Err(q::WriteError::Db(e)) => Err(e.into()),
    }
}

#[derive(Deserialize)]
struct HazEventsIn {
    #[serde(default = "gdacs")]
    source: String,
    features: Vec<Map<String, Value>>,
}

fn gdacs() -> String {
    "GDACS".into()
}

/// Hazard event footprints of a region (its <REG>_haz layer), upserted by event.
async fn put_hazevents(State(c): S, caller: Caller, Path(reg_id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    caller.require("geo:write")?;
    let b: HazEventsIn = body(&raw)?;
    for (i, f) in b.features.iter().enumerate() {
        for field in ["event_id", "geometry"] {
            if f.get(field).is_none() {
                return Err(ApiError::unprocessable(vec![json!({
                    "type": "missing", "loc": ["body", "features", i, field], "msg": "Field required", "input": f
                })]));
            }
        }
    }
    if q::get_region(&c.db, &reg_id).await?.is_none() {
        return Err(ApiError::not_found(format!("Region '{reg_id}' not found")));
    }
    let features: Vec<Value> = b.features.into_iter().map(Value::Object).collect();
    q::put_hazevents(&c.db, &reg_id, &b.source, &features).await.map_err(|e| invalid_input("invalid geometry", e)).and_then(ok)
}

#[derive(Deserialize)]
struct GeometriesIn {
    geometries: Map<String, Value>,
}

/// Sets geometries of admin units by code (GeoJSON in EPSG:4326, stored as 2D multi-geometries).
async fn put_level_geometries(State(c): S, caller: Caller, Path((reg_id, level)): Path<(String, String)>, raw: Bytes) -> ApiResult<Response> {
    caller.require("geo:write")?;
    let level = path_int("level", &level)?;
    let b: GeometriesIn = body(&raw)?;
    q::put_level_geometries(&c.db, &reg_id, level, &b.geometries).await.map_err(|e| invalid_input("invalid geometry", e)).and_then(ok)
}

fn api(core: Arc<Core>) -> Router {
    let p = INFO.prefix;
    Router::new()
        .route(&format!("{p}/regions"), get(list_regions))
        .route(&format!("{p}/regions/{{reg_id}}"), get(get_region).put(put_region))
        .route(&format!("{p}/regions/{{reg_id}}/levels"), get(region_levels))
        .route(&format!("{p}/regions/{{reg_id}}/layers"), get(region_layers))
        .route(&format!("{p}/regions/{{reg_id}}/levels/{{level}}/units"), get(level_units).put(put_level_units))
        .route(&format!("{p}/regions/{{reg_id}}/levels/{{level}}/geometries"), put(put_level_geometries))
        .route(&format!("{p}/regions/{{reg_id}}/hazevents"), put(put_hazevents))
        .route(&format!("{p}/regions/{{reg_id}}/tree"), get(region_tree))
        .route(&format!("{p}/geography/search"), get(search))
        .route(&format!("{p}/geography/locate"), get(locate))
        .route(&format!("{p}/geography/features"), get(features))
        .route(&format!("{p}/geography/intersecting"), post(intersecting))
        .route(&format!("{p}/geography/{{geo_id}}"), get(get_geography))
        .route(&format!("{p}/geography/{{geo_id}}/children"), get(children))
        .route(&format!("{p}/geography/{{geo_id}}/ancestors"), get(ancestors))
        .with_state(core)
}

/// The DIX_4 `hazevents` collection: hazard event footprints (Copernicus/GDACS earthquake,
/// cyclone and flood polygons) of the region's hazevents layers.
fn ogc_api(core: &Core) -> Router {
    let fields = [
        ("guuid", "gg.guuid"),
        ("code", "gg.code"),
        ("name", "gg.name"),
        ("label", "gg.label"),
        ("fullname", "gg.fullname"),
        ("extid", "gg.extid"),
        ("iso_code", "gg.iso_code"),
    ];
    let hazevents = Collection {
        id: "hazevents".into(),
        title: "Hazardous Events".into(),
        description: "Hazard event footprints (earthquakes, cyclones, floods, ...) sourced from Copernicus/GDACS".into(),
        from_sql: "FROM geo.layer_data gg JOIN geo.layers l ON l.lay_id = gg.lay_id".into(),
        where_sql: "l.laytype_id = 'hazevents'".into(),
        select_sql: "gg.guuid, gg.lay_id, gg.code, gg.name, gg.label AS alert_level, gg.fullname,
                      gg.extid, gg.iso_code"
            .into(),
        id_columns: vec!["gg.guuid".into()],
        region_sql: "l.reg_id = %s".into(),
        fields: fields.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect(),
        order_by: "gg.guuid".into(),
        filters: vec![],
        date_expr: None,
        year_range: None,
    };
    ogc::router(
        INFO.prefix,
        Arc::new(Ogc {
            collections: vec![hazevents],
            title: "dix Geography - OGC API Features".into(),
            description: "Hazard event footprints by region. Disaster impacts are in Damages (/dmg/v1/ogc).".into(),
            default_reg_id: core.settings.default_reg_id.clone(),
            db: core.db.clone(),
        }),
    )
}

// ----------------------------------------------------------------- MCP

struct GeoTools(Arc<Core>);

/// In lists of units the id, level, code and names are enough; get_geography gives the rest.
const LIST_EXTRA: &[&str] = &["lay_id", "laytype_id", "label", "display_name", "iso_code"];

fn extra(more: &[&'static str]) -> Vec<&'static str> {
    LIST_EXTRA.iter().copied().chain(more.iter().copied()).collect()
}

impl Tools for GeoTools {
    fn call<'a>(&'a self, name: &'a str, a: Args) -> BoxFuture<'a, ToolResult> {
        Box::pin(async move {
            let c = &self.0;
            let db = &c.db;
            let e = |e: dix_common::db::DbError| e.0;
            Ok(match name {
                "list_regions" => json!(q::list_regions(db, true).await.map_err(e)?),
                "get_region_levels" => json!(q::region_levels(db, &a.str("reg_id")).await.map_err(e)?),
                "search_geography" => {
                    let reg = a.opt_str("reg_id").filter(|r| !r.is_empty()).unwrap_or_else(|| c.settings.default_reg_id.clone());
                    let rows = q::search(db, &a.str("query"), Some(&reg), a.opt_i64("level"), a.i64("limit").min(100)).await.map_err(e)?;
                    without(rows, &extra(&["match_rank"]))
                }
                "get_geography" => json!(q::get_geography(db, &a.str("geo_id")).await.map_err(e)?),
                "get_children" => without(q::children(db, &a.str("geo_id")).await.map_err(e)?, &extra(&["reg_id", "parent_id", "fullname"])),
                "get_ancestors" => without(q::ancestors(db, &a.str("geo_id")).await.map_err(e)?, LIST_EXTRA),
                "locate_point" => {
                    without(q::locate_point(db, a.f64("lon"), a.f64("lat"), a.opt_str("reg_id").as_deref()).await.map_err(e)?, LIST_EXTRA)
                }
                "units_intersecting" => {
                    without(q::intersecting(db, &a.value("geometry"), &a.str("lay_id"), 5000).await.map_err(e)?, LIST_EXTRA)
                }
                other => return Err(format!("Unknown tool: {other}")),
            })
        })
    }

    /// geo://{geo_id}: an admin unit with its ancestors.
    fn read_resource<'a>(&'a self, uri: &'a str) -> BoxFuture<'a, Result<Option<Value>, String>> {
        Box::pin(async move {
            let Some(geo_id) = template_var("geo://{geo_id}", uri) else { return Ok(None) };
            let db = &self.0.db;
            let unit = q::get_geography(db, &geo_id).await.map_err(|e| e.0)?;
            let anc = q::ancestors(db, &geo_id).await.map_err(|e| e.0)?;
            Ok(Some(json!({"unit": unit, "ancestors": anc})))
        })
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    run(INFO, |core| {
        let mcp = mcp_server(&core, include_str!("../mcp.json"), Arc::new(GeoTools(core.clone())));
        Ok(AppParts {
            api: api(core.clone()).merge(ogc_api(&core)),
            core,
            openapi: include_str!("../openapi.json"),
            mcp,
            peers: Peers { required: vec![], optional: vec![] },
            ui_dir: None,
        })
    })
    .await
}
