// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Scenarios. A scenario starts from one query of its section, applies one function and,
// for each $REF lookup of the function, the reference dataset chosen to fulfil it (the datasets offered
// are those with values for the query's places). It shows only as a table: one row per place and year
// of the query (Damages table by geography and year), Date, Place and the function's value there.
// Function arguments: geoid and year are the row's; any other is the query's value in the row unless
// bound to another assets metric of the query or to a fixed value. Integrating stores only
// {kind, sce_id} under the query, so the table is recomputed on every read like any other result.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use dix_common::app::Core;
use dix_common::db::{Db, DbError, Row};
use dix_common::params;
use futures::future::BoxFuture;
use regex::Regex;
use serde_json::{Map, Value, json};
use tokio::sync::Mutex as AsyncMutex;

use crate::formula_eval::{FormulaError, PASS_THROUGH, Resolver, V, evaluate_formula};
use crate::formulas::{self, this_year};
use crate::models::resolve_target;
use crate::peers::{PeerError, Peers};
use crate::queries::{self as q, s};
use crate::results::{self, set};

const MAX_ROWS: i64 = 5000; // place-years a scenario table evaluates
const PAGE: i64 = 1000; // Damages table page

fn auto_arg(a: &str) -> Option<&'static str> {
    match a {
        "geoid" => Some("query_geo"),
        "year" => Some("query_year"),
        _ => None,
    }
}

pub enum ScenarioError {
    Bad(String),      // 400
    NotFound(String), // 404
    Db(DbError),
    Peer(PeerError),
}

impl From<DbError> for ScenarioError {
    fn from(e: DbError) -> Self {
        ScenarioError::Db(e)
    }
}
impl From<PeerError> for ScenarioError {
    fn from(e: PeerError) -> Self {
        ScenarioError::Peer(e)
    }
}

type R<T> = Result<T, ScenarioError>;

static REF_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"\$REF\(\s*['"]([^'"]+)['"]"#).unwrap());
static ARG_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"\$ARG\(\s*['"]([^'"]+)['"]"#).unwrap());

fn uniq(v: impl Iterator<Item = String>) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    for x in v {
        if !out.contains(&x) {
            out.push(x);
        }
    }
    out
}

/// The $REF ids and $ARG names a formula uses, in order of appearance.
pub fn formula_slots(formula: &Value) -> (Vec<String>, Vec<String>) {
    let empty = json!({});
    let text = dix_common::jsonx::py_dumps(if formula.is_null() { &empty } else { formula });
    (uniq(REF_RE.captures_iter(&text).map(|c| c[1].to_string())), uniq(ARG_RE.captures_iter(&text).map(|c| c[1].to_string())))
}

static SPANS: LazyLock<Mutex<Option<(Instant, HashMap<String, (i64, i64)>)>>> = LazyLock::new(|| Mutex::new(None));

async fn year_spans(db: &Db) -> R<HashMap<String, (i64, i64)>> {
    if let Some((at, d)) = SPANS.lock().unwrap().as_ref()
        && at.elapsed() < Duration::from_secs(600)
    {
        return Ok(d.clone());
    }
    let d = q::reference_year_spans(db).await?;
    *SPANS.lock().unwrap() = Some((Instant::now(), d.clone()));
    Ok(d)
}

fn year_range(query: &Value) -> (i64, i64) {
    let y = |k: &str| query.get(k).and_then(Value::as_str).filter(|x| !x.is_empty()).and_then(|x| x.get(..4)).and_then(|x| x.parse().ok());
    (y("date_from").unwrap_or(1900), y("date_to").unwrap_or_else(this_year))
}

async fn region(c: &Core, qry: &Row) -> R<String> {
    let row = c
        .db
        .one(
            "SELECT x.region_id FROM rpt.rpsections s JOIN rpt.rp_report_regions x USING (rep_id)
           WHERE s.sct_id = %s ORDER BY x.region_id LIMIT 1",
            &params![s(qry, "sct_id").unwrap_or_default()],
        )
        .await?;
    let from_query = qry.get("query").and_then(|q| q.get("reg_id")).and_then(Value::as_str).filter(|r| !r.is_empty()).map(str::to_string);
    Ok(from_query.or_else(|| row.and_then(|r| s(&r, "region_id"))).unwrap_or_else(|| c.settings.default_reg_id.clone()))
}

/// The query's places folded to the top-most chosen ones, else (nothing chosen) the region's country.
async fn places(db: &Db, query: &Value, reg_id: &str) -> R<Vec<String>> {
    let ids = uniq(query.get("geo_ids").and_then(Value::as_array).into_iter().flatten().filter_map(|g| g.as_str().map(str::to_string)));
    if !ids.is_empty() {
        return Ok(ids.iter().filter(|g| !ids.iter().any(|o| o != *g && g.starts_with(o.as_str()))).cloned().collect());
    }
    let row = db.one("SELECT guuid FROM geo.layer_data WHERE lay_id = %s LIMIT 1", &params![format!("{reg_id}_country")]).await?;
    Ok(row.and_then(|r| s(&r, "guuid")).into_iter().collect())
}

/// The query's geographic level; else the level of its places; else the first admin level.
fn geo_level(query: &Value, places: &[String]) -> Value {
    let gl = query.get("geo_level").cloned().unwrap_or(Value::Null);
    if !(gl.is_null() || gl.as_str() == Some("")) {
        return gl;
    }
    let has_ids = query.get("geo_ids").and_then(Value::as_array).is_some_and(|a| !a.is_empty());
    if has_ids && !places.is_empty() {
        return json!(places.iter().map(|g| g.chars().count() as i64 / 5 - 1).min().unwrap_or(1));
    }
    json!(1)
}

async fn query_of(db: &Db, sct_id: &str, qry_id: Option<&str>) -> R<Row> {
    let qry = match qry_id.filter(|x| !x.is_empty()) {
        Some(id) => q::get_query(db, id).await?,
        None => None,
    };
    match qry {
        Some(x) if s(&x, "sct_id").as_deref() == Some(sct_id) => Ok(x),
        _ => Err(ScenarioError::Bad("Choose a query of this section for the scenario".into())),
    }
}

// ------------------------------------------------------------ the choices

/// Words of 3+ letters, a final 's' dropped (prices ~ price).
fn words(text: &str) -> std::collections::HashSet<String> {
    static W: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[a-z]{3,}").unwrap());
    W.find_iter(&text.to_lowercase()).map(|m| depl(m.as_str())).collect()
}

fn depl(w: &str) -> String {
    if w.chars().count() > 3 && w.ends_with('s') { w[..w.len() - 1].to_string() } else { w.to_string() }
}

/// Words of the $REF id the dataset's id or name shares, and the dataset id's other words.
fn match_slot(slot: &str, r: &Row) -> (i64, i64) {
    let want = words(&slot.replace('_', " "));
    let id = s(r, "ref_id").unwrap_or_default();
    let mut refw = words(&id.replace('_', " "));
    refw.extend(words(&s(r, "name").unwrap_or_default()));
    let shared = want.intersection(&refw).count() as i64;
    static T: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[a-z0-9]+").unwrap());
    let tokens: std::collections::HashSet<String> = T.find_iter(&id.to_lowercase()).map(|m| depl(m.as_str())).collect();
    (shared, if shared > 0 { tokens.difference(&want).count() as i64 } else { 0 })
}

/// What the scenario form offers once a query and a function are chosen: for each $REF of the
/// function, the reference datasets with values for the query's places, and the function's arguments.
pub async fn candidates(c: &Core, fnc_id: &str, qry_id: &str) -> R<Value> {
    let db = &c.db;
    let fnc = q::get_function(db, fnc_id).await?.ok_or_else(|| ScenarioError::NotFound(format!("Function '{fnc_id}' not found")))?;
    let qry = q::get_query(db, qry_id).await?.ok_or_else(|| ScenarioError::NotFound(format!("Query '{qry_id}' not found")))?;
    let query = qry.get("query").filter(|x| x.is_object()).cloned().unwrap_or(json!({}));
    let places = places(db, &query, &region(c, &qry).await?).await?;
    let (y_from, y_to) = year_range(&query);
    let (ref_slots, args) = formula_slots(fnc.get("formula").unwrap_or(&Value::Null));
    let covering = if !ref_slots.is_empty() && !places.is_empty() { q::reference_coverage(db, places.clone()).await? } else { vec![] };
    let spans = if covering.is_empty() { HashMap::new() } else { year_spans(db).await? };
    let mut slots = vec![];
    for slot in &ref_slots {
        let mut opts: Vec<(Map<String, Value>, (bool, i64, i64, i64, i64, bool, String))> = covering
            .iter()
            .map(|r| {
                let id = s(r, "ref_id").unwrap_or_default();
                let span = spans.get(&id).copied();
                let overlaps = span.is_some_and(|(y0, y1)| y0 <= y_to && y1 >= y_from);
                let (shared, extra) = match_slot(slot, r);
                let num = |k: &str| r.get(k).and_then(Value::as_i64).unwrap_or(0);
                let o = json!({"ref_id": id, "name": r.get("name"), "metric": r.get("metric"), "reftype": r.get("reftype"),
                    "places": r.get("places"), "places_own": r.get("places_own"), "year_from": span.map(|x| x.0), "year_to": span.map(|x| x.1),
                    "years_overlap": overlaps, "match": shared});
                let key = (id != *slot, -shared, extra, -num("places_own"), -num("places"), !overlaps, s(r, "name").unwrap_or_default());
                (o.as_object().cloned().unwrap(), key)
            })
            .collect();
        opts.sort_by(|a, b| a.1.cmp(&b.1));
        slots.push(json!({"ref": slot, "candidates": opts.into_iter().map(|(o, _)| o).collect::<Vec<_>>()}));
    }
    Ok(json!({"fnc_id": fnc_id, "fnc_name": fnc.get("name"), "qry_id": qry_id, "query_name": qry.get("name"),
              "places": places.len(), "years": [y_from, y_to], "slots": slots,
              "args": args.iter().map(|a| json!({"arg": a, "auto": auto_arg(a)})).collect::<Vec<_>>()}))
}

/// Validates a scenario detail against its section, function and references; fills ref_id.
pub async fn check_detail(db: &Db, sce: &Row, body: &Value) -> R<Map<String, Value>> {
    let fnc_id = body["fnc_id"].as_str().unwrap_or("").to_string();
    let fnc = q::get_function(db, &fnc_id).await?.ok_or_else(|| ScenarioError::Bad(format!("Function '{fnc_id}' not found")))?;
    let mut links = body["links"].as_object().cloned().unwrap_or_default();
    query_of(db, &s(sce, "sct_id").unwrap_or_default(), links.get("qry_id").and_then(Value::as_str)).await?;
    let (ref_slots, _) = formula_slots(fnc.get("formula").unwrap_or(&Value::Null));
    let refs: Map<String, Value> = links
        .get("refs")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter(|(k, v)| ref_slots.contains(k) && crate::truthy(v))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    let missing: Vec<&String> = ref_slots.iter().filter(|x| !refs.contains_key(*x)).collect();
    if !missing.is_empty() {
        return Err(ScenarioError::Bad(format!("Choose a reference dataset for {}", missing.iter().map(|x| x.as_str()).collect::<Vec<_>>().join(", "))));
    }
    let ids: Vec<String> = refs.values().filter_map(|v| v.as_str().map(str::to_string)).collect();
    let names = q::reference_names(db, ids.clone()).await?;
    if let Some(u) = ids.iter().find(|r| !names.contains_key(*r)) {
        return Err(ScenarioError::Bad(format!("Reference '{u}' not found")));
    }
    let first = refs.values().next().cloned().unwrap_or(Value::Null);
    links.insert("refs".into(), Value::Object(refs));
    let mut result = links.get("result").and_then(Value::as_object).cloned().unwrap_or_default();
    result.insert("kind".into(), json!("table"));
    links.insert("result".into(), Value::Object(result));
    Ok(json!({"fnc_id": fnc_id, "ref_id": first, "links": links}).as_object().cloned().unwrap())
}

// -------------------------------------------------------------- the table

#[derive(Clone)]
struct PlaceYear {
    geo_id: String,
    place: Value,
    year: i64,
    value: Value,
}

fn thousands(n: i64) -> String {
    let t = n.abs().to_string();
    let mut out = String::new();
    for (i, ch) in t.chars().enumerate() {
        if i > 0 && (t.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(ch);
    }
    if n < 0 { format!("-{out}") } else { out }
}

/// The query's value per place (at its level) and year, from the Damages table.
async fn rows(peers: &Peers, query: &Value, places: &[String], metric: Option<&str>) -> R<Vec<PlaceYear>> {
    let target = resolve_target(query);
    let mut params = results::filters(query);
    set(&mut params, "geo_level", geo_level(query, places));
    set(&mut params, "temporal_bucket", json!("year"));
    set(&mut params, "limit", json!(PAGE));
    set(&mut params, "order", json!("parts"));
    if let Some(m) = metric.filter(|m| !m.is_empty())
        && target == "assets"
    {
        set(&mut params, "metric", json!(m));
    }
    let has_ids = query.get("geo_ids").and_then(Value::as_array).is_some_and(|a| !a.is_empty());
    if !has_ids && !places.is_empty() {
        set(&mut params, "geo_ids", json!(places.join(",")));
    }
    let (mut out, mut offset) = (vec![], 0i64);
    loop {
        let mut p = params.clone();
        set(&mut p, "offset", json!(offset));
        let data = peers.damages(&format!("analysis/{target}/table"), &p).await?;
        let total = data.get("total_count").and_then(Value::as_i64).unwrap_or(0);
        if total > MAX_ROWS {
            return Err(ScenarioError::Bad(format!(
                "The query gives {} place-years (at most {}): choose fewer places, a higher geographic level or fewer years",
                thousands(total),
                thousands(MAX_ROWS)
            )));
        }
        out.extend(data.get("rows").and_then(Value::as_array).cloned().unwrap_or_default());
        offset += PAGE;
        if offset >= total {
            break;
        }
    }
    Ok(out
        .into_iter()
        .filter_map(|r| {
            let y = crate::peers::python_str(&r["ids"][1]);
            (!y.is_empty() && y.chars().all(|c| c.is_ascii_digit())).then(|| PlaceYear {
                geo_id: crate::peers::python_str(&r["ids"][0]),
                place: r["parts"][0].clone(),
                year: y.parse().unwrap_or(0),
                value: r["value"].clone(),
            })
        })
        .collect())
}

/// The line closing a scenario's table: the function and the reference datasets it used.
pub fn source_note(function: &Value, references: &[Value]) -> String {
    let cit = function.get("citation").and_then(Value::as_str).filter(|c| !c.is_empty()).map(|c| format!(" ({c})")).unwrap_or_default();
    let used = uniq(references.iter().map(|r| format!("{} ({})", crate::peers::python_str(&r["name"]), crate::peers::python_str(&r["ref_id"]))));
    let refs = if used.is_empty() {
        String::new()
    } else {
        format!(" Reference{}: {}.", if used.len() > 1 { "s" } else { "" }, used.join("; "))
    };
    format!("Function: {}{cit}.{refs}", crate::peers::python_str(&function["name"]))
}

/// $ARG and $REF for one row of the scenario table.
struct RowResolver<'a> {
    db: &'a Db,
    peers: &'a Peers,
    query: &'a Value,
    places: &'a [String],
    row: PlaceYear,
    bindings: &'a Map<String, Value>,
    refs: &'a Map<String, Value>,
    by_metric: &'a AsyncMutex<HashMap<String, HashMap<(String, i64), Value>>>,
    cache: &'a AsyncMutex<HashMap<String, Result<V, FormulaError>>>,
}

impl Resolver for RowResolver<'_> {
    fn arg<'b>(&'b self, key: &'b V) -> BoxFuture<'b, Result<V, FormulaError>> {
        Box::pin(async move {
            let k = key.py_str();
            let b = self.bindings.get(&k).filter(|b| crate::truthy(b)).cloned().unwrap_or_else(|| json!({"source": auto_arg(&k).unwrap_or("query_value")}));
            let src = b.get("source").and_then(Value::as_str).unwrap_or("");
            Ok(match src {
                "query_geo" => V::Str(self.row.geo_id.clone()),
                "query_year" => V::Int(self.row.year),
                "value" => V::from_json(b.get("value").unwrap_or(&Value::Null)),
                "query_metric" if b.get("metric").is_some_and(crate::truthy) => {
                    let m = b["metric"].as_str().unwrap_or("").to_string();
                    let mut cache = self.by_metric.lock().await;
                    if !cache.contains_key(&m) {
                        let rs = rows(self.peers, self.query, self.places, Some(&m)).await.map_err(|e| FormulaError(format!("{PASS_THROUGH}{}", scenario_message(&e))))?;
                        cache.insert(m.clone(), rs.into_iter().map(|r| ((r.geo_id, r.year), r.value)).collect());
                    }
                    V::from_json(cache[&m].get(&(self.row.geo_id.clone(), self.row.year)).unwrap_or(&Value::Null))
                }
                _ => V::from_json(&self.row.value),
            })
        })
    }

    fn reference<'b>(&'b self, args: Vec<V>) -> BoxFuture<'b, Result<V, FormulaError>> {
        Box::pin(async move {
            let slot = args[0].py_str();
            let geo = args.get(1).cloned().unwrap_or_else(|| V::Str(self.row.geo_id.clone()));
            let year = args.get(2).cloned().unwrap_or(V::Int(self.row.year));
            let key = format!("{slot}\u{1f}{}\u{1f}{}", geo.py_str(), year.py_str());
            let mut cache = self.cache.lock().await;
            if !cache.contains_key(&key) {
                let ref_id = self.refs.get(&slot).and_then(Value::as_str).map(str::to_string).unwrap_or(slot.clone());
                let v = formulas::ref_value(self.db, self.peers, &ref_id, &geo, &year).await;
                cache.insert(key.clone(), v);
            }
            cache[&key].clone()
        })
    }
}

pub fn scenario_message(e: &ScenarioError) -> String {
    match e {
        ScenarioError::Bad(m) | ScenarioError::NotFound(m) => m.clone(),
        ScenarioError::Db(e) => e.0.clone(),
        ScenarioError::Peer(e) => e.0.clone(),
    }
}

/// Computes (never stores) a scenario's table: Date, Place, Value.
pub async fn run(c: &Core, peers: &Peers, sce_id: &str) -> R<Value> {
    let db = &c.db;
    let sce = q::get_scenario(db, sce_id).await?.ok_or_else(|| ScenarioError::NotFound(format!("Scenario '{sce_id}' not found")))?;
    let detail = sce.get("detail").filter(|d| d.is_object()).cloned().unwrap_or(json!({}));
    let links = detail.get("links").filter(|l| l.is_object()).cloned().unwrap_or(json!({}));
    let fnc_id = detail.get("fnc_id").and_then(Value::as_str).filter(|x| !x.is_empty());
    let qry_id = links.get("qry_id").and_then(Value::as_str).filter(|x| !x.is_empty());
    let (Some(fnc_id), Some(qry_id)) = (fnc_id, qry_id) else {
        return Err(ScenarioError::Bad("Edit the scenario: choose a query and a function".into()));
    };
    let fnc = q::get_function(db, fnc_id).await?.ok_or_else(|| ScenarioError::Bad(format!("Function '{fnc_id}' not found")))?;
    let qry = query_of(db, &s(&sce, "sct_id").unwrap_or_default(), Some(qry_id)).await?;
    let query = qry.get("query").filter(|x| x.is_object()).cloned().unwrap_or(json!({}));
    let formula = fnc.get("formula").filter(|f| !f.is_null()).cloned().unwrap_or(json!({}));
    let (ref_slots, _) = formula_slots(&formula);
    let refs = links.get("refs").and_then(Value::as_object).cloned().unwrap_or_default();
    let missing: Vec<&String> = ref_slots.iter().filter(|x| !refs.get(*x).is_some_and(crate::truthy)).collect();
    if !missing.is_empty() {
        return Err(ScenarioError::Bad(format!("Edit the scenario: choose a reference dataset for {}", missing.iter().map(|x| x.as_str()).collect::<Vec<_>>().join(", "))));
    }
    let names = q::reference_names(db, refs.values().filter_map(|v| v.as_str().map(str::to_string)).collect()).await?;
    let places = places(db, &query, &region(c, &qry).await?).await?;
    let table_rows = rows(peers, &query, &places, None).await?;
    let bindings = links.get("arg_bindings").and_then(Value::as_object).cloned().unwrap_or_default();
    let by_metric = AsyncMutex::new(HashMap::new());
    let cache = AsyncMutex::new(HashMap::new());
    let (mut out, mut errors) = (vec![], vec![]);
    for row in &table_rows {
        let res = RowResolver { db, peers, query: &query, places: &places, row: row.clone(), bindings: &bindings, refs: &refs, by_metric: &by_metric, cache: &cache };
        let mut value = Value::Null;
        match evaluate_formula(&formula, this_year(), &res).await {
            Ok(stages) => match stages.get("finalCalculations").and_then(Value::as_object).filter(|m| !m.is_empty()) {
                Some(f) => value = f.values().next().cloned().unwrap_or(Value::Null),
                None => errors.push(format!("{} {}: the function has no finalCalculations to read a result from", crate::peers::python_str(&row.place), row.year)),
            },
            Err(e) => errors.push(format!("{} {}: {}", crate::peers::python_str(&row.place), row.year, e.clean())),
        }
        out.push(json!({"parts": [row.year.to_string(), row.place], "value": value}));
    }
    if !table_rows.is_empty() && errors.len() == table_rows.len() {
        return Err(ScenarioError::Bad(errors[0].clone()));
    }
    out.sort_by(|a, b| {
        let k = |r: &Value| (crate::peers::python_str(&r["parts"][0]), crate::peers::python_str(&r["parts"][1]));
        k(a).cmp(&k(b))
    });
    let name_of = |id: &str| names.get(id).cloned().unwrap_or(id.to_string());
    let used = uniq(ref_slots.iter().map(|x| name_of(refs[x].as_str().unwrap_or(""))));
    let fname = crate::peers::python_str(&fnc["name"]);
    let title = if used.is_empty() { fname.clone() } else { format!("{fname} · {}", used.join(", ")) };
    let cfg = links.get("result").filter(|r| r.is_object()).cloned().unwrap_or(json!({}));
    let function = json!({"fnc_id": fnc.get("fnc_id"), "name": fnc.get("name"), "citation": fnc.get("citation")});
    let references: Vec<Value> = ref_slots.iter().map(|x| {
        let id = refs[x].as_str().unwrap_or("").to_string();
        json!({"ref": x, "ref_id": id, "name": name_of(&id)})
    }).collect();
    let result_name = cfg.get("name").filter(|n| crate::truthy(n)).cloned().unwrap_or(json!(title));
    Ok(json!({"sce_id": sce_id, "result_kind": "table", "result_name": result_name, "title": title,
              "function": function, "source": source_note(&function, &references), "references": references,
              "query": {"qry_id": qry.get("qry_id"), "name": qry.get("name")},
              "rows": {"total_count": out.len(), "columns": ["Date", "Place"], "rows": out},
              "errors": errors.len(), "error": errors.first()}))
}

/// Runs the scenario (so a broken one is not integrated) and creates or updates its table under the
/// scenario's query; the style stores only the kind and sce_id, never the values.
pub async fn integrate(c: &Core, peers: &Peers, sce_id: &str, res_id: Option<&str>, description: Option<&str>) -> R<Value> {
    let computed = run(c, peers, sce_id).await?;
    let body = json!({"name": computed["result_name"], "description": description,
        "style": {"kind": "scenario_table", "sce_id": sce_id, "title": computed["title"]}});
    let body = body.as_object().cloned().unwrap();
    let qry_id = computed["query"]["qry_id"].as_str().unwrap_or("").to_string();
    let old = match res_id.filter(|r| !r.is_empty()) {
        Some(r) => q::get_result(&c.db, r).await?,
        None => None,
    };
    if let (Some(o), Some(r)) = (&old, res_id)
        && s(o, "qry_id").as_deref() == Some(qry_id.as_str())
    {
        return Ok(json!(q::save_result(&c.db, r, &body, None).await?));
    }
    if let (Some(_), Some(r)) = (&old, res_id) {
        q::delete_row(&c.db, "rpresults", "res_id", r).await?; // the scenario now starts from another query: its table moves there
    }
    Ok(json!(q::save_result(&c.db, &q::gen_id(&format!("{qry_id}_r_")), &body, Some(&qry_id)).await?))
}
