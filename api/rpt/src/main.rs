// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Reports service (dix-rpt, port 9003; every peer optional): REST API /rpt/v1 - report
// authoring (reports, sections, queries, results, scenarios, citations, automatic sync), result data
// recomputed from Damages, scenario run / integrate, exports (json, markdown, html, csv) and import,
// formula functions, calculators, analytics runs, AI drafts (the section-drafting agent, reviewed
// before use), the dashboard's analytics assistant and search over the retrieval index. Writes need
// rpt:write. MCP at /mcp.

mod ai;
mod analytics;
mod exports;
mod formula_eval;
mod formulas;
mod models;
mod peers;
mod periods;
mod queries;
mod results;
mod scenarios;
mod search;

use std::sync::{Arc, LazyLock};

use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{get, post, put};
use dix_common::app::{AppParts, Core, Peers as AppPeers, ServiceInfo, mcp_server, run};
use dix_common::auth::Caller;
use dix_common::mcp::{Args, ToolResult, Tools, template_var};
use dix_common::sql::regions_of;
use dix_common::schema::Schemas;
use dix_common::web::{ApiError, ApiResult, Q, body, ok};
use futures::future::BoxFuture;
use serde_json::{Map, Value, json};

use peers::Peers;
use queries as q;

const INFO: ServiceInfo = ServiceInfo {
    key: "rpt",
    title: "Reports",
    prefix: "/rpt/v1",
    version: "0.1.0",
    description: "Reports, formulas, calculators, advanced analytics and AI drafts over Geography, Reference and Damages.",
    mcp_service: "reports",
    instructions: "DIX Reports: disaster-impact reports, formula functions, calculators and analytics methods over the \
Damages, Reference and Geography data. Use list_analysis_methods then run_analysis for statistics such as \
trends or Sendai A-1/B-1 rates; evaluate_function / run_calculator for formula-based estimates; \
search_reports to find report text, references and functions; report_markdown for a report with its \
results computed now; result_data and run_scenario for one result or scenario. Results are compact \
JSON; a field with no value is left out, and a long list is cut with a `truncated` note.",
    port_key: "RPT_PORT",
    default_port: 9003,
};

const OPENAPI: &str = include_str!("../openapi.json");
pub static SCHEMAS: LazyLock<Schemas> = LazyLock::new(|| Schemas::new(OPENAPI));

/// Python's truthiness of a JSON value.
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::Object(m) => !m.is_empty(),
    }
}

type S = State<Arc<Core>>;

fn write(caller: &Caller) -> ApiResult<()> {
    caller.require("rpt:write")
}

/// Administrators ("*" or rpt:admin): any report, and the functions and calculators.
fn admin(caller: &Caller) -> ApiResult<()> {
    caller.require("rpt:admin")
}

/// Only its owner (or an administrator) changes a report or anything in it.
async fn owned(c: &Core, caller: &Caller, table: &str, value: &str) -> ApiResult<()> {
    write(caller)?;
    if caller.allows("rpt:admin") {
        return Ok(());
    }
    let rep_id = if table == "reports" { Some(value.to_string()) } else { q::report_of(&c.db, table, value).await? };
    let Some(rep_id) = rep_id else { return Ok(()) }; // not found: the handler answers 404
    match q::report_owner(&c.db, &rep_id).await? {
        Some(Some(o)) if o == caller.subject => Ok(()),
        Some(_) => Err(ApiError::forbidden("Only the report's owner or an administrator can change it".to_string())),
        None => Ok(()),
    }
}

// ------------------------------------------------------------ error mapping (_call)

fn scen_err(e: scenarios::ScenarioError) -> ApiError {
    use scenarios::ScenarioError::*;
    match e {
        Bad(m) => ApiError::bad_request(m),
        NotFound(m) => ApiError::not_found(m),
        Db(e) => e.into(),
        Peer(e) => ApiError::new(StatusCode::BAD_GATEWAY, e.0),
    }
}

fn fn_err(e: formulas::FnError) -> ApiError {
    match e {
        formulas::FnError::Formula(f) => ApiError::bad_request(f.clean()),
        formulas::FnError::Db(e) => e.into(),
    }
}

fn ai_err(e: ai::AiError) -> ApiError {
    match e {
        ai::AiError::Bad(m) => ApiError::bad_request(m),
        ai::AiError::NotFound(m) => ApiError::not_found(m),
        ai::AiError::Peer(m) => ApiError::new(StatusCode::BAD_GATEWAY, m),
        ai::AiError::Provider(m) => {
            tracing::error!("AI provider: {m}");
            ApiError::internal()
        }
        ai::AiError::Db(e) => e.into(),
    }
}

/// A published report is read-only but for its header: 409 until it is set back to Draft.
async fn unlocked(c: &Core, caller: &Caller, table: &str, value: &str) -> ApiResult<()> {
    owned(c, caller, table, value).await?;
    if q::is_published(&c.db, table, value).await? {
        return Err(ApiError::conflict("The report is published: set its status back to Draft to change it"));
    }
    Ok(())
}

async fn need(c: &Core, table: &str, key: &str, value: &str, label: &str) -> ApiResult<()> {
    if !q::exists(&c.db, table, key, value).await? {
        return Err(ApiError::not_found(format!("{label} '{value}' not found")));
    }
    Ok(())
}

async fn new_id(c: &Core, table: &str, key: &str, given: Option<&str>, prefix: &str) -> ApiResult<String> {
    match given.filter(|g| !g.is_empty()) {
        Some(g) if q::exists(&c.db, table, key, g).await? => Err(ApiError::conflict(format!("Id '{g}' already exists"))),
        Some(g) => Ok(g.to_string()),
        None => Ok(q::gen_id(prefix)),
    }
}

fn obj(v: &Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

fn s(v: &Value, k: &str) -> Option<String> {
    v.get(k).and_then(Value::as_str).filter(|x| !x.is_empty()).map(str::to_string)
}

fn invalid(problems: Vec<Value>) -> ApiResult<()> {
    if problems.is_empty() { Ok(()) } else { Err(ApiError::unprocessable(problems)) }
}

fn peers_of(c: &Core, h: &HeaderMap) -> Peers {
    Peers::new(c, Some(h))
}

// ---------------------------------------------------------------- reports

async fn list_reports(State(c): S, mut qs: Q) -> ApiResult<Response> {
    let reg = qs.opt_str("reg_id").filter(|r| !r.is_empty()).unwrap_or_else(|| c.settings.default_reg_id.clone());
    qs.finish()?;
    ok(q::list_reports(&c.db, &reg).await?)
}

/// Public (no token, `<prefix>/public`): the published reports of the region(s), "COL" or "ETH,KEN".
async fn public_reports(State(c): S, mut qs: Q) -> ApiResult<Response> {
    let reg = qs.opt_str("reg_id").filter(|r| !r.is_empty()).unwrap_or_else(|| c.settings.default_reg_id.clone());
    qs.finish()?;
    let regions: Vec<String> = reg.split(',').map(|r| r.trim().to_string()).filter(|r| !r.is_empty()).collect();
    ok(q::list_published(&c.db, &regions).await?)
}

/// The stored page may hold anything an editor's browser sent: it is shown sandboxed (its own
/// origin: no access to the dashboard's storage or token), with no script or outside request
/// except images.
const PUBLISHED_CSP: &str = "sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; img-src data: https:; style-src 'unsafe-inline'; font-src data:";

/// Public: a published report's page, as stored when it was published (graphs and maps as images);
/// a published report with no stored page yet is built now (texts, figures and tables, results
/// recomputed). Any other report is "not found", as if it did not exist.
async fn public_report_page(State(c): S, h: HeaderMap, Path(id): Path<String>) -> ApiResult<Response> {
    let missing = || ApiError::not_found(format!("Report '{id}' not found"));
    let html = match q::published_page(&c.db, &id).await? {
        None => return Err(missing()),
        Some(Some(html)) => html,
        Some(None) => match exports::collect(&c, &peers_of(&c, &h), &id).await? {
            Some(rep) => exports::to_html(&rep),
            None => return Err(missing()),
        },
    };
    Ok((
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CONTENT_SECURITY_POLICY, PUBLISHED_CSP),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        html,
    )
        .into_response())
}

/// {"html": "<!DOCTYPE html>..."}: the report as its readers see it, graphs and maps as images (made
/// by the dashboard), stored and shown to anyone; status becomes Published.
async fn publish_report(State(c): S, caller: Caller, Path(id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    owned(&c, &caller, "reports", &id).await?;
    need(&c, "reports", "rep_id", &id, "Report").await?;
    let b: Value = body(&raw)?;
    let html = b.get("html").and_then(Value::as_str).unwrap_or("");
    if !html.trim_start().to_ascii_lowercase().starts_with("<!doctype html") {
        return Err(ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, "html must be a whole page (<!DOCTYPE html>...)".to_string()));
    }
    q::publish(&c.db, &id, html, &caller.subject).await?;
    ok(json!({"published": id, "bytes": html.len()}))
}

/// Back to a draft: the public page is removed.
async fn unpublish_report(State(c): S, caller: Caller, Path(id): Path<String>) -> ApiResult<Response> {
    owned(&c, &caller, "reports", &id).await?;
    need(&c, "reports", "rep_id", &id, "Report").await?;
    q::unpublish(&c.db, &id).await?;
    ok(json!({"unpublished": id}))
}

async fn get_report(State(c): S, Path(id): Path<String>) -> ApiResult<Response> {
    match q::get_report(&c.db, &id).await? {
        Some(r) => ok(r),
        None => Err(ApiError::not_found(format!("Report '{id}' not found"))),
    }
}

/// A body checked against its schema plus the model validators (run on the body as sent, as
/// pydantic does), every problem in one 422.
fn checked(name: &str, raw: &[u8], extra: impl Fn(&Value) -> Vec<Value>) -> ApiResult<Value> {
    let sent: Value = body(raw)?;
    let more = if sent.is_object() { extra(&sent) } else { vec![] };
    match SCHEMAS.body(name, raw) {
        Ok(b) => {
            invalid(more)?;
            Ok(b)
        }
        Err(mut e) => {
            if let Some(list) = e.detail.as_array_mut() {
                // a model validator runs only when the model's own fields are valid
                let inside = |extra: &Value| {
                    let at = extra["loc"].as_array().cloned().unwrap_or_default();
                    list.iter().any(|p| p["loc"].as_array().is_some_and(|l| l.len() >= at.len() && l[..at.len()] == at[..]))
                };
                let keep: Vec<Value> = more.into_iter().filter(|m| !inside(m)).collect();
                list.extend(keep);
            }
            Err(e)
        }
    }
}

fn options_checks(sent: &Value) -> Vec<Value> {
    if sent["options"].is_object() { models::check_options(&sent["options"], vec![json!("body"), json!("options")]) } else { vec![] }
}

fn query_checks(sent: &Value) -> Vec<Value> {
    if sent["query"].is_object() { models::check_query(&sent["query"], json!(["body", "query"])).into_iter().collect() } else { vec![] }
}

fn style_checks(sent: &Value) -> Vec<Value> {
    if sent["style"].is_object() { models::check_style(&sent["style"], json!(["body", "style"])).into_iter().collect() } else { vec![] }
}

fn report_body(name: &str, raw: &[u8]) -> ApiResult<Value> {
    checked(name, raw, options_checks)
}

async fn create_report(State(c): S, caller: Caller, raw: Bytes) -> ApiResult<Response> {
    write(&caller)?;
    let b = report_body("NewReportIn", &raw)?;
    let rep_id = new_id(&c, "reports", "rep_id", b["rep_id"].as_str(), "rep_").await?;
    let mut data = obj(&b);
    data.remove("rep_id");
    data.insert("owner".into(), json!(caller.subject));
    if b["regions"].is_null() {
        data.insert("regions".into(), json!([c.settings.default_reg_id])); // tagged to the default region unless told otherwise
    }
    Ok((StatusCode::CREATED, axum::Json(q::save_report(&c.db, &rep_id, &data, true).await?)).into_response())
}

async fn update_report(State(c): S, caller: Caller, Path(id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    owned(&c, &caller, "reports", &id).await?;
    let b = report_body("ReportIn", &raw)?;
    need(&c, "reports", "rep_id", &id, "Report").await?;
    ok(q::save_report(&c.db, &id, &obj(&b), false).await?)
}

async fn delete_report(State(c): S, caller: Caller, Path(id): Path<String>) -> ApiResult<Response> {
    admin(&caller)?; // administrators delete reports, theirs or anyone's
    need(&c, "reports", "rep_id", &id, "Report").await?;
    q::delete_row(&c.db, "reports", "rep_id", &id).await?;
    ok(json!({"deleted": id}))
}

/// Automatic mode: create/update the spec's sections and queries; with a periodicity add the next period.
async fn sync_report(State(c): S, caller: Caller, Path(id): Path<String>) -> ApiResult<Response> {
    write(&caller)?;
    unlocked(&c, &caller, "reports", &id).await?;
    let Some(rep) = q::get_report(&c.db, &id).await? else { return Err(ApiError::not_found(format!("Report '{id}' not found"))) };
    let options = if truthy(&rep["options"]) { rep["options"].clone() } else { json!({}) };
    let checked = match SCHEMAS.value("ReportOptions", options.clone()) {
        Ok(v) => match models::check_options(&v, vec![]).into_iter().next() {
            Some(p) => Err(p),
            None => Ok(v),
        },
        Err(p) => Err(p.into_iter().next().unwrap_or(json!({}))),
    };
    let opts = checked.map_err(|p| ApiError::bad_request(format!("Invalid options: {}", peers::python_str(&p["msg"]))))?;
    if opts["operation_mode"] != "automatic" {
        return Err(ApiError::bad_request("Report is not in automatic mode (options.operation_mode must be 'automatic')"));
    }
    ok(q::sync_report(&c.db, &id, &models::exclude_none(&opts)).await?)
}

// --------------------------------------------------------------- sections

async fn create_section(State(c): S, caller: Caller, Path(rep_id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    write(&caller)?;
    unlocked(&c, &caller, "reports", &rep_id).await?;
    let b = SCHEMAS.body("NewSectionIn", &raw)?;
    need(&c, "reports", "rep_id", &rep_id, "Report").await?;
    let sct_id = new_id(&c, "rpsections", "sct_id", b["sct_id"].as_str(), &format!("{rep_id}_sct_")).await?;
    Ok((StatusCode::CREATED, axum::Json(q::create_section(&c.db, &rep_id, &sct_id, &obj(&b)).await?)).into_response())
}

/// Only the fields sent are changed.
async fn update_section(State(c): S, caller: Caller, Path(id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    write(&caller)?;
    unlocked(&c, &caller, "rpsections", &id).await?;
    let b = SCHEMAS.body("SectionIn", &raw)?;
    let sent: Map<String, Value> = body(&raw)?;
    need(&c, "rpsections", "sct_id", &id, "Section").await?;
    ok(q::update_section(&c.db, &id, &models::only_sent(&b, &sent)).await?)
}

async fn delete_by(c: &Core, table: &str, key: &str, id: &str, label: &str) -> ApiResult<Response> {
    need(c, table, key, id, label).await?;
    q::delete_row(&c.db, table, key, id).await?;
    ok(json!({"deleted": id}))
}

async fn delete_section(State(c): S, caller: Caller, Path(id): Path<String>) -> ApiResult<Response> {
    write(&caller)?;
    unlocked(&c, &caller, "rpsections", &id).await?;
    delete_by(&c, "rpsections", "sct_id", &id, "Section").await
}

async fn move_section(State(c): S, caller: Caller, Path(id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    write(&caller)?;
    unlocked(&c, &caller, "rpsections", &id).await?;
    let b = SCHEMAS.body("MoveIn", &raw)?;
    need(&c, "rpsections", "sct_id", &id, "Section").await?;
    ok(json!({"moved": q::move_section(&c.db, &id, b["direction"].as_str().unwrap_or("up")).await?}))
}

// ---------------------------------------------------------------- queries

async fn create_query(State(c): S, caller: Caller, Path(sct_id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    write(&caller)?;
    unlocked(&c, &caller, "rpsections", &sct_id).await?;
    let b = checked("NewQueryIn", &raw, query_checks)?;
    need(&c, "rpsections", "sct_id", &sct_id, "Section").await?;
    let qry_id = new_id(&c, "rpqueries", "qry_id", b["qry_id"].as_str(), &format!("{sct_id}_q_")).await?;
    let mut data = obj(&models::exclude_none(&b));
    data.remove("qry_id");
    Ok((StatusCode::CREATED, axum::Json(q::save_query(&c.db, &qry_id, &data, Some(&sct_id)).await?)).into_response())
}

async fn update_query(State(c): S, caller: Caller, Path(id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    write(&caller)?;
    unlocked(&c, &caller, "rpqueries", &id).await?;
    let b = checked("QueryIn", &raw, query_checks)?;
    need(&c, "rpqueries", "qry_id", &id, "Query").await?;
    let mut data = obj(&b);
    if !b["query"].is_null() {
        data.insert("query".into(), models::exclude_none(&b["query"]));
    }
    ok(q::save_query(&c.db, &id, &data, None).await?)
}

async fn delete_query(State(c): S, caller: Caller, Path(id): Path<String>) -> ApiResult<Response> {
    write(&caller)?;
    unlocked(&c, &caller, "rpqueries", &id).await?;
    delete_by(&c, "rpqueries", "qry_id", &id, "Query").await
}

const KINDS: &[&str] = &["map", "sector", "distribution", "hazard", "timeseries", "table", "figure"];

fn result_err(e: results::ResultError) -> ApiError {
    match e {
        results::ResultError::Bad(m) => ApiError::bad_request(m),
        results::ResultError::Peer(p) => ApiError::new(StatusCode::BAD_GATEWAY, p.0),
    }
}

/// Preview one view of a query before saving it as a result (computed by Damages).
async fn query_data(State(c): S, h: HeaderMap, Path(id): Path<String>, mut qs: Q) -> ApiResult<Response> {
    let kind = qs.choice("kind", "map", KINDS);
    qs.finish()?;
    let Some(row) = q::get_query(&c.db, &id).await? else { return Err(ApiError::not_found(format!("Query '{id}' not found"))) };
    let query = row.get("query").filter(|v| v.is_object()).cloned().unwrap_or(json!({}));
    ok(results::result_data(&peers_of(&c, &h), &query, &kind, 1000).await.map_err(result_err)?)
}

// ---------------------------------------------------------------- results

async fn create_result(State(c): S, caller: Caller, Path(qry_id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    write(&caller)?;
    unlocked(&c, &caller, "rpqueries", &qry_id).await?;
    let b = checked("NewResultIn", &raw, style_checks)?;
    need(&c, "rpqueries", "qry_id", &qry_id, "Query").await?;
    let res_id = new_id(&c, "rpresults", "res_id", b["res_id"].as_str(), &format!("{qry_id}_r_")).await?;
    let mut data = obj(&b);
    data.remove("res_id");
    Ok((StatusCode::CREATED, axum::Json(q::save_result(&c.db, &res_id, &data, Some(&qry_id)).await?)).into_response())
}

async fn update_result(State(c): S, caller: Caller, Path(id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    write(&caller)?;
    unlocked(&c, &caller, "rpresults", &id).await?;
    let b = checked("ResultIn", &raw, style_checks)?;
    need(&c, "rpresults", "res_id", &id, "Result").await?;
    ok(q::save_result(&c.db, &id, &obj(&b), None).await?)
}

async fn delete_result(State(c): S, caller: Caller, Path(id): Path<String>) -> ApiResult<Response> {
    write(&caller)?;
    unlocked(&c, &caller, "rpresults", &id).await?;
    delete_by(&c, "rpresults", "res_id", &id, "Result").await
}

/// A result's rows, recomputed now (Damages for query views, the scenario for scenario results).
async fn result_data(State(c): S, h: HeaderMap, Path(id): Path<String>) -> ApiResult<Response> {
    let Some(res) = q::get_result(&c.db, &id).await? else { return Err(ApiError::not_found(format!("Result '{id}' not found"))) };
    let style = res.get("style").filter(|v| v.is_object()).cloned().unwrap_or(json!({}));
    let kind = style.get("kind").and_then(Value::as_str).unwrap_or("").to_string();
    let p = peers_of(&c, &h);
    if kind.starts_with("scenario_") {
        let sce = s(&style, "sce_id").unwrap_or_default();
        if !q::exists(&c.db, "rpscenarios", "sce_id", &sce).await? {
            return Err(ApiError::bad_request(format!("The scenario this result replays ({sce}) was deleted")));
        }
        let out = scenarios::run(&c, &p, &sce).await.map_err(scen_err)?;
        return ok(json!({"res_id": id, "kind": kind, "data": out["rows"], "scenario": out}));
    }
    let query = res.get("query_row").and_then(|r| r.get("query")).filter(|v| v.is_object()).cloned().unwrap_or(json!({}));
    let data = results::result_data(&p, &query, &kind, 1000).await.map_err(result_err)?;
    ok(json!({"res_id": id, "kind": kind, "data": data}))
}

// -------------------------------------------------------------- scenarios

async fn create_scenario(State(c): S, caller: Caller, Path(sct_id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    write(&caller)?;
    unlocked(&c, &caller, "rpsections", &sct_id).await?;
    let b = SCHEMAS.body("NewScenarioIn", &raw)?;
    need(&c, "rpsections", "sct_id", &sct_id, "Section").await?;
    let sce_id = new_id(&c, "rpscenarios", "sce_id", b["sce_id"].as_str(), &format!("{sct_id}_sc_")).await?;
    Ok((StatusCode::CREATED, axum::Json(q::save_scenario(&c.db, &sce_id, &obj(&b), Some(&sct_id)).await?)).into_response())
}

async fn get_scenario(State(c): S, Path(id): Path<String>) -> ApiResult<Response> {
    match q::get_scenario(&c.db, &id).await? {
        Some(r) => ok(r),
        None => Err(ApiError::not_found(format!("Scenario '{id}' not found"))),
    }
}

async fn update_scenario(State(c): S, caller: Caller, Path(id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    write(&caller)?;
    unlocked(&c, &caller, "rpscenarios", &id).await?;
    let b = SCHEMAS.body("ScenarioIn", &raw)?;
    need(&c, "rpscenarios", "sce_id", &id, "Scenario").await?;
    ok(q::save_scenario(&c.db, &id, &obj(&b), None).await?)
}

async fn delete_scenario(State(c): S, caller: Caller, Path(id): Path<String>) -> ApiResult<Response> {
    write(&caller)?;
    unlocked(&c, &caller, "rpscenarios", &id).await?;
    delete_by(&c, "rpscenarios", "sce_id", &id, "Scenario").await
}

async fn set_scenario_detail(State(c): S, caller: Caller, Path(id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    write(&caller)?;
    unlocked(&c, &caller, "rpscenarios", &id).await?;
    let b = SCHEMAS.body("ScenarioDetailIn", &raw)?;
    let Some(sce) = q::get_scenario(&c.db, &id).await? else { return Err(ApiError::not_found(format!("Scenario '{id}' not found"))) };
    let detail = scenarios::check_detail(&c.db, &sce, &models::exclude_none(&b)).await.map_err(scen_err)?;
    ok(q::set_scenario_detail(&c.db, &id, &detail).await?)
}

async fn run_scenario(State(c): S, h: HeaderMap, Path(id): Path<String>) -> ApiResult<Response> {
    ok(scenarios::run(&c, &peers_of(&c, &h), &id).await.map_err(scen_err)?)
}

async fn scenario_options(State(c): S, Path(fnc_id): Path<String>, mut qs: Q) -> ApiResult<Response> {
    let qry_id = qs.str_req("qry_id", 0);
    qs.finish()?;
    ok(scenarios::candidates(&c, &fnc_id, &qry_id).await.map_err(scen_err)?)
}

fn optional_body(name: &str, raw: &[u8]) -> ApiResult<Value> {
    if raw.iter().all(u8::is_ascii_whitespace) {
        return Ok(SCHEMAS.value(name, json!({})).unwrap_or(json!({})));
    }
    SCHEMAS.body(name, raw)
}

/// Adds (or updates) a result that replays this scenario under the section's first query.
async fn integrate_scenario(State(c): S, caller: Caller, h: HeaderMap, Path(id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    write(&caller)?;
    unlocked(&c, &caller, "rpscenarios", &id).await?;
    let b = optional_body("IntegrateIn", &raw)?;
    ok(scenarios::integrate(&c, &peers_of(&c, &h), &id, b["res_id"].as_str(), b["description"].as_str()).await.map_err(scen_err)?)
}

// -------------------------------------------------------------- citations

async fn create_citation(State(c): S, caller: Caller, Path(rep_id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    write(&caller)?;
    unlocked(&c, &caller, "reports", &rep_id).await?;
    let b = SCHEMAS.body("CitationIn", &raw)?;
    q::check_citation_url(&obj(&b)).map_err(ApiError::bad_request)?;
    need(&c, "reports", "rep_id", &rep_id, "Report").await?;
    Ok((StatusCode::CREATED, axum::Json(q::save_citation(&c.db, &q::gen_id("cit_"), &obj(&b), Some(&rep_id)).await?)).into_response())
}

async fn update_citation(State(c): S, caller: Caller, Path(id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    write(&caller)?;
    unlocked(&c, &caller, "rpcitations", &id).await?;
    let b = SCHEMAS.body("CitationIn", &raw)?;
    q::check_citation_url(&obj(&b)).map_err(ApiError::bad_request)?;
    need(&c, "rpcitations", "cit_id", &id, "Citation").await?;
    ok(q::save_citation(&c.db, &id, &obj(&b), None).await?)
}

async fn delete_citation(State(c): S, caller: Caller, Path(id): Path<String>) -> ApiResult<Response> {
    write(&caller)?;
    unlocked(&c, &caller, "rpcitations", &id).await?;
    delete_by(&c, "rpcitations", "cit_id", &id, "Citation").await
}

// --------------------------------------------------------- export / import

fn disposition(rep_id: &str, ext: &str) -> (header::HeaderName, String) {
    (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{rep_id}.{ext}\""))
}

async fn export_report(State(c): S, h: HeaderMap, Path(id): Path<String>, mut qs: Q) -> ApiResult<Response> {
    let format = qs.choice("format", "html", &["json", "markdown", "html", "csv"]);
    let download = qs.bool("download", false);
    qs.finish()?;
    let with = |mut r: Response, ext: &str| {
        if download {
            let (k, v) = disposition(&id, ext);
            r.headers_mut().insert(k, v.parse().unwrap());
        }
        r
    };
    if format == "json" {
        let Some(spec) = exports::to_spec(&c.db, &id).await? else { return Err(ApiError::not_found(format!("Report '{id}' not found"))) };
        let text = serde_json::to_string_pretty(&spec).unwrap_or_default();
        return Ok(with(([(header::CONTENT_TYPE, "application/json")], text).into_response(), "json"));
    }
    let Some(rep) = exports::collect(&c, &peers_of(&c, &h), &id).await? else { return Err(ApiError::not_found(format!("Report '{id}' not found"))) };
    Ok(match format.as_str() {
        "html" => with(Html(exports::to_html(&rep)).into_response(), "html"),
        "markdown" => with(([(header::CONTENT_TYPE, "text/markdown; charset=utf-8")], exports::to_markdown(&rep)).into_response(), "md"),
        _ => with(([(header::CONTENT_TYPE, "text/csv; charset=utf-8")], exports::to_csv(&rep)).into_response(), "csv"),
    })
}

/// Creates a new report (new ids) from a json export.
async fn import_report(State(c): S, caller: Caller, mut qs: Q, raw: Bytes) -> ApiResult<Response> {
    write(&caller)?;
    let title = qs.opt_str("title");
    qs.finish()?;
    let spec: Value = body(&raw)?;
    if !spec.is_object() {
        return Err(ApiError::unprocessable(vec![json!({"type": "dict_type", "loc": ["body"], "msg": "Input should be a valid dictionary", "input": spec})]));
    }
    match exports::import_spec(&c.db, &spec, title.as_deref()).await {
        Ok(v) => {
            if let Some(id) = v["rep_id"].as_str() {
                q::set_owner(&c.db, id, &caller.subject).await?;
            }
            Ok((StatusCode::CREATED, axum::Json(v)).into_response())
        }
        Err(Ok(m)) => Err(ApiError::bad_request(m)),
        Err(Err(e)) => Err(e.into()),
    }
}

// -------------------------------------------------------------- functions

async fn list_functions(State(c): S) -> ApiResult<Response> {
    ok(q::list_functions(&c.db).await?)
}

async fn get_function(State(c): S, Path(id): Path<String>) -> ApiResult<Response> {
    match q::get_function(&c.db, &id).await? {
        Some(f) => ok(f),
        None => Err(ApiError::not_found(format!("Function '{id}' not found"))),
    }
}

async fn put_function(State(c): S, caller: Caller, Path(id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    admin(&caller)?;
    let b = SCHEMAS.body("FunctionIn", &raw)?;
    ok(q::upsert_function(&c.db, &id, &obj(&b)).await?)
}

/// 409 while a scenario still uses the function.
async fn delete_function(State(c): S, caller: Caller, Path(id): Path<String>) -> ApiResult<Response> {
    admin(&caller)?;
    if q::get_function(&c.db, &id).await?.is_none() {
        return Err(ApiError::not_found(format!("Function '{id}' not found")));
    }
    match q::delete_function(&c.db, &id).await {
        Ok(()) => ok(json!({"deleted": id})),
        Err(e) if e.is_foreign_key_violation() => Err(ApiError::conflict(format!("Function '{id}' is still used by a scenario"))),
        Err(e) => Err(e.into()),
    }
}

/// Evaluate with real data; $REF uses the best-fit place/year rule.
async fn evaluate_function(State(c): S, h: HeaderMap, Path(id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    let b = SCHEMAS.body("EvaluateIn", &raw)?;
    let out = formulas::evaluate_function(&c.db, &peers_of(&c, &h), &id, &obj(&b["args"]), b.get("geo_id"), b.get("year")).await.map_err(fn_err)?;
    ok(out)
}

/// DIX_4's formula builder test with stand-in values.
async fn test_formula(raw: Bytes) -> ApiResult<Response> {
    let b = SCHEMAS.body("FormulaTestIn", &raw)?;
    let out = formulas::test_formula(&b["formula"], obj(&b["dummy_args"]), obj(&b["dummy_refs"]), b["current_year"].as_i64())
        .await
        .map_err(|e| ApiError::bad_request(e.clean()))?;
    ok(out)
}

// ------------------------------------------------------------ calculators

async fn list_calculators(State(c): S) -> ApiResult<Response> {
    ok(q::list_calculators(&c.db).await?)
}

async fn get_calculator(State(c): S, Path(id): Path<String>) -> ApiResult<Response> {
    match q::get_calculator(&c.db, &id).await? {
        Some(x) => ok(x),
        None => Err(ApiError::not_found(format!("Calculator '{id}' not found"))),
    }
}

async fn put_calculator(State(c): S, caller: Caller, Path(id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    admin(&caller)?;
    let b = SCHEMAS.body("CalculatorIn", &raw)?;
    ok(q::upsert_calculator(&c.db, &id, &obj(&b)).await?)
}

async fn run_calculator(State(c): S, h: HeaderMap, Path(id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    let inputs: Value = if raw.iter().all(u8::is_ascii_whitespace) { json!({}) } else { body(&raw)? };
    ok(formulas::run_calculator(&c.db, &peers_of(&c, &h), &id, &obj(&inputs)).await.map_err(fn_err)?)
}

// -------------------------------------------------------------- analytics

async fn analytics_methods() -> ApiResult<Response> {
    ok(analytics::list_methods())
}

async fn run_analysis(State(c): S, caller: Caller, Path(method): Path<String>, raw: Bytes) -> ApiResult<Response> {
    // it stores a run (rpt.rp_analysis_runs): a write
    write(&caller)?;
    let params: Value = if raw.iter().all(u8::is_ascii_whitespace) { json!({}) } else { body(&raw)? };
    match analytics::run(&c.db, &c.settings.default_reg_id, &method, &obj(&params), Some(&caller.subject)).await {
        Ok(v) => ok(v),
        Err(analytics::AnalyticsError::Bad(m)) => Err(ApiError::bad_request(m)),
        Err(analytics::AnalyticsError::Db(e)) => Err(e.into()),
    }
}

async fn get_analysis_run(State(c): S, Path(id): Path<String>) -> ApiResult<Response> {
    match analytics::get_run(&c.db, &id).await? {
        Some(r) => ok(r),
        None => Err(ApiError::not_found("Run not found")),
    }
}

// --------------------------------------------------------------------- AI

async fn ai_providers(State(c): S) -> ApiResult<Response> {
    ok(ai::providers(&c))
}

/// One completion, stored in rp_ai_runs as a draft.
async fn ai_complete(State(c): S, caller: Caller, raw: Bytes) -> ApiResult<Response> {
    write(&caller)?;
    let b = SCHEMAS.body("CompleteIn", &raw)?;
    let ctx = ai::Ctx { inputs: None, rep_id: b["rep_id"].as_str(), sct_id: b["sct_id"].as_str(), tools_called: None };
    let out = ai::complete(&c, b["task"].as_str().unwrap_or(""), b["prompt"].as_str().unwrap_or(""), b["provider"].as_str().unwrap_or("anthropic"),
        b["model"].as_str(), ai::DEFAULT_SYSTEM, b["max_tokens"].as_i64().unwrap_or(1024), ctx).await.map_err(ai_err)?;
    ok(out)
}

/// What the drafting agent would give the model for this section (no model call).
async fn draft_facts(State(c): S, h: HeaderMap, Path(id): Path<String>) -> ApiResult<Response> {
    let (facts, calls) = ai::gather(&c, &peers_of(&c, &h), &id).await.map_err(ai_err)?;
    ok(json!({"facts": facts, "tools_called": calls}))
}

async fn draft_section(State(c): S, caller: Caller, h: HeaderMap, Path(id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    write(&caller)?;
    let b = optional_body("DraftIn", &raw)?;
    let out = ai::draft_section(&c, &peers_of(&c, &h), &id, b["provider"].as_str().unwrap_or("anthropic"), b["model"].as_str(),
        b["instructions"].as_str(), b["max_tokens"].as_i64().unwrap_or(1200)).await.map_err(ai_err)?;
    ok(out)
}

/// The analytics assistant (the dashboard's AI Prompt), logged as an 'ask' run with its tool calls.
async fn ai_ask(State(c): S, caller: Caller, h: HeaderMap, raw: Bytes) -> ApiResult<Response> {
    write(&caller)?;
    let b = SCHEMAS.body("AskIn", &raw)?;
    let provider = b["provider"].as_str().unwrap_or("anthropic").to_string();
    let auth = h.get("authorization").and_then(|v| v.to_str().ok()).map(str::to_string);
    let context = if b["context"].is_object() { b["context"].clone() } else { json!({}) };
    match ai::ask(&c, auth, b["question"].as_str().unwrap_or(""), &context, &provider, b["model"].as_str(), b["max_turns"].as_i64().unwrap_or(12)).await {
        Ok(v) => ok(v),
        Err(ai::AiError::Provider(m)) => {
            let shown: String = m.chars().take(300).collect();
            Err(ApiError::new(StatusCode::BAD_GATEWAY, format!("AI provider error ({provider}): HTTPStatusError: {shown}")))
        }
        Err(e) => Err(ai_err(e)),
    }
}

async fn get_ai_run(State(c): S, Path(id): Path<String>) -> ApiResult<Response> {
    match ai::get_run(&c.db, &id).await? {
        Some(r) => ok(r),
        None => Err(ApiError::not_found("Run not found")),
    }
}

async fn ai_review(State(c): S, caller: Caller, Path(id): Path<String>, raw: Bytes) -> ApiResult<Response> {
    write(&caller)?;
    let b = SCHEMAS.body("ReviewIn", &raw)?;
    // applying a draft writes its section: the report's owner, and not while it is published
    if b["apply"].as_bool() == Some(true)
        && let Some(sct) = ai::get_run(&c.db, &id).await?.and_then(|r| r.get("sct_id").and_then(Value::as_str).map(str::to_string))
    {
        unlocked(&c, &caller, "rpsections", &sct).await?;
    }
    match ai::review(&c.db, &id, b["status"].as_str().unwrap_or(""), &caller.subject, b["apply"].as_bool().unwrap_or(false), b["text"].as_str()).await.map_err(ai_err)? {
        Some(v) => ok(v),
        None => Err(ApiError::not_found("Run not found")),
    }
}

// ----------------------------------------------------------------- search

async fn search_text(State(c): S, mut qs: Q) -> ApiResult<Response> {
    let text = qs.str_req("q", 2);
    let rep_id = qs.opt_str("rep_id");
    let types = qs.opt_str("types");
    let limit = qs.int("limit", 10, Some(1), Some(50));
    qs.finish()?;
    let kinds = types.map(|t| t.split(',').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect::<Vec<_>>()).filter(|k| !k.is_empty());
    let out = search::search(&c, &text, rep_id.as_deref(), kinds, limit).await.map_err(|e| {
        tracing::error!("search: {e}");
        ApiError::internal()
    })?;
    ok(out)
}

async fn reindex(State(c): S, caller: Caller, raw: Bytes) -> ApiResult<Response> {
    write(&caller)?;
    let b = optional_body("ReindexIn", &raw)?;
    let out = match b["rep_id"].as_str().filter(|r| !r.is_empty()) {
        Some(r) => {
            need(&c, "reports", "rep_id", r, "Report").await?;
            search::index_report(&c, r).await
        }
        None => search::reindex_all(&c).await,
    };
    out.map_err(|e| {
        tracing::error!("reindex: {e}");
        ApiError::internal()
    })
    .and_then(ok)
}

fn api(core: Arc<Core>) -> Router {
    let p = INFO.prefix;
    let r = |x: &str| format!("{p}{x}");
    Router::new()
        .route(&r("/public/reports"), get(public_reports))
        .route(&r("/public/reports/{rep_id}"), get(public_report_page))
        .route(&r("/reports"), get(list_reports).post(create_report))
        .route(&r("/reports/import"), post(import_report))
        .route(&r("/reports/{rep_id}"), get(get_report).put(update_report).delete(delete_report))
        .route(&r("/reports/{rep_id}/sync"), post(sync_report))
        .route(&r("/reports/{rep_id}/sections"), post(create_section))
        .route(&r("/reports/{rep_id}/citations"), post(create_citation))
        .route(&r("/reports/{rep_id}/export"), get(export_report))
        .route(&r("/reports/{rep_id}/published"), put(publish_report).delete(unpublish_report))
        .route(&r("/sections/{sct_id}"), put(update_section).delete(delete_section))
        .route(&r("/sections/{sct_id}/move"), post(move_section))
        .route(&r("/sections/{sct_id}/queries"), post(create_query))
        .route(&r("/sections/{sct_id}/scenarios"), post(create_scenario))
        .route(&r("/sections/{sct_id}/draft-facts"), get(draft_facts))
        .route(&r("/sections/{sct_id}/draft"), post(draft_section))
        .route(&r("/queries/{qry_id}"), put(update_query).delete(delete_query))
        .route(&r("/queries/{qry_id}/data"), get(query_data))
        .route(&r("/queries/{qry_id}/results"), post(create_result))
        .route(&r("/results/{res_id}"), put(update_result).delete(delete_result))
        .route(&r("/results/{res_id}/data"), get(result_data))
        .route(&r("/scenarios/{sce_id}"), get(get_scenario).put(update_scenario).delete(delete_scenario))
        .route(&r("/scenarios/{sce_id}/details"), put(set_scenario_detail))
        .route(&r("/scenarios/{sce_id}/run"), get(run_scenario))
        .route(&r("/scenarios/{sce_id}/integrate"), post(integrate_scenario))
        .route(&r("/citations/{cit_id}"), put(update_citation).delete(delete_citation))
        .route(&r("/functions"), get(list_functions))
        .route(&r("/functions/test"), post(test_formula))
        .route(&r("/functions/{fnc_id}"), get(get_function).put(put_function).delete(delete_function))
        .route(&r("/functions/{fnc_id}/evaluate"), post(evaluate_function))
        .route(&r("/functions/{fnc_id}/scenario-options"), get(scenario_options))
        .route(&r("/calculators"), get(list_calculators))
        .route(&r("/calculators/{calc_id}"), get(get_calculator).put(put_calculator))
        .route(&r("/calculators/{calc_id}/run"), post(run_calculator))
        .route(&r("/analytics/methods"), get(analytics_methods))
        .route(&r("/analytics/runs/{run_id}"), get(get_analysis_run))
        .route(&r("/analytics/{method}"), post(run_analysis))
        .route(&r("/ai/providers"), get(ai_providers))
        .route(&r("/ai/complete"), post(ai_complete))
        .route(&r("/ai/ask"), post(ai_ask))
        .route(&r("/ai/runs/{run_id}"), get(get_ai_run))
        .route(&r("/ai/runs/{run_id}/review"), post(ai_review))
        .route(&r("/search"), get(search_text))
        .route(&r("/search/reindex"), post(reindex))
        .with_state(core)
}

// ----------------------------------------------------------------- MCP

struct RptTools(Arc<Core>);

impl Tools for RptTools {
    fn call<'a>(&'a self, name: &'a str, a: Args) -> BoxFuture<'a, ToolResult> {
        Box::pin(async move {
            let c = &self.0;
            let db = &c.db;
            let p = Peers::new(c, None);
            let e = |e: dix_common::db::DbError| e.0;
            Ok(match name {
                "list_reports" => json!(q::list_reports(db, &a.regions("reg_id").unwrap_or_else(|| c.settings.default_reg_id.clone())).await.map_err(e)?),
                "get_report" => q::get_report(db, &a.str("rep_id")).await.map_err(e)?.unwrap_or(Value::Null),
                "list_functions" => json!(q::list_functions(db).await.map_err(e)?),
                "evaluate_function" => formulas::evaluate_function(db, &p, &a.str("fnc_id"), &obj(&a.value("args")), a.get("geo_id"), a.get("year"))
                    .await
                    .map_err(|x| match x {
                        formulas::FnError::Formula(f) => f.clean(),
                        formulas::FnError::Db(d) => d.0,
                    })?,
                "list_calculators" => json!(q::list_calculators(db).await.map_err(e)?),
                "run_calculator" => formulas::run_calculator(db, &p, &a.str("calc_id"), &obj(&a.value("inputs"))).await.map_err(|x| match x {
                    formulas::FnError::Formula(f) => f.clean(),
                    formulas::FnError::Db(d) => d.0,
                })?,
                "list_analysis_methods" => analytics::list_methods(),
                "run_analysis" => {
                    let params = obj(&a.value("params"));
                    let msg = |x| match x {
                        analytics::AnalyticsError::Bad(m) => m,
                        analytics::AnalyticsError::Db(d) => d.0,
                    };
                    // params.reg_id may name several regions ("COL,ECU" or ["COL", "ECU"]): one run each, keyed by region
                    let regs = Args(params.clone()).regions("reg_id").map(|r| regions_of(&r)).unwrap_or_default();
                    if regs.len() > 1 {
                        let mut out = Map::new();
                        for r in regs {
                            let mut one = params.clone();
                            one.insert("reg_id".into(), json!(r));
                            out.insert(r, analytics::run(db, &c.settings.default_reg_id, &a.str("method"), &one, None).await.map_err(msg)?);
                        }
                        Value::Object(out)
                    } else {
                        let mut one = params.clone();
                        if let Some(r) = regs.first() {
                            one.insert("reg_id".into(), json!(r));
                        }
                        analytics::run(db, &c.settings.default_reg_id, &a.str("method"), &one, None).await.map_err(msg)?
                    }
                }
                "run_scenario" => scenarios::run(c, &p, &a.str("sce_id")).await.map_err(|x| scenarios::scenario_message(&x))?,
                "result_data" => {
                    let id = a.str("res_id");
                    match q::get_result(db, &id).await.map_err(e)? {
                        None => json!({"error": format!("Result '{id}' not found")}),
                        Some(res) => {
                            let res = Value::Object(res);
                            let query = res["query_row"].get("query").cloned().unwrap_or(Value::Null);
                            let out = exports::result_rows(c, &p, &res, &query).await;
                            let mut m = Map::new();
                            m.insert("res_id".into(), json!(id));
                            m.insert("name".into(), res["name"].clone());
                            m.extend(obj(&out));
                            Value::Object(m)
                        }
                    }
                }
                "report_markdown" => {
                    let id = a.str("rep_id");
                    match exports::collect(c, &p, &id).await.map_err(e)? {
                        Some(rep) => json!(exports::to_markdown(&rep)),
                        None => json!(format!("Report '{id}' not found")),
                    }
                }
                "search_reports" => search::search(c, &a.str("text"), a.opt_str("rep_id").as_deref(), a.str_list("types"), a.i64("limit").min(50)).await?,
                other => return Err(format!("Unknown tool: {other}")),
            })
        })
    }

    /// report://{rep_id}: a full report.
    fn read_resource<'a>(&'a self, uri: &'a str) -> BoxFuture<'a, Result<Option<Value>, String>> {
        Box::pin(async move {
            let Some(id) = template_var("report://{rep_id}", uri) else { return Ok(None) };
            Ok(Some(q::get_report(&self.0.db, &id).await.map_err(|e| e.0)?.unwrap_or(Value::Null)))
        })
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    run(INFO, |core| {
        let mcp = mcp_server(&core, include_str!("../mcp.json"), Arc::new(RptTools(core.clone())));
        let optional = Peers::urls(&core);
        Ok(AppParts {
            api: api(core.clone()),
            core,
            openapi: OPENAPI,
            mcp,
            peers: AppPeers { required: vec![], optional },
            ui_dir: None,
        })
    })
    .await
}
