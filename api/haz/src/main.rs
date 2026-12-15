// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Hazards service (dix-haz, port 9006): REST API /haz/v1 - hazardous events, each with a
// HIP (a type, cluster or specific hazard; at least the type), a start (the year at least) and an
// optional end, a source (required), a description, a severity (yellow, orange, red; optional), the
// affected countries and an optional spatial footprint (haz.footprints). Listing, GeoJSON for the map
// and reading are open like any read; create / edit / delete need haz:write. GDACS events are
// imported by the Python command dix-haz-gdacs (an event edited here is no longer overwritten by
// it). MCP at /mcp (read-only tools).

mod queries;
mod repos;

use std::sync::Arc;

use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use chrono::NaiveDate;
use dix_common::app::{AppParts, Core, Peers, ServiceInfo, mcp_server, run};
use dix_common::auth::Caller;
use dix_common::mcp::{Args, ToolResult, Tools};
use dix_common::ogc::{self, Collection, Ogc};
use dix_common::web::{ApiError, ApiResult, Q, body, invalid_input, ok};
use futures::StreamExt;
use futures::future::BoxFuture;
use serde_json::{Map, Value, json};

use queries as q;

const INFO: ServiceInfo = ServiceInfo {
    key: "haz",
    title: "Hazards",
    prefix: "/haz/v1",
    version: "0.1.0",
    description: "Hazardous events: their hazard (UNDRR-ISC HIPs), period, source, severity, affected countries and \
spatial footprint. GDACS events are imported; others are entered by hand.",
    mcp_service: "hazards",
    instructions: "DIX Hazards: hazardous events (earthquakes, cyclones, floods... from GDACS, and events entered by hand), \
each with a HIP (hazard type, cluster or specific hazard; hip_id from the Damages service's search_hips), \
a period (date_from / date_to; an event may give only its year), a source, a severity (yellow, orange, red), \
the affected countries (ISO3) and, for some, a spatial footprint. Use list_hazard_events with reg_id, \
country, hip_id, dates or severity, then get_hazard_event for one. Results are compact JSON without \
geometries; a long list is cut with a `truncated` note.",
    port_key: "HAZ_PORT",
    default_port: 9006,
};

type S = State<Arc<Core>>;

const SEVERITIES: [&str; 3] = ["yellow", "orange", "red"];

fn catalogue(c: &Core) -> String {
    c.settings.get("HIPS_CATALOGUE").unwrap_or_else(|| "hips2.1.0".into())
}

fn problem(field: &str, msg: &str, input: &Value) -> Value {
    json!({"type": "value_error", "loc": ["body", field], "msg": msg, "input": input})
}

fn iso_date(v: Option<String>, name: &str) -> ApiResult<Option<String>> {
    match v.filter(|d| !d.trim().is_empty()) {
        None => Ok(None),
        Some(d) => NaiveDate::parse_from_str(d.trim(), "%Y-%m-%d")
            .map(|x| Some(x.to_string()))
            .map_err(|_| ApiError::bad_request(format!("{name} must be a date YYYY-MM-DD"))),
    }
}

fn filters(qs: &mut Q) -> ApiResult<q::Filters> {
    let f = q::Filters {
        reg_id: qs.opt_str("reg_id"),
        country: qs.opt_str("country"),
        hip_id: qs.opt_str("hip_id"),
        date_from: qs.opt_str("date_from"),
        date_to: qs.opt_str("date_to"),
        severity: qs.opt_str("severity"),
        source: qs.opt_str("source"),
        text: qs.opt_str("q"),
        footprint: Some(qs.choice("footprint", "any", &["any", "with", "without"])),
        footprint_or_manual: qs.bool("footprint_or_manual", false),
    };
    Ok(q::Filters { date_from: iso_date(f.date_from.clone(), "date_from")?, date_to: iso_date(f.date_to.clone(), "date_to")?, ..f })
}

fn lang(qs: &mut Q) -> String {
    qs.opt_str("lang").filter(|l| !l.is_empty()).unwrap_or_else(|| "en".into())
}

/// Events, newest first (no geometry).
async fn list_events(State(c): S, mut qs: Q) -> ApiResult<Response> {
    let f = filters(&mut qs)?;
    let lang = lang(&mut qs);
    let limit = qs.int("limit", 100, Some(1), Some(1000));
    let offset = qs.int("offset", 0, Some(0), None);
    qs.finish()?;
    ok(q::list_events(&c.db, &f, &lang, limit, offset, None).await?)
}

/// The same events as a GeoJSON FeatureCollection, with their footprints (null when they have none).
async fn events_geojson(State(c): S, mut qs: Q) -> ApiResult<Response> {
    let f = filters(&mut qs)?;
    let lang = lang(&mut qs);
    let limit = qs.int("limit", 500, Some(1), Some(5000));
    let offset = qs.int("offset", 0, Some(0), None);
    let simplify = qs.float("simplify", 0.0, Some(0.0), Some(1.0));
    qs.finish()?;
    let mut out = q::list_events(&c.db, &f, &lang, limit, offset, Some(simplify)).await?;
    let features: Vec<Value> = out["events"]
        .as_array_mut()
        .map(std::mem::take)
        .unwrap_or_default()
        .into_iter()
        .map(|mut e| {
            let geometry = e.as_object_mut().and_then(|o| o.remove("geometry")).unwrap_or(Value::Null);
            json!({"type": "Feature", "id": e["event_id"], "geometry": geometry, "properties": e})
        })
        .collect();
    ok(json!({"type": "FeatureCollection", "numberMatched": out["total"], "numberReturned": features.len(), "features": features}))
}

async fn get_event(State(c): S, Path(id): Path<String>, mut qs: Q) -> ApiResult<Response> {
    let lang = lang(&mut qs);
    let geometry = qs.bool("geometry", true);
    qs.finish()?;
    match q::get_event(&c.db, &id, &lang, geometry).await? {
        Some(r) => ok(r),
        None => Err(ApiError::not_found(format!("Event '{id}' not found"))),
    }
}

async fn sources(State(c): S) -> ApiResult<Response> {
    ok(q::sources(&c.db).await?)
}

/// An optional whole number field (absent or null: None).
fn opt_int(b: &Map<String, Value>, k: &str, lo: i64, hi: i64, problems: &mut Vec<Value>) -> Option<i64> {
    match b.get(k) {
        None | Some(Value::Null) => None,
        Some(v) => match v.as_i64().filter(|n| (lo..=hi).contains(n)) {
            Some(n) => Some(n),
            None => {
                problems.push(problem(k, &format!("must be a whole number from {lo} to {hi}"), v));
                None
            }
        },
    }
}

fn opt_text(b: &Map<String, Value>, k: &str, max: usize, problems: &mut Vec<Value>) -> Option<String> {
    match b.get(k) {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s.chars().count() <= max => Some(s.trim().to_string()).filter(|s| !s.is_empty()),
        Some(v) => {
            problems.push(problem(k, &format!("must be text of at most {max} characters"), v));
            None
        }
    }
}

/// First and last day a (year, month, day) period covers; None when the day does not exist.
fn period(y: i64, m: Option<i64>, d: Option<i64>) -> Option<(NaiveDate, NaiveDate)> {
    let y = y as i32;
    match (m, d) {
        (Some(m), Some(d)) => NaiveDate::from_ymd_opt(y, m as u32, d as u32).map(|x| (x, x)),
        (Some(m), None) => {
            let first = NaiveDate::from_ymd_opt(y, m as u32, 1)?;
            let next = if m == 12 { NaiveDate::from_ymd_opt(y + 1, 1, 1)? } else { NaiveDate::from_ymd_opt(y, m as u32 + 1, 1)? };
            Some((first, next.pred_opt()?))
        }
        _ => Some((NaiveDate::from_ymd_opt(y, 1, 1)?, NaiveDate::from_ymd_opt(y, 12, 31)?)),
    }
}

/// The body of a create / replace, checked: every problem at once, as a 422 like the other services.
async fn clean_event(c: &Core, b: &Map<String, Value>) -> ApiResult<q::EventIn> {
    let mut problems = vec![];
    let hip_id = match b.get("hip_id") {
        Some(Value::String(h)) if !h.trim().is_empty() => {
            let h = h.trim().to_string();
            if !q::hip_exists(&c.db, &catalogue(c), &h).await? {
                problems.push(problem("hip_id", "unknown HIP (a hazard type, cluster or specific hazard of the catalogue)", &json!(h)));
            }
            h
        }
        v => {
            problems.push(problem("hip_id", "required: the hazard type, cluster or specific hazard (HIP id)", v.unwrap_or(&Value::Null)));
            String::new()
        }
    };
    let start_year = opt_int(b, "start_year", 1, 9999, &mut problems);
    if start_year.is_none() && !problems.iter().any(|p| p["loc"][1] == "start_year") {
        problems.push(problem("start_year", "required: the year the event started", &Value::Null));
    }
    let start = [start_year, opt_int(b, "start_month", 1, 12, &mut problems), opt_int(b, "start_day", 1, 31, &mut problems)];
    let end = [opt_int(b, "end_year", 1, 9999, &mut problems), opt_int(b, "end_month", 1, 12, &mut problems), opt_int(b, "end_day", 1, 31, &mut problems)];
    for (p, label) in [(&start, "start"), (&end, "end")] {
        if p[2].is_some() && p[1].is_none() {
            problems.push(problem(&format!("{label}_day"), "a day needs its month", &json!(p[2])));
        }
        if p[1].is_some() && p[0].is_none() {
            problems.push(problem(&format!("{label}_month"), "a month needs its year", &json!(p[1])));
        }
    }
    let starts = start[0].and_then(|y| period(y, start[1], start[2]));
    let ends = end[0].and_then(|y| period(y, end[1], end[2]));
    if start[0].is_some() && starts.is_none() {
        problems.push(problem("start_day", "this day does not exist in that month", &json!(start[2])));
    }
    if end[0].is_some() && ends.is_none() {
        problems.push(problem("end_day", "this day does not exist in that month", &json!(end[2])));
    }
    if let (Some((first, _)), Some((_, last))) = (starts, ends) {
        if last < first {
            problems.push(problem("end_year", "the end is before the start", &json!(end[0])));
        }
    }
    let source = opt_text(b, "source", 300, &mut problems);
    if source.is_none() && !problems.iter().any(|p| p["loc"][1] == "source") {
        problems.push(problem("source", "required: where the event's information comes from", b.get("source").unwrap_or(&Value::Null)));
    }
    let severity = match b.get("severity") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s.trim().is_empty() => None,
        Some(Value::String(s)) if SEVERITIES.contains(&s.trim().to_lowercase().as_str()) => Some(s.trim().to_lowercase()),
        Some(v) => {
            problems.push(problem("severity", "must be yellow, orange or red", v));
            None
        }
    };
    let mut countries: Vec<String> = vec![];
    match b.get("countries") {
        None | Some(Value::Null) => {}
        Some(Value::Array(a)) if a.len() <= 300 => {
            for v in a {
                match v.as_str().map(str::trim).filter(|s| s.len() == 3 && s.chars().all(|c| c.is_ascii_alphabetic())) {
                    Some(s) if !countries.contains(&s.to_uppercase()) => countries.push(s.to_uppercase()),
                    Some(_) => {}
                    None => problems.push(problem("countries", "each country is an ISO 3166 alpha-3 code (COL, PER...)", v)),
                }
            }
        }
        Some(v) => problems.push(problem("countries", "must be a list of ISO 3166 alpha-3 codes", v)),
    }
    let footprint = match b.get("footprint") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(v) => match q::as_geometry(v) {
            Some(g) => Some(Some(g)),
            None => {
                problems.push(problem("footprint", "must be a GeoJSON geometry, Feature or FeatureCollection (longitude / latitude)", &json!("...")));
                None
            }
        },
    };
    let e = q::EventIn {
        hip_id,
        start,
        end,
        source: source.unwrap_or_default(),
        name: opt_text(b, "name", 300, &mut problems),
        description: opt_text(b, "description", 20_000, &mut problems),
        severity,
        countries,
        footprint,
        footprint_source: opt_text(b, "footprint_source", 200, &mut problems),
    };
    if problems.is_empty() { Ok(e) } else { Err(ApiError::unprocessable(problems)) }
}

/// Who made a change: the caller, without a user token's session generation ("user:12:3" -> "user:12").
fn author(caller: &Caller) -> String {
    let s = &caller.subject;
    match s.strip_prefix("user:").and_then(|r| r.split(':').next()) {
        Some(id) => format!("user:{id}"),
        None => s.clone(),
    }
}

async fn save(c: &Core, id: &str, e: &q::EventIn, by: &str, create: bool) -> ApiResult<Option<()>> {
    q::save_event(&c.db, id, e, by, create).await.map_err(|err| match err {
        q::WriteError::Footprint(m) => ApiError::unprocessable(vec![problem("footprint", &m, &json!("..."))]),
        q::WriteError::Db(e) if e.is_foreign_key_violation() => ApiError::unprocessable(vec![problem("hip_id", "unknown HIP", &json!(null))]),
        q::WriteError::Db(e) => invalid_input("invalid event", e),
    })
}

async fn created_event(c: &Core, id: &str) -> ApiResult<Value> {
    Ok(q::get_event(&c.db, id, "en", true).await?.map(Value::Object).unwrap_or(Value::Null))
}

/// A new event (haz:write); its id is made here (haz_ + 10 hex).
async fn create_event(State(c): S, caller: Caller, raw: Bytes) -> ApiResult<Response> {
    caller.require("haz:write")?;
    let b: Map<String, Value> = body(&raw)?;
    let e = clean_event(&c, &b).await?;
    let id = format!("haz_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
    save(&c, &id, &e, &author(&caller), true).await?;
    Ok((StatusCode::CREATED, axum::Json(created_event(&c, &id).await?)).into_response())
}

/// Replaces an event's fields (haz:write). "footprint": absent keeps it, null removes it.
async fn update_event(State(c): S, caller: Caller, Path(id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    caller.require("haz:write")?;
    let b: Map<String, Value> = body(&raw)?;
    if !q::exists(&c.db, &id).await? {
        return Err(ApiError::not_found(format!("Event '{id}' not found")));
    }
    let e = clean_event(&c, &b).await?;
    match save(&c, &id, &e, &author(&caller), false).await? {
        Some(()) => ok(created_event(&c, &id).await?),
        None => Err(ApiError::not_found(format!("Event '{id}' not found"))),
    }
}

async fn delete_event(State(c): S, caller: Caller, Path(id): Path<String>) -> ApiResult<Response> {
    caller.require("haz:write")?;
    if q::delete_event(&c.db, &id).await? { ok(json!({"deleted": id})) } else { Err(ApiError::not_found(format!("Event '{id}' not found"))) }
}

// ----------------------------------------------------------------- repositories

/// The external repositories this service can search and import from.
async fn list_repositories() -> ApiResult<Response> {
    ok(repos::REPOS
        .iter()
        .map(|r| json!({"id": r.id, "name": r.name, "source": r.source, "url": r.url, "description": r.description,
                        "types": r.types.iter().map(|(code, label)| json!({"code": code, "label": label})).collect::<Vec<_>>()}))
        .collect::<Vec<_>>())
}

fn repository(id: &str) -> ApiResult<&'static repos::Repo> {
    repos::repo(id).ok_or_else(|| ApiError::not_found(format!("Repository '{id}' not found (gdacs, usgs, eonet)")))
}

/// Records found: without countries (USGS, EONET) they get the DIX regions their footprint touches.
async fn with_countries(c: &Core, events: &mut [Value]) -> ApiResult<()> {
    let missing: Vec<usize> = (0..events.len()).filter(|&i| events[i].get("countries").is_none()).collect();
    let texts = missing.iter().map(|&i| events[i].get("footprint").map(|g| g.to_string()).unwrap_or_default()).collect();
    for (i, countries) in missing.into_iter().zip(q::countries_of(&c.db, texts).await?) {
        events[i]["countries"] = json!(countries);
    }
    Ok(())
}

/// A live search of a repository (haz:write: it calls the repository): the records as candidate events,
/// each marked new, imported or edited (stored and changed here). Nothing is stored.
async fn search_repository(State(c): S, caller: Caller, Path(id): Path<String>, mut qs: Q) -> ApiResult<Response> {
    caller.require("haz:write")?;
    let r = repository(&id)?;
    let reg_id = qs.opt_str("reg_id").filter(|s| !s.trim().is_empty());
    let today = chrono::Utc::now().date_naive();
    let date_to = iso_date(qs.opt_str("date_to"), "date_to")?.and_then(|d| NaiveDate::parse_from_str(&d, "%Y-%m-%d").ok()).unwrap_or(today);
    let date_from = iso_date(qs.opt_str("date_from"), "date_from")?
        .and_then(|d| NaiveDate::parse_from_str(&d, "%Y-%m-%d").ok())
        .unwrap_or(date_to - chrono::Duration::days(365));
    let types: Vec<String> = qs.opt_str("types").unwrap_or_default().split(',').map(str::trim).filter(|t| !t.is_empty()).map(str::to_string).collect();
    let severities: Vec<String> = qs.opt_str("severity").unwrap_or_default().split(',').map(|t| t.trim().to_lowercase()).filter(|t| !t.is_empty()).collect();
    let min_magnitude = qs.float("min_magnitude", 5.0, Some(0.0), Some(10.0));
    let limit = qs.int("limit", 100, Some(1), Some(500)) as usize;
    qs.finish()?;
    if date_from > date_to {
        return Err(ApiError::bad_request("date_from is after date_to"));
    }
    if let Some(bad) = types.iter().find(|t| !r.types.iter().any(|(code, _)| code == &t.as_str())) {
        return Err(ApiError::bad_request(format!("{} has no type '{bad}'", r.name)));
    }
    if let Some(bad) = severities.iter().find(|s| !SEVERITIES.contains(&s.as_str())) {
        return Err(ApiError::bad_request(format!("unknown severity '{bad}' (yellow, orange, red)")));
    }
    let region = match &reg_id {
        Some(reg) => Some(q::region_box(&c.db, reg).await?.ok_or_else(|| ApiError::not_found(format!("Region '{reg}' has no country geometry")))?),
        None => None,
    };
    let iso = region.as_ref().map(|x| x.0.clone());
    let search = repos::Search { types, date_from, date_to, region, severities, min_magnitude, limit };
    let mut events = repos::search(&c.http, r.id, &search).await.map_err(|e| ApiError::new(StatusCode::BAD_GATEWAY, format!("{}: {e}", r.name)))?;
    with_countries(&c, &mut events).await?;
    // a region's box also holds its neighbours: keep what touches the region, or no DIX country at all (at sea)
    if let Some(iso) = &iso {
        events.retain(|e| e["countries"].as_array().is_some_and(|a| a.is_empty() || a.iter().any(|x| x == iso)));
    }
    let known = q::known(&c.db, events.iter().filter_map(|e| e["event_id"].as_str().map(str::to_string)).collect()).await?;
    for e in &mut events {
        e["stored"] = known.get(e["event_id"].as_str().unwrap_or_default()).cloned().unwrap_or(json!("new"));
        if let Some(o) = e.as_object_mut() {
            o.remove("data");
            o.remove("geometry_url");
            // GDACS lists give the centre; the footprint polygons are read on import
            if !o.contains_key("footprint") {
                if let (Some(x), Some(y)) = (o.get("lon").and_then(Value::as_f64), o.get("lat").and_then(Value::as_f64)) {
                    o.insert("footprint".into(), json!({"type": "Point", "coordinates": [x, y]}));
                }
            }
        }
    }
    ok(json!({"repository": r.id, "name": r.name, "date_from": date_from.to_string(), "date_to": date_to.to_string(),
              "total": events.len(), "limit": limit, "events": events}))
}

/// Imports records of a repository (haz:write) by their event ids, as a search gave them: each is read
/// again from the repository with its footprint and stored; an event edited here is kept as it is.
async fn import_repository(State(c): S, caller: Caller, Path(id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    caller.require("haz:write")?;
    let r = repository(&id)?;
    let b: Map<String, Value> = body(&raw)?;
    let ids: Vec<String> = match b.get("event_ids").and_then(Value::as_array) {
        Some(a) if !a.is_empty() && a.len() <= 100 => a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect(),
        _ => return Err(ApiError::unprocessable(vec![problem("event_ids", "a list of 1 to 100 event ids from a search", b.get("event_ids").unwrap_or(&Value::Null))])),
    };
    if let Some(bad) = ids.iter().find(|i| !i.starts_with(&format!("{}:", r.id))) {
        return Err(ApiError::unprocessable(vec![problem("event_ids", &format!("not an event of {}", r.name), &json!(bad))]));
    }
    let by = author(&caller);
    let fetched: Vec<(String, Result<Option<Value>, String>)> = futures::stream::iter(ids)
        .map(|i| {
            let http = c.http.clone();
            async move {
                let got = repos::fetch(&http, &i).await;
                (i, got)
            }
        })
        .buffered(4)
        .collect()
        .await;
    let mut found: Vec<Value> = vec![];
    let mut results: Vec<Value> = vec![];
    for (i, got) in fetched {
        match got {
            Ok(Some(e)) => found.push(e),
            Ok(None) => results.push(json!({"event_id": i, "status": "not_found"})),
            Err(m) => results.push(json!({"event_id": i, "status": "error", "message": m})),
        }
    }
    with_countries(&c, &mut found).await?;
    for e in &found {
        let status = match q::import_event(&c.db, e, &by).await {
            Ok(s) => json!({"event_id": e["event_id"], "status": s, "footprint": e.get("footprint").and_then(|g| g["type"].as_str())}),
            Err(err) => json!({"event_id": e["event_id"], "status": "error", "message": err.0}),
        };
        results.push(status);
    }
    let count = |s: &str| results.iter().filter(|x| x["status"] == s).count();
    ok(json!({"repository": r.id, "imported": count("imported"), "updated": count("updated"), "kept": count("kept"),
              "not_found": count("not_found"), "errors": count("error"), "results": results}))
}

fn api(core: Arc<Core>) -> Router {
    let p = INFO.prefix;
    Router::new()
        .route(&format!("{p}/events"), get(list_events).post(create_event))
        .route(&format!("{p}/events.geojson"), get(events_geojson))
        .route(&format!("{p}/events/{{event_id}}"), get(get_event).put(update_event).delete(delete_event))
        .route(&format!("{p}/sources"), get(sources))
        .route(&format!("{p}/repositories"), get(list_repositories))
        .route(&format!("{p}/repositories/{{repo}}/events"), get(search_repository))
        .route(&format!("{p}/repositories/{{repo}}/import"), axum::routing::post(import_repository))
        .with_state(core)
}

/// OGC API Features: the `hazevents` collection (events that have a footprint), as Geography served
/// it before migration 026 (same collection id and property names).
fn ogc_api(core: &Core) -> Router {
    let fields = [
        ("event_id", "e.event_id"),
        ("name", "e.name"),
        ("hip_id", "e.hip_id"),
        ("source", "e.source"),
        ("severity", "e.severity"),
        ("event_type", "e.event_type"),
        ("iso_code", "e.iso3"),
    ];
    let hazevents = Collection {
        id: "hazevents".into(),
        title: "Hazardous Events".into(),
        description: "Footprints of hazardous events (GDACS earthquakes, cyclones, floods... and events entered by hand)".into(),
        from_sql: "FROM haz.footprints gg JOIN haz.events e ON e.event_id = gg.event_id".into(),
        where_sql: "true".into(),
        select_sql: "e.event_id, e.name, e.hip_id, e.source, e.severity, e.event_type, e.iso3 AS iso_code, e.countries,
                     e.regions, e.date_from, e.date_to, e.start_year, e.end_year"
            .into(),
        id_columns: vec!["e.event_id".into()],
        region_sql: "%s = ANY(e.regions)".into(),
        fields: fields.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect(),
        order_by: "e.date_from DESC, e.event_id".into(),
        filters: vec![],
        date_expr: Some("e.date_from".into()),
        year_range: None,
        rows: None,
        // events entered by hand may give only their years
        time_sql: Some(
            "json_build_object('interval', json_build_array(
                COALESCE(e.date_from::text, e.start_year || '-01-01'),
                COALESCE(e.date_to::text, e.end_year || '-12-31', e.date_from::text, e.start_year || '-12-31')))"
                .into(),
        ),
    };
    ogc::router(
        INFO.prefix,
        Arc::new(Ogc {
            collections: vec![hazevents],
            title: "dix Hazards - OGC API Features".into(),
            description: "Footprints of hazardous events by region.".into(),
            default_reg_id: core.settings.default_reg_id.clone(),
            db: core.db.clone(),
        }),
    )
}

// ----------------------------------------------------------------- MCP

struct HazTools(Arc<Core>);

const MCP_DROP: [&str; 6] = ["created_by", "updated_by", "created", "updated", "url", "source_id"];

fn compact(mut v: Value) -> Value {
    if let Some(o) = v.as_object_mut() {
        o.retain(|k, x| !x.is_null() && !MCP_DROP.contains(&k.as_str()) && x != &json!([]));
        // GDACS descriptions are HTML: the text is enough
        if let Some(Value::String(d)) = o.get_mut("description") {
            *d = strip_tags(d);
        }
    }
    v
}

fn strip_tags(s: &str) -> String {
    let mut out = String::new();
    let mut tag = false;
    for ch in s.chars() {
        match ch {
            '<' => tag = true,
            '>' if tag => tag = false,
            c if !tag => out.push(c),
            _ => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

impl Tools for HazTools {
    fn call<'a>(&'a self, name: &'a str, a: Args) -> BoxFuture<'a, ToolResult> {
        Box::pin(async move {
            let db = &self.0.db;
            let lang = a.opt_str("lang").unwrap_or_else(|| "en".into());
            match name {
                "list_hazard_events" => {
                    let f = q::Filters {
                        reg_id: a.regions("reg_id"),
                        country: a.regions("country"),
                        hip_id: a.opt_str("hip_id"),
                        date_from: iso_date(a.opt_str("date_from"), "date_from").map_err(|e| e.detail.as_str().unwrap_or_default().to_string())?,
                        date_to: iso_date(a.opt_str("date_to"), "date_to").map_err(|e| e.detail.as_str().unwrap_or_default().to_string())?,
                        severity: a.opt_str("severity"),
                        text: a.opt_str("query"),
                        ..Default::default()
                    };
                    let mut out = q::list_events(db, &f, &lang, a.i64("limit").clamp(1, 200), a.i64("offset").max(0), None).await.map_err(|e| e.0)?;
                    if let Some(evs) = out["events"].as_array_mut() {
                        for e in evs.iter_mut() {
                            *e = compact(e.take());
                            if let Some(o) = e.as_object_mut() {
                                o.remove("description");
                            }
                        }
                    }
                    Ok(out)
                }
                "get_hazard_event" => match q::get_event(db, &a.str("event_id"), &lang, false).await.map_err(|e| e.0)? {
                    Some(r) => {
                        let mut v = compact(Value::Object(r));
                        if let Some(o) = v.as_object_mut() {
                            o.remove("data");
                        }
                        Ok(v)
                    }
                    None => Ok(json!({"error": format!("Event '{}' not found", a.str("event_id"))})),
                },
                other => Err(format!("Unknown tool: {other}")),
            }
        })
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    run(INFO, |core| {
        let mcp = mcp_server(&core, include_str!("../mcp.json"), Arc::new(HazTools(core.clone())));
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

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Datelike;

    #[test]
    fn periods_cover_their_days() {
        let d = |y, m, d| NaiveDate::from_ymd_opt(y, m, d).unwrap();
        assert_eq!(period(2024, Some(2), None), Some((d(2024, 2, 1), d(2024, 2, 29))));
        assert_eq!(period(2023, Some(12), None), Some((d(2023, 12, 1), d(2023, 12, 31))));
        assert_eq!(period(2020, None, None), Some((d(2020, 1, 1), d(2020, 12, 31))));
        assert_eq!(period(2023, Some(2), Some(29)), None);
        assert_eq!(period(2023, Some(5), Some(7)).unwrap().0.day(), 7);
    }

    #[test]
    fn tags_are_stripped() {
        assert_eq!(strip_tags("<p>Green  alert<br/> for <b>EQ</b></p>"), "Green alert for EQ");
    }
}
