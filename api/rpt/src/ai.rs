// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: AI for Reports - Claude (Anthropic), OpenAI and a local Ollama behind one interface.
// Every call is logged in rpt.rp_ai_runs as a draft; nothing an AI writes is published without a
// named reviewer; an accepted section draft can be applied to the section. Here also the
// report-drafting agent (facts gathered from the report, the number check) and the dashboard's
// analytics assistant, which reaches DIX only through the Geography, Damages and Reference MCP
// servers and may return a dashboard view to apply.

use std::sync::LazyLock;
use std::time::{Duration, Instant};

use dix_common::app::Core;
use dix_common::db::{Db, DbError, P, Row};
use dix_common::params;
use regex::Regex;
use serde_json::{Map, Value, json};

use crate::exports;
use crate::models::resolve_target;
use crate::peers::{PeerError, Peers, python_str};
use crate::queries as q;
use crate::{results, scenarios, search};

pub enum AiError {
    Bad(String),       // 400 (ValueError)
    NotFound(String),  // 404
    Peer(String),      // 502
    Provider(String),  // the provider's HTTP error
    Db(DbError),
}

impl From<DbError> for AiError {
    fn from(e: DbError) -> Self {
        AiError::Db(e)
    }
}

type R<T> = Result<T, AiError>;

fn http() -> reqwest::Client {
    reqwest::Client::builder().timeout(Duration::from_secs(120)).connect_timeout(Duration::from_secs(10)).build().unwrap_or_default()
}

pub fn providers(c: &Core) -> Value {
    let s = &c.settings;
    // as pydantic reads them: a key set to "" is "" (and disables the provider), a missing one the default
    let raw = |k: &str, d: &str| s.raw(k).unwrap_or(d.into());
    json!([
        {"provider": "anthropic", "enabled": s.get("ANTHROPIC_API_KEY").is_some(), "model": raw("ANTHROPIC_MODEL", "claude-opus-5-5")},
        {"provider": "openai", "enabled": s.get("OPENAI_API_KEY").is_some(), "model": raw("OPENAI_MODEL", "gpt-4.1")},
        {"provider": "ollama", "enabled": s.get("OLLAMA_URL").is_some(), "model": raw("OLLAMA_MODEL", "llama3.1"), "url": s.raw("OLLAMA_URL")},
    ])
}

/// The provider's settings, or Bad when it is unknown or not configured.
pub fn enabled(c: &Core, provider: &str, hint: bool) -> R<Value> {
    let conf = providers(c).as_array().unwrap().iter().find(|p| p["provider"] == provider).cloned();
    let Some(conf) = conf else { return Err(AiError::Bad(format!("unknown provider '{provider}'"))) };
    if conf["enabled"] != true {
        let more = if hint { " (set its API key or URL in .env)" } else { "" };
        return Err(AiError::Bad(format!("provider '{provider}' is not configured{more}")));
    }
    Ok(conf)
}

/// httpx's message for an error status (raise_for_status).
fn status_error(status: u16, url: &str) -> AiError {
    let kind = if status < 500 { "Client error" } else { "Server error" };
    let reason = reqwest::StatusCode::from_u16(status).ok().and_then(|s| s.canonical_reason()).unwrap_or("");
    AiError::Provider(format!(
        "{kind} '{status} {reason}' for url '{url}'\nFor more information check: https://developer.mozilla.org/en-US/docs/Web/HTTP/Status/{status}"
    ))
}

async fn post(req: reqwest::RequestBuilder, url: &str) -> R<Value> {
    let r = req.send().await.map_err(|e| AiError::Provider(format!("{}: {e}", if e.is_timeout() { "ReadTimeout" } else { "ConnectError" })))?;
    let status = r.status().as_u16();
    if status >= 400 {
        return Err(status_error(status, url));
    }
    r.json::<Value>().await.map_err(|e| AiError::Provider(e.to_string()))
}

/// One completion with the provider: (text, tokens in, tokens out).
async fn call(c: &Core, provider: &str, model: &str, system: &str, prompt: &str, max_tokens: i64) -> R<(String, Value, Value)> {
    let s = &c.settings;
    let h = http();
    match provider {
        "anthropic" => {
            let url = "https://api.anthropic.com/v1/messages";
            let data = post(
                h.post(url).header("x-api-key", s.get("ANTHROPIC_API_KEY").unwrap_or_default()).header("anthropic-version", "2023-06-01").json(&json!({
                    "model": model, "max_tokens": max_tokens, "system": system, "messages": [{"role": "user", "content": prompt}]})),
                url,
            )
            .await?;
            let text: String = data["content"].as_array().into_iter().flatten().filter(|b| b["type"] == "text").map(|b| b["text"].as_str().unwrap_or("")).collect();
            Ok((text, data["usage"]["input_tokens"].clone(), data["usage"]["output_tokens"].clone()))
        }
        "openai" => {
            let url = "https://api.openai.com/v1/chat/completions";
            let data = post(
                h.post(url).bearer_auth(s.get("OPENAI_API_KEY").unwrap_or_default()).json(&json!({
                    "model": model, "max_completion_tokens": max_tokens,
                    "messages": [{"role": "system", "content": system}, {"role": "user", "content": prompt}]})),
                url,
            )
            .await?;
            Ok((data["choices"][0]["message"]["content"].as_str().unwrap_or("").to_string(), data["usage"]["prompt_tokens"].clone(), data["usage"]["completion_tokens"].clone()))
        }
        _ => {
            let url = format!("{}/api/chat", s.get("OLLAMA_URL").unwrap_or_default().trim_end_matches('/'));
            let data = post(
                h.post(&url).json(&json!({"model": model, "stream": false, "options": {"num_predict": max_tokens},
                    "messages": [{"role": "system", "content": system}, {"role": "user", "content": prompt}]})),
                &url,
            )
            .await?;
            Ok((data["message"]["content"].as_str().unwrap_or("").to_string(), data["prompt_eval_count"].clone(), data["eval_count"].clone()))
        }
    }
}

pub const DEFAULT_SYSTEM: &str = "You help disaster risk analysts write precise, sourced report text.";

pub struct Ctx<'a> {
    pub inputs: Option<Value>,
    pub rep_id: Option<&'a str>,
    pub sct_id: Option<&'a str>,
    pub tools_called: Option<Value>,
}

#[allow(clippy::too_many_arguments)]
pub async fn complete(c: &Core, task: &str, prompt: &str, provider: &str, model: Option<&str>, system: &str, max_tokens: i64, ctx: Ctx<'_>) -> R<Map<String, Value>> {
    let conf = enabled(c, provider, false)?;
    let model = model.filter(|m| !m.is_empty()).map(str::to_string).unwrap_or_else(|| conf["model"].as_str().unwrap_or("").to_string());
    let (text, tin, tout) = call(c, provider, &model, system, prompt, max_tokens).await?;
    let row = record_run(&c.db, task, provider, &model, prompt, &text, tin.clone(), tout.clone(), ctx).await?;
    Ok(json!({"run_id": row["run_id"], "status": row["status"], "provider": provider, "model": model, "output": text,
              "tokens_in": tin, "tokens_out": tout}).as_object().cloned().unwrap())
}

/// Stores one AI run in rp_ai_runs (status 'draft' until a reviewer decides).
#[allow(clippy::too_many_arguments)]
pub async fn record_run(db: &Db, task: &str, provider: &str, model: &str, prompt: &str, output: &str, tin: Value, tout: Value, ctx: Ctx<'_>) -> R<Value> {
    let row = db
        .one(
            "INSERT INTO rpt.rp_ai_runs (task, provider, model, prompt, inputs, output, rep_id, sct_id,
                                           tokens_in, tokens_out, tools_called)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING run_id, status",
            &[
                P::from(task),
                P::from(provider),
                P::from(model),
                P::from(prompt),
                P::Json(ctx.inputs.filter(crate::truthy).unwrap_or(json!({}))),
                P::from(output),
                P::from(ctx.rep_id.map(str::to_string)),
                P::from(ctx.sct_id.map(str::to_string)),
                P::Json(tin),
                P::Json(tout),
                P::Json(ctx.tools_called.filter(crate::truthy).unwrap_or(json!([]))),
            ],
        )
        .await?
        .unwrap_or_default();
    Ok(json!({"run_id": python_str(row.get("run_id").unwrap_or(&Value::Null)), "status": row.get("status")}))
}

/// Appends an entry (e.g. the number check) to a run's tools_called log.
pub async fn note(db: &Db, run_id: &str, entry: Value) -> R<()> {
    db.execute("UPDATE rpt.rp_ai_runs SET tools_called = tools_called || %s WHERE run_id = %s", &[P::Json(json!([entry])), P::from(run_id)]).await?;
    Ok(())
}

pub async fn get_run(db: &Db, run_id: &str) -> Result<Option<Row>, DbError> {
    db.one("SELECT * FROM rpt.rp_ai_runs WHERE run_id = %s", &params![run_id]).await
}

/// Accept or reject a draft; apply=true with an accepted section draft writes it (or the reviewer's
/// edited text) into the section's observation.
pub async fn review(db: &Db, run_id: &str, status: &str, reviewer: &str, apply: bool, text: Option<&str>) -> R<Option<Value>> {
    if status != "accepted" && status != "rejected" {
        return Err(AiError::Bad("status must be accepted or rejected".into()));
    }
    let Some(run) = get_run(db, run_id).await? else { return Ok(None) };
    let s = |k: &str| run.get(k).and_then(Value::as_str).map(str::to_string);
    if apply && (status != "accepted" || s("task").as_deref() != Some("draft_section") || s("sct_id").is_none_or(|x| x.is_empty())) {
        return Err(AiError::Bad("only an accepted draft_section run with a section can be applied".into()));
    }
    let mut client = db.client().await?;
    let tx = client.transaction().await.map_err(DbError::from)?;
    dix_common::db::execute_on(&tx, "UPDATE rpt.rp_ai_runs SET status = %s, reviewer = %s WHERE run_id = %s", &params![status, reviewer, run_id]).await?;
    if apply {
        let body = text.filter(|t| !t.is_empty()).map(str::to_string).or(s("output"));
        dix_common::db::execute_on(&tx, "UPDATE rpt.rpsections SET observation = %s WHERE sct_id = %s", &params![body, s("sct_id")]).await?;
        dix_common::db::execute_on(&tx, "UPDATE rpt.reports SET updated = now() WHERE rep_id = %s", &params![s("rep_id")]).await?;
    }
    tx.commit().await.map_err(DbError::from)?;
    Ok(Some(json!({"run_id": run_id, "status": status, "reviewer": reviewer, "applied": apply})))
}

// ------------------------------------------------------------ the drafting agent

const ROWS_PER_RESULT: usize = 15;
const AGENT_SYSTEM: &str = "You are a disaster risk analyst drafting one section of a report for a national disaster loss database. \
Use only the facts given in the FACTS JSON: every figure you write must appear there (you may round it, \
e.g. 2,533,424 as 2.5 million). Do not compute new totals, shares or rates unless asked. Say plainly when \
the data are missing or not specified. No headings; two to four short paragraphs of plain prose; \
write in the language of the report title unless told otherwise.";

static NUM_RE: LazyLock<fancy_regex::Regex> = LazyLock::new(|| {
    fancy_regex::Regex::new(r"(?<![\w.])-?\d{1,3}(?:[,\u{a0} ]\d{3})+(?:\.\d+)?(?!\d)|(?<![\w.])-?\d+(?:[.,]\d+)?(?!\d)").unwrap()
});
static GROUPED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^-?\d{1,3}(,\d{3})+(\.\d+)?$").unwrap());
static WORD_AFTER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*([A-Za-zÀ-ÿ]+)").unwrap());
static MIL_MILL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^\s*mil\s+mill").unwrap());

fn scale_of(w: &str) -> f64 {
    match w {
        "thousand" | "mil" | "k" => 1e3,
        "million" | "millions" | "millon" | "millones" | "millón" | "m" => 1e6,
        "billion" | "billions" | "bn" => 1e9,
        _ => 1.0,
    }
}

/// Numbers written in text with their precision: '2.5 million' -> 2500000 +/- 50000.
pub fn numbers_in_text(text: &str) -> Vec<(String, f64, f64)> {
    let mut out = vec![];
    for m in NUM_RE.find_iter(text).flatten() {
        let raw = m.as_str();
        let mut compact = raw.replace([' ', '\u{a0}'], "");
        if GROUPED.is_match(&compact) {
            compact = compact.replace(',', "");
        } else if compact.contains(',') {
            compact = compact.replace(',', ".");
        }
        let decimals = compact.split_once('.').map(|(_, d)| d.len()).unwrap_or(0) as i32;
        let rest = &text[m.end()..];
        let after = WORD_AFTER.captures(rest).map(|c| c[1].to_string());
        let mut scale = after.as_deref().map(|w| scale_of(&w.to_lowercase())).unwrap_or(1.0);
        if scale == 1e3 && after.as_deref().is_some_and(|w| w.to_lowercase() == "mil") && MIL_MILL.is_match(rest) {
            scale = 1e9; // "2 mil millones"
        }
        let Ok(v) = compact.parse::<f64>() else { continue };
        let label = if scale != 1.0 { format!("{raw} {}", after.unwrap_or_default()) } else { raw.to_string() };
        out.push((label, v * scale, 0.5 * 10f64.powi(-decimals) * scale));
    }
    out
}

fn numbers_in(v: &Value, out: &mut Vec<f64>) {
    match v {
        Value::Number(n) => out.push(n.as_f64().unwrap_or(0.0)),
        Value::String(s) => out.extend(numbers_in_text(s).into_iter().map(|n| n.1)),
        Value::Object(m) => m.values().for_each(|x| numbers_in(x, out)),
        Value::Array(a) => a.iter().for_each(|x| numbers_in(x, out)),
        _ => {}
    }
}

/// Numbers in the draft no fact supports within the precision they are written with.
pub fn unverified_numbers(text: &str, facts: &Value, also: &str) -> Vec<String> {
    let mut known = vec![];
    numbers_in(facts, &mut known);
    known.extend(numbers_in_text(also).into_iter().map(|n| n.1));
    numbers_in_text(text)
        .into_iter()
        .filter(|(_, v, tol)| !(v.abs() <= 12.0 || (v.fract() == 0.0 && (1900.0..=2100.0).contains(v) && *tol <= 0.5)))
        .filter(|(_, v, tol)| !known.iter().any(|k| (v - k).abs() <= tol.max(1e-9 * k.abs())))
        .map(|n| n.0)
        .collect()
}

/// (facts, tool calls) for one section.
pub async fn gather(c: &Core, peers: &Peers, sct_id: &str) -> R<(Value, Vec<Value>)> {
    let db = &c.db;
    let mut calls: Vec<Value> = vec![];
    let sct = q::fetch_section(db, sct_id).await?.ok_or_else(|| AiError::NotFound(format!("Section '{sct_id}' not found")))?;
    let rep = q::get_report(db, sct.get("rep_id").and_then(Value::as_str).unwrap_or("")).await?.unwrap_or(json!({}));
    let mut facts = json!({
        "report": {"title": rep["title"], "summary": rep["summary"]},
        "section": {"subtitle": sct.get("subtitle"), "current_text": sct.get("observation")},
        "queries": [], "scenarios": [], "related_text": [],
    });
    let mut query_names = vec![];
    for x in q::section_queries(db, sct_id).await? {
        let query = x.get("query").filter(|v| v.is_object()).cloned().unwrap_or(json!({}));
        let target = resolve_target(&query);
        let qry_id = x.get("qry_id").cloned().unwrap_or(Value::Null);
        let name = x.get("name").cloned().unwrap_or(Value::Null);
        query_names.push(python_str(&name));
        let mut item = json!({"name": name, "indicator": exports::target_label(&target).unwrap_or(&target), "filters": exports::query_line(&query), "results": []});
        if target != "dsi" {
            let t = Instant::now();
            match peers.damages(&format!("analysis/{target}/total"), &results::filters(&query)).await {
                Ok(total) => {
                    calls.push(json!({"tool": "damages.total", "args": {"qry_id": qry_id}, "ok": true, "ms": t.elapsed().as_millis() as i64}));
                    item["total"] = total.get("value").cloned().unwrap_or(Value::Null);
                    item["records_count"] = total.get("records_count").cloned().unwrap_or(Value::Null);
                }
                Err(PeerError(e)) => calls.push(json!({"tool": "damages.total", "args": {"qry_id": qry_id}, "ok": false, "error": e})),
            }
        }
        let mut res_rows: Vec<Value> = q::query_results(db, qry_id.as_str().unwrap_or("")).await?.into_iter().map(Value::Object).collect();
        if res_rows.is_empty() {
            res_rows = vec![json!({"name": "Top places", "style": {"kind": "distribution"}})];
        }
        for r in res_rows {
            let kind = r["style"]["kind"].as_str().unwrap_or("").to_string();
            let t = Instant::now();
            let data = exports::result_rows(c, peers, &r, &query).await;
            let args = json!({"qry_id": qry_id, "result": r["name"]});
            match data.get("error").filter(|e| !e.is_null()) {
                None => {
                    calls.push(json!({"tool": format!("result.{kind}"), "args": args, "ok": true, "ms": t.elapsed().as_millis() as i64}));
                    let rows = data["rows"].as_array().cloned().unwrap_or_default();
                    item["results"].as_array_mut().unwrap().push(json!({"name": r["name"], "columns": data["columns"],
                        "rows": rows.iter().take(ROWS_PER_RESULT).collect::<Vec<_>>(), "rows_total": rows.len()}));
                }
                Some(_) => calls.push(json!({"tool": format!("result.{kind}"), "args": args, "ok": true, "ms": t.elapsed().as_millis() as i64})),
            }
        }
        facts["queries"].as_array_mut().unwrap().push(item);
    }
    for sce in db.all("SELECT * FROM rpt.rpscenarios WHERE sct_id = %s ORDER BY sce_id", &params![sct_id]).await? {
        let sce_id = sce.get("sce_id").and_then(Value::as_str).unwrap_or("").to_string();
        let t = Instant::now();
        match scenarios::run(c, peers, &sce_id).await {
            Ok(out) => {
                calls.push(json!({"tool": "scenario.run", "args": {"sce_id": sce_id}, "ok": true, "ms": t.elapsed().as_millis() as i64}));
                let (cols, rows) = exports::flatten(out["result_kind"].as_str().unwrap_or(""), &out["rows"]);
                facts["scenarios"].as_array_mut().unwrap().push(json!({"name": out["result_name"], "title": out["title"], "query": out["query"]["name"],
                    "function": out["function"], "references": out["references"], "columns": cols,
                    "rows": rows.into_iter().take(ROWS_PER_RESULT).collect::<Vec<_>>()}));
            }
            Err(e) => calls.push(json!({"tool": "scenario.run", "args": {"sce_id": sce_id}, "ok": false, "error": scenarios::scenario_message(&e)})),
        }
    }
    let topic = [sct.get("subtitle").and_then(Value::as_str).map(str::to_string), rep["title"].as_str().map(str::to_string)]
        .into_iter()
        .flatten()
        .chain(query_names)
        .filter(|x| !x.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let t = Instant::now();
    match search::search(c, &topic, None, Some(vec!["reference".into(), "citation".into(), "function".into()]), 4).await {
        Ok(found) => {
            calls.push(json!({"tool": "search", "args": {"text": topic}, "ok": true, "ms": t.elapsed().as_millis() as i64}));
            facts["related_text"] = Value::Array(
                found["results"].as_array().into_iter().flatten().map(|r| json!({"type": r["object_type"], "id": r["object_id"],
                    "text": r["content"].as_str().unwrap_or("").chars().take(600).collect::<String>()})).collect(),
            );
        }
        Err(e) => calls.push(json!({"tool": "search", "args": {"text": topic}, "ok": false, "error": e})),
    }
    facts["citations"] = Value::Array(rep["citations"].as_array().into_iter().flatten().map(|c| c["citation"].clone()).collect());
    Ok((facts, calls))
}

/// json.dumps(v, indent=1, ensure_ascii=False)
fn pretty1(v: &Value) -> String {
    let mut buf = vec![];
    let fmt = serde_json::ser::PrettyFormatter::with_indent(b" ");
    let mut ser = serde_json::Serializer::with_formatter(&mut buf, fmt);
    let _ = serde::Serialize::serialize(v, &mut ser);
    String::from_utf8(buf).unwrap_or_default()
}

/// Drafts a section's text; returns the stored run with the number check.
pub async fn draft_section(c: &Core, peers: &Peers, sct_id: &str, provider: &str, model: Option<&str>, instructions: Option<&str>, max_tokens: i64) -> R<Value> {
    let (facts, calls) = gather(c, peers, sct_id).await?;
    let sct = q::fetch_section(&c.db, sct_id).await?.unwrap_or_default();
    let subtitle = facts["section"]["subtitle"].as_str().filter(|x| !x.is_empty()).unwrap_or("Section").to_string();
    let instructions = instructions.filter(|i| !i.is_empty());
    let prompt = format!(
        "Draft the text of the section \"{subtitle}\" of the report \"{}\".\n{}\nFACTS:\n{}",
        python_str(&facts["report"]["title"]),
        instructions.map(|i| format!("Instructions from the author: {i}\n")).unwrap_or_default(),
        pretty1(&facts)
    );
    let rep_id = sct.get("rep_id").and_then(Value::as_str).map(str::to_string);
    let mut run = complete(c, "draft_section", &prompt, provider, model, AGENT_SYSTEM, max_tokens,
        Ctx { inputs: Some(facts.clone()), rep_id: rep_id.as_deref(), sct_id: Some(sct_id), tools_called: Some(json!(calls)) }).await?;
    let bad = unverified_numbers(run["output"].as_str().unwrap_or(""), &facts, instructions.unwrap_or(""));
    run.insert("unverified_numbers".into(), json!(bad));
    run.insert("tools_called".into(), json!(calls));
    if !bad.is_empty() {
        note(&c.db, run["run_id"].as_str().unwrap_or(""), json!({"tool": "number_check", "unverified": bad})).await?;
    }
    Ok(Value::Object(run))
}

// ------------------------------------------------------------ the analytics assistant

const MAX_RESULT_CHARS: usize = 60_000;
const MAX_TOKENS: i64 = 16_000;
const ASK_SYSTEM: &str = include_str!("../assistant_system.txt");

/// One stateless MCP connection to a DIX service (JSON-RPC over HTTP POST /mcp).
struct McpPeer {
    service: &'static str,
    url: String,
    auth: Option<String>,
    http: reqwest::Client,
}

impl McpPeer {
    async fn rpc(&self, method: &str, params: Value) -> Result<Value, String> {
        let mut req = self
            .http
            .post(&self.url)
            .header("accept", "application/json, text/event-stream")
            .header("mcp-protocol-version", "2025-06-18")
            .json(&json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}));
        if let Some(a) = &self.auth {
            req = req.header("Authorization", a);
        }
        let r = req.send().await.map_err(|e| e.to_string())?;
        let status = r.status();
        let text = r.text().await.map_err(|e| e.to_string())?;
        if !status.is_success() {
            return Err(format!("HTTP {}", status.as_u16()));
        }
        // a JSON answer, or one server-sent event carrying it
        let body = text.lines().find_map(|l| l.strip_prefix("data:")).map(str::trim).unwrap_or(text.trim());
        let v: Value = serde_json::from_str(body).map_err(|e| e.to_string())?;
        if let Some(e) = v.get("error") {
            return Err(e["message"].as_str().unwrap_or("error").to_string());
        }
        Ok(v["result"].clone())
    }
}

struct Tool {
    peer: usize,
    name: String,
    description: String,
    schema: Value,
}

async fn mcp_tools(c: &Core, headers_auth: Option<String>) -> R<(Vec<McpPeer>, Vec<Tool>)> {
    let auth = headers_auth.or_else(|| c.settings.get("RPT_PEER_TOKEN").map(|t| format!("Bearer {t}")));
    let client = reqwest::Client::builder().timeout(Duration::from_secs(300)).connect_timeout(Duration::from_secs(30)).build().unwrap_or_default();
    let mut peers = vec![];
    for (service, base) in Peers::urls(c) {
        let Some(base) = base else { continue };
        let url = format!("{}/mcp", base.trim_end_matches('/'));
        let p = McpPeer { service, url: url.clone(), auth: auth.clone(), http: client.clone() };
        p.rpc("initialize", json!({"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "dix-rpt", "version": "0.1.0"}}))
            .await
            .map_err(|e| AiError::Peer(format!("{service} MCP server at {url} is not reachable ({e})")))?;
        peers.push(p);
    }
    if peers.is_empty() {
        return Err(AiError::Peer("no DIX MCP server is configured (RPT_GEO_URL, RPT_DMG_URL, RPT_REF_URL)".into()));
    }
    let mut tools: Vec<Tool> = vec![];
    for (i, p) in peers.iter().enumerate() {
        let listed = p.rpc("tools/list", json!({})).await.map_err(|e| AiError::Peer(format!("{} MCP server: {e}", p.service)))?;
        for t in listed["tools"].as_array().into_iter().flatten() {
            let name = t["name"].as_str().unwrap_or("").to_string();
            if tools.iter().any(|x| x.name == name) {
                continue;
            }
            tools.push(Tool { peer: i, name, description: t["description"].as_str().unwrap_or("").to_string(), schema: t["inputSchema"].clone() });
        }
    }
    Ok((peers, tools))
}

fn trace(peers: &[McpPeer], tools: &[Tool], name: &str, args: &Value, extra: Value) -> Value {
    let text = serde_json::to_string(args).unwrap_or_default();
    let shown = if text.chars().count() <= 400 { text } else { format!("{}...", text.chars().take(400).collect::<String>()) };
    let service = tools.iter().find(|t| t.name == name).map(|t| peers[t.peer].service).unwrap_or("?");
    let mut t = json!({"service": service, "tool": name, "arguments": shown});
    if let (Some(m), Some(e)) = (t.as_object_mut(), extra.as_object()) {
        m.extend(e.clone());
    }
    t
}

/// Runs one MCP tool; errors go back to the model as text. (text, is_error)
async fn call_tool(peers: &[McpPeer], tools: &[Tool], name: &str, args: &Value, log: &mut Vec<Value>) -> (String, bool) {
    let Some(t) = tools.iter().find(|t| t.name == name) else {
        log.push(trace(peers, tools, name, args, json!({"is_error": true})));
        let mut names: Vec<&str> = tools.iter().map(|t| t.name.as_str()).collect();
        names.sort();
        return (format!("Unknown tool '{name}'. Available: {}", names.join(", ")), true);
    };
    let (text, is_error) = match peers[t.peer].rpc("tools/call", json!({"name": name, "arguments": args})).await {
        Ok(r) => (r["content"].as_array().into_iter().flatten().map(|c| c["text"].as_str().unwrap_or("")).collect::<Vec<_>>().join("\n"), r["isError"] == true),
        Err(e) => (format!("Tool error: {e}"), true),
    };
    log.push(trace(peers, tools, name, args, json!({"is_error": is_error, "chars": text.chars().count()})));
    if text.chars().count() <= MAX_RESULT_CHARS { (text, is_error) } else { (format!("{}\n... (cut)", text.chars().take(MAX_RESULT_CHARS).collect::<String>()), is_error) }
}

/// Adaptive thinking exists from Claude 4.6 on.
fn adaptive_thinking(model: &str) -> bool {
    static N: LazyLock<fancy_regex::Regex> = LazyLock::new(|| fancy_regex::Regex::new(r"-(\d+)(?=-|$)").unwrap());
    if !model.starts_with("claude-") {
        return false;
    }
    let nums: Vec<String> = N.captures_iter(model).flatten().map(|c| c[1].to_string()).collect();
    let Some(major) = nums.first().and_then(|n| n.parse::<i64>().ok()) else { return false };
    let minor = nums.get(1).filter(|n| n.len() <= 2).and_then(|n| n.parse::<i64>().ok()).unwrap_or(0);
    (major, minor) >= (4, 6)
}

async fn run_anthropic(c: &Core, model: &str, prompt: &str, peers: &[McpPeer], tools: &[Tool], max_turns: i64, log: &mut Vec<Value>) -> R<(String, i64, i64, String)> {
    let url = "https://api.anthropic.com/v1/messages";
    let defs: Vec<Value> = tools.iter().map(|t| json!({"name": t.name, "description": t.description, "input_schema": t.schema})).collect();
    let mut messages = vec![json!({"role": "user", "content": prompt})];
    let (mut tin, mut tout) = (0i64, 0i64);
    let mut last: Option<Value> = None;
    for _ in 0..max_turns.max(1) {
        let mut body = json!({"model": model, "max_tokens": MAX_TOKENS, "system": ASK_SYSTEM, "tools": defs, "messages": messages});
        if adaptive_thinking(model) {
            body["thinking"] = json!({"type": "adaptive"});
        }
        let msg = post(http().post(url).header("x-api-key", c.settings.get("ANTHROPIC_API_KEY").unwrap_or_default()).header("anthropic-version", "2023-06-01").json(&body), url).await?;
        tin += msg["usage"]["input_tokens"].as_i64().unwrap_or(0) + msg["usage"]["cache_read_input_tokens"].as_i64().unwrap_or(0);
        tout += msg["usage"]["output_tokens"].as_i64().unwrap_or(0);
        let content = msg["content"].as_array().cloned().unwrap_or_default();
        let uses: Vec<&Value> = content.iter().filter(|b| b["type"] == "tool_use").collect();
        log.extend(uses.iter().map(|b| trace(peers, tools, b["name"].as_str().unwrap_or(""), &b["input"], json!({}))));
        let stop = msg["stop_reason"].as_str().unwrap_or("").to_string();
        last = Some(msg.clone());
        if stop != "tool_use" {
            break;
        }
        messages.push(json!({"role": "assistant", "content": content}));
        let mut results = vec![];
        let mut scratch = vec![];
        for b in uses {
            let (text, is_error) = call_tool(peers, tools, b["name"].as_str().unwrap_or(""), &b["input"], &mut scratch).await;
            results.push(json!({"type": "tool_result", "tool_use_id": b["id"], "content": text, "is_error": is_error}));
        }
        messages.push(json!({"role": "user", "content": results}));
    }
    let Some(fin) = last else { return Err(AiError::Bad("no answer from the model".into())) };
    if fin["stop_reason"] == "refusal" {
        return Err(AiError::Bad("the model declined to answer this question".into()));
    }
    let mut answer = fin["content"].as_array().into_iter().flatten().filter(|b| b["type"] == "text").map(|b| b["text"].as_str().unwrap_or("")).collect::<Vec<_>>().join("\n").trim().to_string();
    if fin["stop_reason"] == "tool_use" {
        answer += &format!("\n\n_(stopped after {max_turns} steps; the answer may be incomplete)_");
    }
    Ok((answer, tin, tout, fin["model"].as_str().unwrap_or(model).to_string()))
}

async fn run_chat(c: &Core, provider: &str, model: &str, prompt: &str, peers: &[McpPeer], tools: &[Tool], max_turns: i64, log: &mut Vec<Value>) -> R<(String, i64, i64, String)> {
    let functions: Vec<Value> = tools
        .iter()
        .map(|t| json!({"type": "function", "function": {"name": t.name, "description": t.description.chars().take(1024).collect::<String>(),
            "parameters": if t.schema.is_null() { json!({"type": "object", "properties": {}}) } else { t.schema.clone() }}}))
        .collect();
    let mut messages = vec![json!({"role": "system", "content": ASK_SYSTEM}), json!({"role": "user", "content": prompt})];
    let (mut tin, mut tout) = (0i64, 0i64);
    let h = http();
    for _ in 0..max_turns {
        let (data, msg, used) = if provider == "openai" {
            let url = "https://api.openai.com/v1/chat/completions";
            let d = post(h.post(url).bearer_auth(c.settings.get("OPENAI_API_KEY").unwrap_or_default())
                .json(&json!({"model": model, "messages": messages, "tools": functions, "max_completion_tokens": MAX_TOKENS})), url).await?;
            tin += d["usage"]["prompt_tokens"].as_i64().unwrap_or(0);
            tout += d["usage"]["completion_tokens"].as_i64().unwrap_or(0);
            let m = d["choices"][0]["message"].clone();
            let used = d["model"].as_str().unwrap_or(model).to_string();
            (d, m, used)
        } else {
            let url = format!("{}/api/chat", c.settings.get("OLLAMA_URL").unwrap_or_default().trim_end_matches('/'));
            let d = post(h.post(&url).json(&json!({"model": model, "messages": messages, "tools": functions, "stream": false})), &url).await?;
            tin += d["prompt_eval_count"].as_i64().unwrap_or(0);
            tout += d["eval_count"].as_i64().unwrap_or(0);
            let m = d.get("message").cloned().unwrap_or(json!({}));
            (d, m, model.to_string())
        };
        let _ = data;
        let calls = msg["tool_calls"].as_array().cloned().unwrap_or_default();
        if calls.is_empty() {
            return Ok((msg["content"].as_str().unwrap_or("").trim().to_string(), tin, tout, used));
        }
        messages.push(msg.clone());
        for call in calls {
            let name = call["function"]["name"].as_str().unwrap_or("").to_string();
            let args = match &call["function"]["arguments"] {
                Value::String(s) => serde_json::from_str(if s.is_empty() { "{}" } else { s }).unwrap_or(json!({})),
                Value::Null => json!({}),
                v => v.clone(),
            };
            let (text, _) = call_tool(peers, tools, &name, &args, log).await;
            messages.push(if provider == "openai" {
                json!({"role": "tool", "tool_call_id": call["id"], "content": text})
            } else {
                json!({"role": "tool", "content": text, "tool_name": name})
            });
        }
    }
    Ok((format!("_(stopped after {max_turns} steps without a final answer)_"), tin, tout, model.to_string()))
}

static VIEW_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)```dix-view\s*(\{.*?\})\s*```").unwrap());

/// Splits the dix-view block off the answer; keeps only known keys with valid values.
pub fn extract_view(answer: &str) -> (String, Option<Value>) {
    let Some(m) = VIEW_RE.captures(answer) else { return (answer.trim().to_string(), None) };
    let text = VIEW_RE.replace_all(answer, "").trim().to_string();
    let Ok(raw) = serde_json::from_str::<Value>(&m[1]) else { return (text, None) };
    let mut view = Map::new();
    if let Some(t) = raw["target"].as_str().filter(|t| ["assets", "human", "sectors", "economic", "dsi"].contains(t)) {
        view.insert("target".into(), json!(t));
    }
    for key in ["hips_ids", "geo_ids", "sector_ids", "asset_ids", "human_effect_ids"] {
        if let Some(a) = raw[key].as_array() {
            view.insert(key.into(), json!(a.iter().filter(|v| !(v.is_null() || v.as_str() == Some(""))).map(python_str).collect::<Vec<_>>()));
        }
    }
    static DATE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\d{4}-\d{2}-\d{2}$").unwrap());
    for key in ["date_from", "date_to"] {
        if let Some(d) = raw[key].as_str().filter(|d| DATE.is_match(d)) {
            view.insert(key.into(), json!(d));
        }
    }
    let hl = &raw["hazard_level"];
    if let Some(l) = hl.as_i64().filter(|l| (1..=3).contains(l)).or_else(|| hl.as_str().and_then(|s| ["1", "2", "3"].contains(&s).then(|| s.parse().unwrap()))) {
        view.insert("hazard_level".into(), json!(l));
    }
    let gl = &raw["geo_level"];
    if (gl.is_i64() || gl.is_string()) && !python_str(gl).trim().is_empty() {
        view.insert("geo_level".into(), json!(python_str(gl).trim()));
    }
    static WORDS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z_,]{1,60}$").unwrap());
    for key in ["temporal_bucket", "metric", "currency", "reg_id"] {
        if let Some(v) = raw[key].as_str().filter(|v| WORDS.is_match(v)) {
            view.insert(key.into(), json!(v));
        }
    }
    (text, (!view.is_empty()).then_some(Value::Object(view)))
}

/// Answers one dashboard question with the DIX MCP tools; logged as an 'ask' run.
pub async fn ask(c: &Core, auth: Option<String>, question: &str, context: &Value, provider: &str, model: Option<&str>, max_turns: i64) -> R<Value> {
    let conf = enabled(c, provider, true)?;
    let model = model.filter(|m| !m.is_empty()).map(str::to_string).unwrap_or_else(|| conf["model"].as_str().unwrap_or("").to_string());
    let prompt = format!("DASHBOARD = {}\n\nQUESTION: {question}", dix_common::jsonx::py_dumps_unicode(context));
    let (peers, tools) = mcp_tools(c, auth).await?;
    let mut log = vec![];
    let (answer, tin, tout, used) = if provider == "anthropic" {
        run_anthropic(c, &model, &prompt, &peers, &tools, max_turns, &mut log).await?
    } else {
        run_chat(c, provider, &model, &prompt, &peers, &tools, max_turns, &mut log).await?
    };
    let (answer, view) = extract_view(&answer);
    let run = record_run(&c.db, "ask", provider, &used, question, &answer, json!(tin), json!(tout),
        Ctx { inputs: Some(json!({"context": context, "view": view})), rep_id: None, sct_id: None, tools_called: Some(json!(log)) }).await?;
    Ok(json!({"run_id": run["run_id"], "status": run["status"], "provider": provider, "model": used, "answer": answer, "view": view,
              "tools_called": log, "tokens_in": tin, "tokens_out": tout}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn number_check() {
        let n = numbers_in_text("Deaths rose to 2.5 million; 1,234 houses and 3,5 km");
        assert_eq!(n[0].1, 2_500_000.0);
        assert_eq!(n[1].1, 1234.0);
        assert_eq!(n[2].1, 3.5);
        let bad = unverified_numbers("There were 1,235 deaths in 2020 and 4 floods", &json!({"deaths": 1234.4}), "");
        assert_eq!(bad, vec!["1,235"]);
        assert!(adaptive_thinking("claude-opus-5-5") && !adaptive_thinking("claude-sonnet-4-5"));
        let (t, v) = extract_view("Answer\n```dix-view\n{\"target\": \"human\", \"hazard_level\": \"2\", \"x\": 1}\n```");
        assert_eq!(t, "Answer");
        assert_eq!(v.unwrap(), json!({"target": "human", "hazard_level": 2}));
    }
}
