// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Damages service (dix-dmg, port 9002; requires Geography): REST API /dmg/v1 - HIPs
// catalogue, impact dimensions, records (read, list, upsert with validation against
// Geography and HIPs), impact summaries and the DIX_4 analysis targets
// (/analysis/{assets|human|sectors|records|economic|dsi}/...) with the Excel export of their records;
// writes for the ETL (effect dimensions, region links, HIPs join rules, reclassification). MCP at /mcp,
// OGC API Features at /dmg/v1/ogc. The RUD / UNGRD importers stay Python commands; hazardous
// events moved to the Hazards service (migration 026).

mod analysis;
mod export;
mod queries;

use std::sync::Arc;

use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use dix_common::app::{AppParts, Core, Peers, ServiceInfo, mcp_server, run};
use dix_common::auth::Caller;
use dix_common::mcp::{Args, ToolResult, Tools, template_var};
use dix_common::ogc::{self, Collection, Expander, ListFilter, Ogc};
use dix_common::params;
use dix_common::schema::Schemas;
use dix_common::sql::{GUUID_SEGMENT, event_date_expr};
use dix_common::web::{ApiError, ApiResult, Q, ok};
use futures::future::BoxFuture;
use serde_json::{Map, Value, json};

use analysis::{An, AnError, Filters};
use queries as q;

const INFO: ServiceInfo = ServiceInfo {
    key: "dmg",
    title: "Damages",
    prefix: "/dmg/v1",
    version: "0.1.0",
    description: "Disaster records, damages, human effects, disruptions and the HIPs catalogue; requires Geography.",
    mcp_service: "damages",
    instructions: "DIX Damages: disaster records with human effects (deaths, missing, injured, affected, displaced...), \
damaged assets and economic loss, classified by UNDRR-ISC Hazard Information Profiles (HIPs) and located \
by geo_id from the Geography service. Use search_hips to find a hip_id, summarize_impacts for quick \
totals and analyze for totals by hazard level, admin level and time bucket (see analysis_options). \
Results are compact JSON; a field with no value is left out, and a long list is cut with a \
`truncated` note (narrow the filters or page with limit / offset).",
    port_key: "DMG_PORT",
    default_port: 9002,
};

const OPENAPI: &str = include_str!("../openapi.json");
static SCHEMAS: std::sync::LazyLock<Schemas> = std::sync::LazyLock::new(|| Schemas::new(OPENAPI));

type S = State<Arc<Core>>;

fn cat(c: &Core) -> String {
    c.settings.get("HIPS_CATALOGUE").unwrap_or_else(|| "hips2.1.0".into())
}

fn reg(c: &Core, r: Option<String>) -> String {
    r.filter(|x| !x.is_empty()).unwrap_or_else(|| c.settings.default_reg_id.clone())
}

async fn tr(c: &Core, v: Value, lang: Option<&str>) -> ApiResult<Value> {
    Ok(q::translate_rows(&c.db, &cat(c), v, lang).await?)
}

fn an_err(e: AnError) -> ApiError {
    match e {
        AnError::Bad(m) => ApiError::bad_request(m),
        AnError::Db(e) => e.into(),
    }
}

// ------------------------------------------------------------------ HIPs

async fn list_hips(State(c): S, mut qs: Q) -> ApiResult<Response> {
    let lang = qs.opt_str("lang");
    qs.finish()?;
    let idx = q::hips_index(&c.db, &cat(&c)).await?;
    let v = Value::Array(idx.rows.values().cloned().map(Value::Object).collect());
    ok(tr(&c, v, lang.as_deref()).await?)
}

async fn hips_tree(State(c): S, mut qs: Q) -> ApiResult<Response> {
    let (reg_id, lang) = (qs.opt_str("reg_id"), qs.opt_str("lang"));
    qs.finish()?;
    let v = q::hips_tree(&c.db, &cat(&c), reg_id.as_deref()).await?;
    ok(tr(&c, v, lang.as_deref()).await?)
}

async fn hips_network(State(c): S, mut qs: Q) -> ApiResult<Response> {
    let lang = qs.opt_str("lang");
    qs.finish()?;
    let v = q::hips_network(&c.db, &cat(&c)).await?;
    ok(tr(&c, v, lang.as_deref()).await?)
}

async fn search_hips(State(c): S, mut qs: Q) -> ApiResult<Response> {
    let text = qs.str_req("q", 1);
    let limit = qs.int("limit", 20, None, Some(200));
    let lang = qs.opt_str("lang");
    qs.finish()?;
    let v = json!(q::search_hips(&c.db, &cat(&c), &text, limit).await?);
    ok(tr(&c, v, lang.as_deref()).await?)
}

async fn hips_rules(State(c): S) -> ApiResult<Response> {
    ok(q::hips_rules(&c.db, &cat(&c)).await?)
}

async fn get_hip(State(c): S, Path(id): Path<String>, mut qs: Q) -> ApiResult<Response> {
    let lang = qs.opt_str("lang");
    qs.finish()?;
    match q::get_hip(&c.db, &cat(&c), &id).await? {
        Some(h) => ok(tr(&c, h, lang.as_deref()).await?),
        None => Err(ApiError::not_found(format!("HIP '{id}' not found in {}", cat(&c)))),
    }
}

// ------------------------------------------------------------ dimensions

async fn regions(State(c): S, caller: Caller) -> ApiResult<Response> {
    ok(q::regions_with_records(&c.db, caller.allows("sys:admin")).await?)
}

async fn sectors(State(c): S, mut qs: Q) -> ApiResult<Response> {
    let (reg_id, lang) = (qs.opt_str("reg_id"), qs.opt_str("lang"));
    qs.finish()?;
    let v = json!(q::sectors(&c.db, reg_id.as_deref()).await?);
    ok(tr(&c, v, lang.as_deref()).await?)
}

fn csv(v: Option<String>) -> Option<Vec<String>> {
    let items: Vec<String> = v.unwrap_or_default().split(',').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect();
    (!items.is_empty()).then_some(items)
}

async fn assets(State(c): S, mut qs: Q) -> ApiResult<Response> {
    let (sector_id, reg_id, lang) = (qs.opt_str("sector_id"), qs.opt_str("reg_id"), qs.opt_str("lang"));
    qs.finish()?;
    let rows = q::assets(&c.db, csv(sector_id), reg_id.as_deref()).await?;
    if dix_common::i18n::normalize_lang(lang.as_deref()).is_none() {
        return ok(rows);
    }
    let v = tr(&c, json!(rows), lang.as_deref()).await?;
    let mut rows: Vec<Value> = v.as_array().cloned().unwrap_or_default();
    // sorted in that language
    let key = |r: &Value| {
        (r["sector_name"].is_null(), r["sector_name"].as_str().unwrap_or("").to_string(), r["name"].as_str().unwrap_or("").to_string())
    };
    rows.sort_by_key(key);
    ok(rows)
}

async fn human_effects(State(c): S, mut qs: Q) -> ApiResult<Response> {
    let reg_id = qs.opt_str("reg_id");
    qs.finish()?;
    ok(q::human_effects(&c.db, &reg(&c, reg_id)).await?)
}

// --------------------------------------------------------------- records

fn record_filters(qs: &mut Q) -> q::RecordFilters {
    q::RecordFilters { year_from: qs.opt_int("year_from"), year_to: qs.opt_int("year_to"), hip_id: qs.opt_str("hip_id"), geo_id: qs.opt_str("geo_id") }
}

async fn list_records(State(c): S, mut qs: Q) -> ApiResult<Response> {
    let reg_id = qs.opt_str("reg_id");
    let f = record_filters(&mut qs);
    let status = qs.choice("status", "published", &["published", "draft", "revision"]);
    let limit = qs.int("limit", 100, None, Some(1000));
    let offset = qs.int("offset", 0, None, None);
    let lang = qs.opt_str("lang");
    qs.finish()?;
    let v = q::list_records(&c.db, &cat(&c), &reg(&c, reg_id), &f, Some(&status), limit, offset).await?;
    ok(tr(&c, v, lang.as_deref()).await?)
}

async fn get_record(State(c): S, Path(id): Path<String>, mut qs: Q) -> ApiResult<Response> {
    let lang = qs.opt_str("lang");
    qs.finish()?;
    match q::get_record(&c.db, &id).await? {
        Some(r) => ok(tr(&c, Value::Object(r), lang.as_deref()).await?),
        None => Err(ApiError::not_found(format!("Record '{id}' not found"))),
    }
}

/// Idempotent upsert; a child list present in the body (even []) replaces that table's rows.
async fn put_record(State(c): S, caller: Caller, Path(id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    caller.require("dmg:write")?;
    let body = SCHEMAS.body("RecordIn", &raw)?;
    let errors = q::validate_record(&c.db, &cat(&c), &body).await?;
    if !errors.is_empty() {
        return Err(ApiError::with(StatusCode::BAD_REQUEST, json!({"errors": errors})));
    }
    ok(q::upsert_record(&c.db, &id, &body).await?)
}

async fn refresh_views(State(c): S, caller: Caller) -> ApiResult<Response> {
    caller.require("dmg:write")?;
    ok(json!({"refreshed": q::refresh_views(&c.db).await?}))
}

/// Published records, human effects and economic loss (USD) grouped by year, hazard or admin unit.
async fn summary(State(c): S, mut qs: Q) -> ApiResult<Response> {
    let group_by = qs.choice("group_by", "year", &["year", "hazard", "geography"]);
    let reg_id = qs.opt_str("reg_id");
    let f = record_filters(&mut qs);
    let level = qs.int("level", 1, Some(0), Some(6));
    qs.finish()?;
    ok(q::summary(&c.db, &cat(&c), &reg(&c, reg_id), &group_by, &f, level).await?)
}

// -------------------------------------------------------------- analysis

const BUCKETS: &[&str] = &["month", "year", "year_month", "year_pentad", "year_month_day", "decade", "quinquennium", "quarterly", "monthly", "pentad", "day_of_year"];

struct AnalysisQuery {
    reg_id: String,
    filters: Filters,
    metric: String,
    currency: String,
    lang: Option<String>,
}

fn analysis_query(c: &Core, qs: &mut Q) -> AnalysisQuery {
    let reg_id = reg(c, qs.opt_str("reg_id"));
    let filters = Filters {
        hips_ids: csv(qs.opt_str("hips_ids")),
        geo_ids: csv(qs.opt_str("geo_ids")),
        date_from: qs.opt_str("date_from"),
        date_to: qs.opt_str("date_to"),
        sector_ids: csv(qs.opt_str("sector_ids")),
        asset_ids: csv(qs.opt_str("asset_ids")),
        humaneff_ids: csv(qs.opt_str("humaneff_ids")),
        agg: Some(qs.choice("agg", "sum", analysis::AGGS)),
        combine: qs.opt_bool("combine").unwrap_or(false),
    };
    let metric = qs.choice("metric", "total", analysis::DAMAGE_METRICS);
    let currency = qs.choice("currency", "usd", &["usd", "lcu"]);
    AnalysisQuery { reg_id, filters, metric, currency, lang: qs.opt_str("lang") }
}

fn check_target(t: &str, qs: &mut Q) {
    if !analysis::TARGETS.contains(&t) {
        qs.push_error(json!({"type": "literal_error", "loc": ["path", "target"],
            "msg": "Input should be 'assets', 'human', 'sectors', 'records', 'economic' or 'dsi'", "input": t,
            "ctx": {"expected": "'assets', 'human', 'sectors', 'records', 'economic' or 'dsi'"}}));
    }
}

fn geo_level(qs: &Q) -> ApiResult<Option<i64>> {
    analysis::parse_geo_level(qs.raw("geo_level")).map_err(an_err)
}

async fn finish(c: &Core, v: Result<Value, AnError>, lang: Option<&str>) -> ApiResult<Response> {
    let v = v.map_err(an_err)?;
    if lang.is_some() { ok(tr(c, v, lang).await?) } else { ok(v) }
}

fn rows(v: Result<Vec<dix_common::Row>, AnError>) -> Result<Value, AnError> {
    v.map(|r| json!(r))
}

async fn analysis_options(State(c): S, mut qs: Q) -> ApiResult<Response> {
    let reg_id = qs.opt_str("reg_id");
    qs.finish()?;
    let k = cat(&c);
    let a = An::new(&c.db, &k).await.map_err(an_err)?;
    ok(a.options(&reg(&c, reg_id)).await.map_err(an_err)?)
}

async fn by_geography(State(c): S, Path(target): Path<String>, mut qs: Q) -> ApiResult<Response> {
    check_target(&target, &mut qs);
    let aq = analysis_query(&c, &mut qs);
    let top = qs.opt_int_in("top", Some(1), Some(200));
    qs.finish()?;
    let gl = geo_level(&qs)?;
    let k = cat(&c);
    let a = An::new(&c.db, &k).await.map_err(an_err)?;
    let v = rows(a.by_geography(&target, &aq.reg_id, &aq.filters, gl, top, &aq.metric, &aq.currency).await);
    finish(&c, v, aq.lang.as_deref()).await
}

async fn by_hips(State(c): S, Path(target): Path<String>, mut qs: Q) -> ApiResult<Response> {
    check_target(&target, &mut qs);
    let aq = analysis_query(&c, &mut qs);
    let hl = qs.opt_int_in("hazard_level", Some(1), Some(3));
    qs.finish()?;
    let k = cat(&c);
    let a = An::new(&c.db, &k).await.map_err(an_err)?;
    let v = rows(a.by_hips(&target, &aq.reg_id, &aq.filters, hl, &aq.metric, &aq.currency).await);
    finish(&c, v, aq.lang.as_deref()).await
}

async fn timeseries(State(c): S, Path(target): Path<String>, mut qs: Q) -> ApiResult<Response> {
    check_target(&target, &mut qs);
    let aq = analysis_query(&c, &mut qs);
    let bucket = qs.choice("temporal_bucket", "month", BUCKETS);
    qs.finish()?;
    let k = cat(&c);
    let a = An::new(&c.db, &k).await.map_err(an_err)?;
    let v = rows(a.timeseries(&target, &aq.reg_id, &aq.filters, &bucket, &aq.metric, &aq.currency).await);
    finish(&c, v, aq.lang.as_deref()).await
}

async fn table(State(c): S, Path(target): Path<String>, mut qs: Q) -> ApiResult<Response> {
    check_target(&target, &mut qs);
    let aq = analysis_query(&c, &mut qs);
    let hl = qs.opt_int_in("hazard_level", Some(1), Some(3));
    let bucket = qs.raw("temporal_bucket").is_some().then(|| qs.choice("temporal_bucket", "month", BUCKETS));
    let order = qs.choice("order", "parts", &["parts", "value"]);
    let limit = qs.int("limit", 20, Some(1), Some(1000));
    let offset = qs.int("offset", 0, Some(0), None);
    qs.finish()?;
    let gl = geo_level(&qs)?;
    let k = cat(&c);
    let a = An::new(&c.db, &k).await.map_err(an_err)?;
    let v = a.table(&target, &aq.reg_id, &aq.filters, hl, gl, bucket.as_deref(), limit, offset, &order, &aq.metric, &aq.currency).await;
    finish(&c, v, aq.lang.as_deref()).await
}

/// Two dimensions crossed (geography x time, hazard x time, geography x hazard): see An::cross.
async fn cross(State(c): S, Path(target): Path<String>, mut qs: Q) -> ApiResult<Response> {
    check_target(&target, &mut qs);
    let aq = analysis_query(&c, &mut qs);
    let dims = csv(qs.opt_str("dims")).unwrap_or_default();
    let hl = qs.opt_int_in("hazard_level", Some(1), Some(3));
    let bucket = qs.choice("temporal_bucket", "month", BUCKETS);
    let top = qs.int("top", 10, Some(1), Some(50));
    qs.finish()?;
    let gl = geo_level(&qs)?;
    let k = cat(&c);
    let a = An::new(&c.db, &k).await.map_err(an_err)?;
    let v = a.cross(&target, &aq.reg_id, &aq.filters, &dims, hl, gl, &bucket, top as usize, &aq.metric, &aq.currency).await.map(|r| json!(r));
    finish(&c, v, aq.lang.as_deref()).await
}

async fn geography_distribution(State(c): S, Path(target): Path<String>, mut qs: Q) -> ApiResult<Response> {
    check_target(&target, &mut qs);
    let aq = analysis_query(&c, &mut qs);
    qs.finish()?;
    let gl = geo_level(&qs)?;
    let k = cat(&c);
    let a = An::new(&c.db, &k).await.map_err(an_err)?;
    let v = a.geography_distribution(&target, &aq.reg_id, &aq.filters, gl, &aq.metric, &aq.currency).await.map(|r| json!(r));
    finish(&c, v, aq.lang.as_deref()).await
}

async fn date_range(State(c): S, Path(target): Path<String>, mut qs: Q) -> ApiResult<Response> {
    check_target(&target, &mut qs);
    let aq = analysis_query(&c, &mut qs);
    qs.finish()?;
    let k = cat(&c);
    let a = An::new(&c.db, &k).await.map_err(an_err)?;
    let v = a.date_range(&target, &aq.reg_id, &aq.filters, &aq.currency).await;
    finish(&c, v, aq.lang.as_deref()).await
}

async fn total(State(c): S, Path(target): Path<String>, mut qs: Q) -> ApiResult<Response> {
    check_target(&target, &mut qs);
    let aq = analysis_query(&c, &mut qs);
    qs.finish()?;
    let k = cat(&c);
    let a = An::new(&c.db, &k).await.map_err(an_err)?;
    let v = a.total(&target, &aq.reg_id, &aq.filters, &aq.metric, &aq.currency).await;
    finish(&c, v, aq.lang.as_deref()).await
}

/// Which hazards, places, items and targets still give results with the rest of the query.
async fn availability(State(c): S, Path(target): Path<String>, mut qs: Q) -> ApiResult<Response> {
    check_target(&target, &mut qs);
    let aq = analysis_query(&c, &mut qs);
    qs.finish()?;
    let k = cat(&c);
    let a = An::new(&c.db, &k).await.map_err(an_err)?;
    let v = a.availability(&target, &aq.reg_id, &aq.filters, &aq.currency).await;
    finish(&c, v, None).await
}

async fn analysis_records(State(c): S, Path(target): Path<String>, mut qs: Q) -> ApiResult<Response> {
    check_target(&target, &mut qs);
    let aq = analysis_query(&c, &mut qs);
    let limit = qs.int("limit", 50, Some(1), Some(1000));
    let offset = qs.int("offset", 0, Some(0), None);
    let details = qs.bool("details", false);
    qs.finish()?;
    let k = cat(&c);
    let a = An::new(&c.db, &k).await.map_err(an_err)?;
    let v = a.records(&target, &aq.reg_id, &aq.filters, limit, offset, &aq.metric, &aq.currency, details).await;
    finish(&c, v, aq.lang.as_deref()).await
}

const XLSX: &str = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/// Excel workbook of all the records behind the target's figures (the same as /records).
async fn records_xlsx(State(c): S, Path(target): Path<String>, mut qs: Q) -> ApiResult<Response> {
    check_target(&target, &mut qs);
    let aq = analysis_query(&c, &mut qs);
    qs.finish()?;
    let k = cat(&c);
    let a = An::new(&c.db, &k).await.map_err(an_err)?;
    let bytes = a.records_xlsx(&target, &aq.reg_id, &aq.filters, &aq.metric, &aq.currency).await.map_err(an_err)?;
    let name = format!("dix_records_{}_{target}_{}.xlsx", aq.reg_id.replace(',', "-"), chrono::Local::now().format("%Y%m%d"));
    Ok(([(header::CONTENT_TYPE, XLSX.to_string()), (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{name}\""))], bytes).into_response())
}

async fn by_sector(State(c): S, mut qs: Q) -> ApiResult<Response> {
    let aq = analysis_query(&c, &mut qs);
    qs.finish()?;
    let k = cat(&c);
    let a = An::new(&c.db, &k).await.map_err(an_err)?;
    let v = rows(a.by_sector(&aq.reg_id, &aq.filters, &aq.metric).await);
    finish(&c, v, aq.lang.as_deref()).await
}

async fn by_humaneffect(State(c): S, mut qs: Q) -> ApiResult<Response> {
    let aq = analysis_query(&c, &mut qs);
    qs.finish()?;
    let k = cat(&c);
    let a = An::new(&c.db, &k).await.map_err(an_err)?;
    let v = rows(a.by_humaneffect(&aq.reg_id, &aq.filters).await);
    finish(&c, v, aq.lang.as_deref()).await
}

// ------------------------------------------------- ETL: dimensions and links

async fn effects_catalog(State(c): S, mut qs: Q) -> ApiResult<Response> {
    let reg_id = qs.opt_str("reg_id");
    qs.finish()?;
    ok(q::effects_catalog(&c.db, reg_id.as_deref()).await?)
}

async fn put_asset(State(c): S, caller: Caller, Path(id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    caller.require("dmg:write")?;
    let body = SCHEMAS.body("AssetIn", &raw)?;
    for (key, table) in [("sector_id", "sectors"), ("parent_id", "assets")] {
        if let Some(v) = body.get(key).and_then(Value::as_str).filter(|v| !v.is_empty())
            && c.db.one(&format!("SELECT 1 FROM dmg.{table} WHERE id = %s"), &params![v]).await?.is_none()
        {
            return Err(ApiError::bad_request(format!("unknown {key} '{v}'")));
        }
    }
    let read = format!("SELECT id, {} FROM dmg.assets WHERE id = %s", q::ASSET_COLS.join(", "));
    ok(q::upsert_dimension(&c.db, "assets", q::ASSET_COLS, &id, &body, &read).await?)
}

async fn put_human_effect(State(c): S, caller: Caller, Path(id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    caller.require("dmg:write")?;
    let body = SCHEMAS.body("HumanEffectIn", &raw)?;
    let read = "SELECT id, name, description, type::text AS type, codeqt, codeql FROM dmg.humaneff WHERE id = %s";
    ok(q::upsert_dimension(&c.db, "humaneff", q::HUMANEFF_COLS, &id, &body, read).await?)
}

async fn delete_asset(State(c): S, caller: Caller, Path(id): Path<String>) -> ApiResult<Response> {
    caller.require("dmg:write")?;
    if !q::delete_effect(&c.db, "asset", &id).await? {
        return Err(ApiError::conflict(format!("Asset '{id}' is used or does not exist")));
    }
    ok(json!({"deleted": id}))
}

async fn delete_human_effect(State(c): S, caller: Caller, Path(id): Path<String>) -> ApiResult<Response> {
    caller.require("dmg:write")?;
    if !q::delete_effect(&c.db, "human", &id).await? {
        return Err(ApiError::conflict(format!("Human effect '{id}' is used or does not exist")));
    }
    ok(json!({"deleted": id}))
}

/// Replaces the effects a region uses; links whose effect has data in the region are kept.
async fn put_region_effects(State(c): S, caller: Caller, Path(reg_id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    caller.require("dmg:write")?;
    let body = SCHEMAS.body(r##"{"type": "array", "items": {"$ref": "#/components/schemas/RegionLinkIn"}}"##, &raw)?;
    if c.db.one("SELECT 1 FROM geo.region WHERE region_id = %s", &params![reg_id.as_str()]).await?.is_none() {
        return Err(ApiError::not_found(format!("Region '{reg_id}' not found in Geography")));
    }
    let links: Vec<Map<String, Value>> = body.as_array().into_iter().flatten().filter_map(|l| l.as_object().cloned()).collect();
    let set = |l: &Map<String, Value>, k: &str| l.get(k).and_then(Value::as_str).is_some_and(|v| !v.is_empty());
    if links.iter().any(|l| ["humaneff_id", "sector_id", "asset_id"].iter().filter(|k| set(l, k)).count() != 1) {
        return Err(ApiError::bad_request("each link names exactly one of humaneff_id, sector_id, asset_id"));
    }
    let catalog = q::effects_catalog(&c.db, None).await?;
    let ids = |k: &str| -> std::collections::HashSet<String> {
        catalog[k].as_array().into_iter().flatten().filter_map(|r| r["id"].as_str().map(str::to_string)).collect()
    };
    let known = [("humaneff_id", ids("human_effects")), ("asset_id", ids("assets")), ("sector_id", ids("sectors"))];
    let mut unknown = vec![];
    for l in &links {
        for (k, set_) in &known {
            if let Some(v) = l.get(*k).and_then(Value::as_str).filter(|v| !v.is_empty())
                && !set_.contains(v)
            {
                unknown.push(format!("{k} '{v}'"));
            }
        }
    }
    if !unknown.is_empty() {
        unknown.truncate(50);
        return Err(ApiError::with(StatusCode::BAD_REQUEST, json!({"error": "unknown effects", "effects": unknown})));
    }
    ok(q::set_region_links(&c.db, &reg_id, &links).await?)
}

async fn add_join_rule(State(c): S, caller: Caller, Path(hip_id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    caller.require("dmg:write")?;
    let body = SCHEMAS.body("JoinRuleIn", &raw)?;
    let rule = body["rule"].as_str().unwrap_or("").trim().to_string();
    match q::change_join_rule(&c.db, &cat(&c), &hip_id, &rule, true).await? {
        Some(r) => ok(r),
        None => Err(ApiError::not_found(format!("HIP '{hip_id}' not found in {}", cat(&c)))),
    }
}

async fn remove_join_rule(State(c): S, caller: Caller, Path(hip_id): Path<String>, mut qs: Q) -> ApiResult<Response> {
    caller.require("dmg:write")?;
    let rule = qs.str_req("rule", 1);
    qs.finish()?;
    match q::change_join_rule(&c.db, &cat(&c), &hip_id, rule.trim(), false).await? {
        Some(r) => ok(r),
        None => Err(ApiError::not_found(format!("HIP '{hip_id}' not found in {}", cat(&c)))),
    }
}

async fn hazard_links(State(c): S, Path(reg_id): Path<String>) -> ApiResult<Response> {
    ok(q::hazard_links(&c.db, &cat(&c), &reg_id).await?)
}

/// Reclassification: moves records from their current HIP (old_grp_id) to grp_id.
async fn set_hazard_links(State(c): S, caller: Caller, Path(reg_id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    caller.require("dmg:write")?;
    let body = SCHEMAS.body(r##"{"type": "array", "items": {"$ref": "#/components/schemas/HazardLinkIn"}}"##, &raw)?;
    let links = body.as_array().cloned().unwrap_or_default();
    match q::set_hazard_links(&c.db, &cat(&c), &reg_id, &links).await {
        Ok(v) => ok(v),
        Err(Ok(msg)) => Err(ApiError::bad_request(msg)),
        Err(Err(e)) => Err(e.into()),
    }
}

async fn record_versions(State(c): S, Path(reg_id): Path<String>) -> ApiResult<Response> {
    ok(q::record_versions(&c.db, &reg_id).await?)
}

fn api(core: Arc<Core>) -> Router {
    let p = INFO.prefix;
    let a = |t: &str| format!("{p}/analysis/{{target}}/{t}");
    Router::new()
        .route(&format!("{p}/hips"), get(list_hips))
        .route(&format!("{p}/hips/tree"), get(hips_tree))
        .route(&format!("{p}/hips/network"), get(hips_network))
        .route(&format!("{p}/hips/search"), get(search_hips))
        .route(&format!("{p}/hips/rules"), get(hips_rules))
        .route(&format!("{p}/hips/{{hip_id}}"), get(get_hip))
        .route(&format!("{p}/hips/{{hip_id}}/join-rules"), post(add_join_rule).delete(remove_join_rule))
        .route(&format!("{p}/regions"), get(regions))
        .route(&format!("{p}/sectors"), get(sectors))
        .route(&format!("{p}/assets"), get(assets))
        .route(&format!("{p}/assets/{{asset_id}}"), put(put_asset).delete(delete_asset))
        .route(&format!("{p}/human-effects"), get(human_effects))
        .route(&format!("{p}/human-effects/{{humaneff_id}}"), put(put_human_effect).delete(delete_human_effect))
        .route(&format!("{p}/records"), get(list_records))
        .route(&format!("{p}/records/{{rec_uuid}}"), get(get_record).put(put_record))
        .route(&format!("{p}/admin/refresh-views"), post(refresh_views))
        .route(&format!("{p}/summary"), get(summary))
        .route(&format!("{p}/analysis/options"), get(analysis_options))
        .route(&a("by-geography"), get(by_geography))
        .route(&a("by-hips"), get(by_hips))
        .route(&a("timeseries"), get(timeseries))
        .route(&a("table"), get(table))
        .route(&a("geography-distribution"), get(geography_distribution))
        .route(&a("cross"), get(cross))
        .route(&a("date-range"), get(date_range))
        .route(&a("total"), get(total))
        .route(&a("availability"), get(availability))
        .route(&a("records"), get(analysis_records))
        .route(&a("records.xlsx"), get(records_xlsx))
        .route(&format!("{p}/analysis/assets/by-sector"), get(by_sector))
        .route(&format!("{p}/analysis/human/by-humaneffect"), get(by_humaneffect))
        .route(&format!("{p}/effects/catalog"), get(effects_catalog))
        .route(&format!("{p}/regions/{{reg_id}}/effects"), put(put_region_effects))
        .route(&format!("{p}/regions/{{reg_id}}/hazard-links"), get(hazard_links).put(set_hazard_links))
        .route(&format!("{p}/regions/{{reg_id}}/record-versions"), get(record_versions))
        .with_state(core)
}

// ----------------------------------------------------------------- OGC

/// Port of DIX_4 ogc.py: assets (damages), human, sectors (disruption days) and economic, one
/// feature per record x item x place x hazard with the geometry of the place.
fn ogc_api(core: &Arc<Core>) -> Router {
    let cat = cat(core);
    let ed = event_date_expr();
    let place_hazard = format!(
        "
    LEFT JOIN (SELECT gr.record_id, hh.id, hh.code, COALESCE(hh.fullname, hh.name) AS fullname
               FROM dmg.groupsrecord gr JOIN dmg.groups hh ON hh.id = gr.grp_id AND hh.cat_id = '{cat}'
              ) hh ON hh.record_id = r.rec_uuid
    LEFT JOIN dmg.georecord g ON g.record_id = r.rec_uuid
    LEFT JOIN geo.layer_data gg ON gg.guuid = g.geogra_id"
    );
    let common_fields: Vec<(&str, String)> = vec![
        ("hips_id", "hh.id".into()),
        ("hips_code", "hh.code".into()),
        ("hips_name", "hh.fullname".into()),
        ("geo_id", "g.geogra_id".into()),
        ("geo_name", "COALESCE(gg.label, gg.fullname)".into()),
        ("event_date", ed.clone()),
        ("reg_id", "r.reg_id".into()),
        ("status", "r.status::text".into()),
    ];
    let common_select = format!(
        "r.rec_uuid AS record_id, r.reg_id,
    hh.id AS hips_id, hh.code AS hips_code, hh.fullname AS hips_name,
    g.geogra_id AS geo_id, COALESCE(gg.label, gg.fullname) AS geo_name,
    {ed} AS event_date"
    );
    let cat2 = cat.clone();
    let expand: Expander = Arc::new(move |db, ids| {
        let cat = cat2.clone();
        Box::pin(async move {
            match q::hips_index(&db, &cat).await {
                Ok(idx) => ids.iter().flat_map(|h| idx.descendants(h)).collect::<std::collections::BTreeSet<_>>().into_iter().collect(),
                Err(_) => ids,
            }
        })
    });
    let lf = |column: &str, description: &str, prefix: bool, expand: Option<Expander>| ListFilter { column: column.into(), description: description.into(), prefix, expand };
    let common_filters = || {
        vec![
            ("hips_ids".to_string(), lf("hh.id", "HIP ids, descendants included", false, Some(expand.clone()))),
            ("geo_ids".to_string(), lf("g.geogra_id", "geo_ids, descendants included", true, None)),
        ]
    };
    let fields = |own: &[(&str, &str)]| -> Vec<(String, String)> {
        own.iter().map(|(a, b)| (a.to_string(), b.to_string())).chain(common_fields.iter().map(|(a, b)| (a.to_string(), b.clone()))).collect()
    };
    let id = |own: &[&str]| -> Vec<String> { own.iter().map(|s| s.to_string()).chain(["g.geogra_id".to_string(), "hh.id".to_string()]).collect() };
    let mk = |id_: &str, title: &str, description: &str, from: String, where_: &str, select: String, ids: Vec<String>, flds: Vec<(String, String)>, mut filters: Vec<(String, ListFilter)>, own_filters: Vec<(String, ListFilter)>| {
        let mut all = own_filters;
        all.append(&mut filters);
        Collection {
            id: id_.into(),
            title: title.into(),
            description: description.into(),
            from_sql: from,
            where_sql: where_.into(),
            select_sql: select,
            id_columns: ids,
            region_sql: "r.reg_id = %s".into(),
            fields: flds,
            order_by: "event_date, feature_id".into(),
            filters: all,
            date_expr: Some(ed.clone()),
            year_range: None,
            rows: None,
            time_sql: Some(format!("json_build_object('date', ({ed})::text)")),
        }
    };
    let collections = vec![
        mk(
            "sectors",
            "Sectors (Disruption Duration)",
            "Disruption duration (days) by sector, hazard (HIPs) and geography",
            format!(
                "FROM (SELECT DISTINCT r.rec_uuid, r.reg_id, r.status, r.year, r.month, r.day, r.duration,
                                  s.id AS sector_id, s.name AS sector_name
                           FROM dmg.records r JOIN dmg.damages d ON d.record_id = r.rec_uuid
                           JOIN dmg.assets a ON a.id = d.asset_id JOIN dmg.sectors s ON s.id = a.sector_id) r
                     {place_hazard}"
            ),
            "r.status = 'published' AND r.duration > 0",
            format!("r.sector_id, r.sector_name AS sector, {common_select}, r.duration"),
            id(&["r.rec_uuid", "r.sector_id"]),
            fields(&[("sector_id", "r.sector_id"), ("sector", "r.sector_name"), ("duration", "r.duration")]),
            common_filters(),
            vec![("sector_ids".into(), lf("r.sector_id", "sector ids", false, None))],
        ),
        mk(
            "assets",
            "Assets (Damages)",
            "Damages by asset, sector, hazard (HIPs) and geography",
            format!(
                "FROM dmg.damages d JOIN dmg.records r ON r.rec_uuid = d.record_id
                     JOIN dmg.assets a ON a.id = d.asset_id JOIN dmg.sectors s ON s.id = a.sector_id
                     {place_hazard}"
            ),
            "r.status = 'published' AND (d.total > 0 OR d.damaged > 0 OR d.destroyed > 0)",
            format!(
                "s.id AS sector_id, s.name AS sector, a.id AS asset_id, a.name AS asset, a.measure,
                       {common_select}, r.duration, d.total, d.damaged, d.destroyed, d.economic"
            ),
            id(&["d.record_id", "d.asset_id"]),
            fields(&[
                ("sector_id", "s.id"),
                ("sector", "s.name"),
                ("asset_id", "a.id"),
                ("asset", "a.name"),
                ("total", "d.total"),
                ("damaged", "d.damaged"),
                ("destroyed", "d.destroyed"),
                ("economic", "d.economic"),
            ]),
            common_filters(),
            vec![("sector_ids".into(), lf("s.id", "sector ids", false, None)), ("asset_ids".into(), lf("a.id", "asset ids", false, None))],
        ),
        mk(
            "human",
            "Human Effects",
            "Human impact (deaths, injured, displaced, ...) by hazard (HIPs) and geography",
            format!(
                "FROM dmg.human hm JOIN dmg.records r ON r.rec_uuid = hm.record_id
                     JOIN dmg.humaneff he ON he.id = hm.humaneff_id
                     {place_hazard}"
            ),
            "r.status = 'published' AND hm.value > 0",
            format!(
                "he.id AS humaneff_id, he.name AS humaneff_name, he.type::text AS humaneff_type,
                       {common_select}, r.duration, hm.value, hm.withaffect"
            ),
            id(&["hm.record_id", "hm.humaneff_id"]),
            fields(&[("humaneff_id", "he.id"), ("humaneff_name", "he.name"), ("humaneff_type", "he.type::text"), ("value", "hm.value")]),
            common_filters(),
            vec![("humaneff_ids".into(), lf("he.id", "human effect ids", false, None))],
        ),
        mk(
            "economic",
            "Total Economic Damage",
            "Total economic damage (USD/LCU) by hazard (HIPs) and geography",
            format!("FROM dmg.records r {place_hazard}"),
            "r.status = 'published' AND (r.eff_econusd > 0 OR r.eff_econlcu > 0)",
            format!("{common_select}, r.eff_econusd, r.eff_econlcu"),
            id(&["r.rec_uuid"]),
            fields(&[("eff_econusd", "r.eff_econusd"), ("eff_econlcu", "r.eff_econlcu")]),
            common_filters(),
            vec![],
        ),
    ];
    let mut collections = collections;
    collections.extend(analysis::TARGETS.iter().map(|t| map_collection(core, t)));
    ogc::router(
        INFO.prefix,
        Arc::new(Ogc {
            collections,
            title: "dix Damages - OGC API Features".into(),
            description: "Sectors (disruption days), assets (damages), human effects and economic damage by hazard (HIPs), \
geography and time. Hazard event footprints are in Hazards (/haz/v1/ogc), reference data in \
Reference (/ref/v1/ogc)."
                .into(),
            default_reg_id: core.settings.default_reg_id.clone(),
            db: core.db.clone(),
        }),
    )
}

/// The dashboard map as OGC features: one per admin unit (and item) with the target's totals computed as
/// the map does (by-geography: headline rules, period, geography level, filters, metric, max/avg), from
/// the same query parameters, `datetime` taking the place of date_from / date_to.
fn map_collection(core: &Arc<Core>, target: &'static str) -> Collection {
    let c = core.clone();
    let rows: ogc::RowsFn = Arc::new(move |_db, query| {
        let c = c.clone();
        Box::pin(async move {
            let mut qs = Q::parse(&query);
            let gl = geo_level(&qs)?;
            let datetime = qs.opt_str("datetime");
            let mut aq = analysis_query(&c, &mut qs);
            qs.finish()?;
            if let Some(dt) = datetime.filter(|d| !d.is_empty()) {
                let (a, b) = dt.split_once('/').unwrap_or((&dt, &dt));
                for (v, slot) in [(a, &mut aq.filters.date_from), (b, &mut aq.filters.date_to)] {
                    if v != ".." && !v.is_empty() {
                        if chrono::NaiveDate::parse_from_str(v, "%Y-%m-%d").is_err() {
                            return Err(ApiError::bad_request("datetime must be YYYY-MM-DD or an interval of them (.. for open)"));
                        }
                        *slot = Some(v.to_string());
                    }
                }
            }
            let k = cat(&c);
            let a = An::new(&c.db, &k).await.map_err(an_err)?;
            // the totals and, always, the same totals by year (one query each, run together)
            let yd = analysis::Dims { geo_level: gl, temporal_bucket: "year".into(), metric: aq.metric.clone(), currency: aq.currency.clone(), ..Default::default() };
            let (rows, yearly) = futures::join!(
                a.by_geography(target, &aq.reg_id, &aq.filters, gl, None, &aq.metric, &aq.currency),
                a.aggregate(target, &aq.reg_id, &aq.filters, &["geography", "time"], &yd)
            );
            let (mut rows, yearly) = (rows.map_err(an_err)?, yearly.map_err(an_err)?);
            // as the map: a record located only at a coarser unit (the country when departments are asked)
            // comes back keyed by that unit, whose polygon would lie under the others
            if let Some(lv) = gl {
                let len = ((lv + 1) * GUUID_SEGMENT as i64) as usize;
                rows.retain(|r| r.get("geo_id").and_then(Value::as_str).is_some_and(|g| g.len() == len));
            }
            let item = analysis::id_field(target);
            let key = |r: &dix_common::Row| {
                let s = |k: &str| r.get(k).map(|v| v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string())).unwrap_or_default();
                (s("geo_id"), s(item))
            };
            let mut series: std::collections::HashMap<(String, String), std::collections::BTreeMap<i64, dix_common::Row>> = Default::default();
            for y in yearly {
                if let Some(yr) = y.get("bucket").and_then(|b| b.as_str().map(str::to_string).or_else(|| b.as_i64().map(|n| n.to_string()))).and_then(|b| b.get(..4)?.parse::<i64>().ok()) {
                    series.entry(key(&y)).or_default().insert(yr, y);
                }
            }
            // items added into one value (combine) come back without a name: theirs, joined
            let combined = match (target, aq.filters.combine) {
                ("human", true) => Some(("dmg.humaneff", aq.filters.humaneff_ids.clone())),
                ("assets", true) => Some(("dmg.assets", aq.filters.asset_ids.clone())),
                _ => None,
            };
            let combined_name = match combined {
                Some((table, Some(ids))) => c
                    .db
                    .scalar(&format!("SELECT string_agg(COALESCE(t.name, t.id), ' + ' ORDER BY x.n) FROM unnest(%s::text[]) WITH ORDINALITY x(id, n) JOIN {table} t ON t.id = x.id"), &[dix_common::db::P::TextArr(ids)])
                    .await?
                    .as_str()
                    .map(str::to_string),
                _ => None,
            };
            let variable = |r: &dix_common::Row| {
                let name = r.get("asset").and_then(Value::as_str).map(str::to_string).or_else(|| combined_name.clone()).unwrap_or_else(|| target.to_string());
                match target {
                    "assets" => format!("{name} ({})", aq.metric),
                    "economic" => format!("{name} ({})", aq.currency.to_uppercase()),
                    _ => name,
                }
            };
            // one feature per unit, item and year with records (the time dimension of GIS tools: `time`, and
            // time_start / time_end within the period); the whole period's totals come along as period_*
            let clip = |d: String, bound: &Option<String>, later: bool| match bound {
                Some(b) if (later && *b > d) || (!later && *b < d) => b.clone(),
                _ => d,
            };
            let mut out = Vec::new();
            for r in &rows {
                let Some(years) = series.get(&key(r)) else { continue };
                for (yr, y) in years {
                    let mut f = r.clone();
                    f.insert("target".into(), json!(target));
                    f.insert("variable".into(), json!(variable(r)));
                    f.insert("period_value".into(), r.get("value").cloned().unwrap_or(Value::Null));
                    if let Some(n) = r.get("records_count") {
                        f.insert("period_records_count".into(), n.clone());
                    }
                    for k in ["value", "records_count", "total", "damaged", "destroyed", "damaged_destroyed", "economic"] {
                        if f.contains_key(k) {
                            f.insert(k.into(), y.get(k).cloned().unwrap_or(Value::Null));
                        }
                    }
                    let (t0, t1) = (clip(format!("{yr}-01-01"), &aq.filters.date_from, true), clip(format!("{yr}-12-31"), &aq.filters.date_to, false));
                    f.insert("year".into(), json!(yr));
                    f.insert("time_start".into(), json!(t0));
                    f.insert("time_end".into(), json!(t1));
                    f.insert("time".into(), json!({"interval": [t0, t1]}));
                    f.insert("period_from".into(), json!(aq.filters.date_from));
                    f.insert("period_to".into(), json!(aq.filters.date_to));
                    f.insert("geo_level".into(), json!(gl));
                    out.push(f);
                }
            }
            let mut rows = out;
            if let Some(lang) = aq.lang.as_deref() {
                let v = tr(&c, json!(rows), Some(lang)).await?;
                rows = serde_json::from_value(v).unwrap_or_default();
            }
            Ok(rows)
        })
    });
    let doc = |k: &str, d: &str| (k.to_string(), ListFilter { column: String::new(), description: d.into(), prefix: false, expand: None });
    let mut params = vec![
        doc("reg_id", "region"),
        doc("datetime", "period: YYYY-MM-DD/YYYY-MM-DD (.. for open), on the cleaned event date"),
        doc("geo_level", "admin level to total at (0 = country, 1, 2...); none = the places as recorded"),
        doc("hips_ids", "HIP ids, descendants included"),
        doc("geo_ids", "geo_ids, descendants included"),
        doc("agg", "sum (default), max or avg of the per-record values"),
        doc("lang", "language of the names"),
    ];
    match target {
        "assets" => params.extend([
            doc("sector_ids", "sector ids"),
            doc("asset_ids", "asset ids"),
            doc("metric", "total, damaged, destroyed, damaged_destroyed or economic"),
            doc("combine", "true: the selected assets added into one value"),
        ]),
        "human" => params.extend([doc("humaneff_ids", "human effect ids"), doc("combine", "true: the selected effects added into one value")]),
        "sectors" => params.push(doc("sector_ids", "sector ids")),
        "economic" => params.push(doc("currency", "usd (default) or lcu")),
        _ => {}
    }
    let item = analysis::id_field(target);
    Collection {
        id: format!("map-{target}"),
        title: format!("Map: {target} by admin unit"),
        description: format!(
            "The dashboard map of {target} through time: one feature per admin unit, item and year with records (`time`, \
             time_start, time_end), totals computed with the same rules and parameters as /analysis/{target}/by-geography \
             (headline values, period, geography level); period_value is the whole period's"
        ),
        from_sql: String::new(),
        where_sql: String::new(),
        select_sql: String::new(),
        id_columns: vec!["geo_id".into(), item.into(), "year".into()],
        region_sql: String::new(),
        fields: ["geo_id", "geo_name", item, "target", "variable", "year", "time_start", "time_end", "value", "records_count", "period_value", "period_records_count", "period_from", "period_to", "geo_level"]
            .iter()
            .map(|f| (f.to_string(), String::new()))
            .collect(),
        order_by: String::new(),
        filters: params,
        date_expr: None,
        year_range: None,
        rows: Some(rows),
        time_sql: None,
    }
}

// ----------------------------------------------------------------- MCP

struct DmgTools(Arc<Core>);

impl Tools for DmgTools {
    fn call<'a>(&'a self, name: &'a str, a: Args) -> BoxFuture<'a, ToolResult> {
        Box::pin(async move {
            let c = &self.0;
            let db = &c.db;
            let cat = cat(c);
            let e = |e: dix_common::db::DbError| e.0;
            let lang = a.opt_str("lang");
            let reg_id = reg(c, a.regions("reg_id"));
            let v = match name {
                "search_hips" => json!(q::search_hips(db, &cat, &a.str("query"), a.i64("limit").min(100)).await.map_err(e)?),
                "hips_network" => q::hips_network(db, &cat).await.map_err(e)?,
                "get_hip" => q::get_hip(db, &cat, &a.str("hip_id")).await.map_err(e)?.unwrap_or(Value::Null),
                "list_records" => {
                    let f = q::RecordFilters { year_from: a.opt_i64("year_from"), year_to: a.opt_i64("year_to"), hip_id: a.opt_str("hip_id"), geo_id: a.opt_str("geo_id") };
                    q::list_records(db, &cat, &reg_id, &f, Some("published"), a.i64("limit").min(200), a.i64("offset")).await.map_err(e)?
                }
                "get_record" => json!(q::get_record(db, &a.str("rec_uuid")).await.map_err(e)?),
                "summarize_impacts" => {
                    let f = q::RecordFilters { year_from: a.opt_i64("year_from"), year_to: a.opt_i64("year_to"), hip_id: a.opt_str("hip_id"), geo_id: a.opt_str("geo_id") };
                    q::summary(db, &cat, &reg_id, &a.str("group_by"), &f, a.i64("level")).await.map_err(e)?
                }
                "analysis_options" => {
                    let an = An::new(db, &cat).await.map_err(|x| x.message())?;
                    return an.options(&reg_id).await.map_err(|x| x.message());
                }
                "analyze" => {
                    let f = Filters {
                        hips_ids: a.str_list("hips_ids"),
                        geo_ids: a.str_list("geo_ids"),
                        date_from: a.opt_str("date_from"),
                        date_to: a.opt_str("date_to"),
                        sector_ids: a.str_list("sector_ids"),
                        asset_ids: a.str_list("asset_ids"),
                        humaneff_ids: a.str_list("humaneff_ids"),
                        agg: None,
                        combine: false,
                    };
                    let an = An::new(db, &cat).await.map_err(|x| x.message())?;
                    an.table(
                        &a.str("target"),
                        &reg_id,
                        &f,
                        a.opt_i64("hazard_level"),
                        a.opt_i64("geo_level"),
                        a.opt_str("temporal_bucket").as_deref(),
                        a.i64("limit").min(500),
                        a.i64("offset"),
                        "value",
                        &a.str("metric"),
                        &a.str("currency"),
                    )
                    .await
                    .map_err(|x| x.message())?
                }
                other => return Err(format!("Unknown tool: {other}")),
            };
            q::translate_rows(db, &cat, v, lang.as_deref()).await.map_err(e)
        })
    }

    /// record://{rec_uuid}: a disaster record with all its effects.
    fn read_resource<'a>(&'a self, uri: &'a str) -> BoxFuture<'a, Result<Option<Value>, String>> {
        Box::pin(async move {
            let Some(id) = template_var("record://{rec_uuid}", uri) else { return Ok(None) };
            let r = q::get_record(&self.0.db, &id).await.map_err(|e| e.0)?;
            Ok(Some(r.map(Value::Object).unwrap_or(Value::Null)))
        })
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    run(INFO, |core| {
        let mcp = mcp_server(&core, include_str!("../mcp.json"), Arc::new(DmgTools(core.clone())));
        let geo = core.settings.get("DMG_GEO_URL").unwrap_or_else(|| "http://127.0.0.1:9004".into());
        Ok(AppParts {
            api: api(core.clone()).merge(ogc_api(&core)),
            core,
            openapi: OPENAPI,
            mcp,
            peers: Peers { required: vec![("geography", Some(geo))], optional: vec![] },
            ui_dir: None,
        })
    })
    .await
}
