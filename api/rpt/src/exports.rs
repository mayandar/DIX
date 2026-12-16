// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Report exports. Every result is recomputed at export time (Damages for query results,
// the scenario for scenario results) and flattened to labelled rows. Formats: json (the report
// definition, importable again with new ids), markdown, html (standalone, printable to PDF from the
// browser as DIX_4 did) and csv (all result rows, long form).

use dix_common::app::Core;
use dix_common::db::DbError;
use serde_json::{Map, Value, json};

use crate::models::resolve_target;
use crate::peers::{Peers, python_str};
use crate::queries as q;
use crate::results::{self, ResultError};
use crate::scenarios;

const SPEC_FORMAT: &str = "dix-report";
const TABLE_ROWS: usize = 50; // rows per result in markdown / html; csv has them all

pub fn target_label(t: &str) -> Option<&'static str> {
    Some(match t {
        "assets" => "Damaged assets",
        "human" => "People affected",
        "sectors" => "Disruption (days)",
        "economic" => "Economic loss",
        "records" => "Records",
        "dsi" => "Disaster Severity Index",
        _ => return None,
    })
}

// --------------------------------------------------------------- data

/// {kind, columns, rows: [[label..., value]], error?} for one stored result, computed now.
pub async fn result_rows(c: &Core, peers: &Peers, res: &Value, query: &Value) -> Value {
    let style = res.get("style").filter(|s| s.is_object()).cloned().unwrap_or(json!({}));
    let kind = style.get("kind").and_then(Value::as_str).unwrap_or("").to_string();
    let computed: Result<(Value, String, Option<Value>), String> = if kind.starts_with("scenario_") {
        match scenarios::run(c, peers, style.get("sce_id").and_then(Value::as_str).unwrap_or("")).await {
            Ok(out) => Ok((out["rows"].clone(), out["result_kind"].as_str().unwrap_or("").to_string(), out.get("source").cloned())),
            Err(e) => Err(scenarios::scenario_message(&e)),
        }
    } else {
        let q = if query.is_object() { query.clone() } else { json!({}) };
        match results::result_data(peers, &q, &kind, 1000).await {
            Ok(d) => Ok((d, kind.clone(), None)),
            Err(ResultError::Bad(m)) => Err(m),
            Err(ResultError::Peer(e)) => Err(e.0),
        }
    };
    match computed {
        Err(e) => json!({"kind": kind, "columns": [], "rows": [], "error": e}),
        Ok((data, base, source)) => {
            let (columns, rows) = flatten(&base, &data);
            let mut out = json!({"kind": kind, "columns": columns, "rows": rows});
            if base == "map" {
                out["areas"] = Value::Array(map_areas(&data));
            }
            if let Some(s) = source.filter(crate::truthy) {
                out["source"] = s;
            }
            out
        }
    }
}

fn num_key(v: &Value) -> f64 {
    v.as_f64().unwrap_or(0.0)
}

/// Analysis or scenario rows of one result kind -> (column names, rows of labels + value).
pub fn flatten(kind: &str, data: &Value) -> (Vec<String>, Vec<Value>) {
    if kind == "table" {
        let cols: Vec<String> = data["columns"].as_array().into_iter().flatten().map(python_str).chain(["Value".to_string()]).collect();
        let rows = data["rows"].as_array().into_iter().flatten().map(|r| {
            let mut x = r["parts"].as_array().cloned().unwrap_or_default();
            x.push(r["value"].clone());
            Value::Array(x)
        });
        return (cols, rows.collect());
    }
    if kind == "figure" {
        // several variables: one total each ([{asset, value}])
        if let Some(a) = data.as_array() {
            return (vec!["Item".to_string(), "Value".to_string()], a.iter().map(|r| json!([r.get("asset").cloned().unwrap_or(Value::Null), r.get("value").cloned().unwrap_or(Value::Null)])).collect());
        }
        // the query's one total (Damages /total answers an object, not rows)
        return (vec!["Value".to_string()], vec![json!([data.get("value").cloned().unwrap_or(Value::Null)])]);
    }
    let data: Vec<Value> = data.as_array().cloned().unwrap_or_default();
    let item = |r: &Value| -> Value {
        let a = r.get("asset").cloned().unwrap_or(Value::Null);
        if crate::truthy(&a) { a } else { r.get("query_name").cloned().unwrap_or(Value::Null) }
    };
    let has_item = data.iter().any(|r| crate::truthy(&item(r)));
    let g = |r: &Value, k: &str| r.get(k).cloned().unwrap_or(Value::Null);
    let or = |a: Value, b: Value| if crate::truthy(&a) { a } else { b };
    let with_item = |first: Value, r: &Value| -> Value {
        let mut x = vec![first];
        if has_item {
            x.push(item(r));
        }
        x.push(g(r, "value"));
        Value::Array(x)
    };
    let (cols, rows): (Vec<&str>, Vec<Value>) = match kind {
        "map" => {
            let mut rows: Vec<Value> = data.iter().map(|r| with_item(or(g(r, "geo_name"), g(r, "geo_id")), r)).collect();
            rows.sort_by(|a, b| (-num_key(a.as_array().unwrap().last().unwrap())).partial_cmp(&-num_key(b.as_array().unwrap().last().unwrap())).unwrap_or(std::cmp::Ordering::Equal));
            (if has_item { vec!["Place", "Item"] } else { vec!["Place"] }, rows)
        }
        "distribution" => (if has_item { vec!["Place", "Item"] } else { vec!["Place"] }, data.iter().map(|r| with_item(g(r, "label"), r)).collect()),
        "hazard" => (if has_item { vec!["Hazard", "Item"] } else { vec!["Hazard"] }, data.iter().map(|r| with_item(or(g(r, "hips_name"), json!("not specified")), r)).collect()),
        "timeseries" => (
            if has_item { vec!["Period", "Series"] } else { vec!["Period"] },
            data.iter().map(|r| with_item(json!(python_str(&g(r, "bucket"))), r)).collect(),
        ),
        "sector" => (vec!["Group", "Item"], data.iter().map(|r| json!([g(r, "sector"), g(r, "asset"), g(r, "value")])).collect()),
        "figure" => (vec![], vec![]),
        _ => (vec![], vec![]),
    };
    (cols.into_iter().map(str::to_string).chain(["Value".to_string()]).collect(), rows)
}

/// The report tree with every result's data computed.
pub async fn collect(c: &Core, peers: &Peers, rep_id: &str) -> Result<Option<Value>, DbError> {
    let Some(mut rep) = q::get_report(&c.db, rep_id).await? else { return Ok(None) };
    for s in rep["sections"].as_array_mut().into_iter().flatten() {
        for x in s["queries"].as_array_mut().into_iter().flatten() {
            let query = x.get("query").cloned().unwrap_or(Value::Null);
            for r in x["results"].as_array_mut().into_iter().flatten() {
                let mut d = result_rows(c, peers, r, &query).await;
                if let Some(areas) = d.as_object_mut().and_then(|o| o.remove("areas")).and_then(|a| a.as_array().cloned()) {
                    let colors: Vec<String> = r["style"]["legend"]["colors"].as_array().map(|c| c.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
                    let shapes = geometries(peers, &areas).await;
                    let svg = map_svg(&areas, &shapes, &colors);
                    if !svg.is_empty() {
                        d["svg"] = json!(svg);
                    }
                }
                r["data"] = d;
            }
        }
    }
    Ok(Some(rep))
}

// --------------------------------------------------------------- maps

const MAP_COLORS: [&str; 5] = ["#ffffcc", "#c2e699", "#78c679", "#31a354", "#006837"];
const MAP_W: f64 = 640.0;

/// A map result's places as [geo_id, name, value], one series only (the first asset or human
/// effect, as the dashboard's report map draws it: a choropleth never mixes series).
pub fn map_areas(data: &Value) -> Vec<Value> {
    let rows = data.as_array().cloned().unwrap_or_default();
    let series = |r: &Value| r.get("asset_id").filter(|v| !v.is_null()).or_else(|| r.get("humaneff_id")).cloned().unwrap_or(Value::Null);
    let first = rows.first().map(series);
    rows.iter()
        .filter(|r| Some(series(r)) == first)
        .filter_map(|r| {
            let id = r.get("geo_id")?.as_str()?;
            let name = r.get("geo_name").filter(|v| crate::truthy(v)).cloned().unwrap_or(json!(id));
            Some(json!([id, name, r.get("value").cloned().unwrap_or(Value::Null)]))
        })
        .collect()
}

/// GeoJSON geometries of the places, from Geography (batches: GET URLs have a length limit).
async fn geometries(peers: &Peers, areas: &[Value]) -> Map<String, Value> {
    let ids: Vec<&str> = areas.iter().filter_map(|a| a[0].as_str()).collect();
    let mut out = Map::new();
    for chunk in ids.chunks(250) {
        let params = [("geo_ids".to_string(), json!(chunk.join(","))), ("simplify".to_string(), json!(0.0005))];
        if let Ok(fc) = peers.get("geography", "/geo/v1/geography/features", &params).await {
            for f in fc["features"].as_array().into_iter().flatten() {
                if let (Some(id), true) = (f["id"].as_str(), f["geometry"].is_object()) {
                    out.insert(id.to_string(), f["geometry"].clone());
                }
            }
        }
    }
    out
}

/// Quantile class limits, as the dashboard's computeBreaksFor.
fn breaks(values: &[f64], n: usize) -> Vec<f64> {
    let mut v: Vec<f64> = values.iter().copied().filter(|x| x.is_finite()).collect();
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    if v.is_empty() {
        return vec![0.0; n];
    }
    let mut out: Vec<f64> = (1..n).map(|i| v[((i as f64 / n as f64) * (v.len() - 1) as f64).floor() as usize]).collect();
    out.push(v[v.len() - 1]);
    out
}

fn rings(geom: &Value) -> Vec<&Vec<Value>> {
    let polys: Vec<&Value> = match geom["type"].as_str() {
        Some("Polygon") => vec![&geom["coordinates"]],
        Some("MultiPolygon") => geom["coordinates"].as_array().map(|p| p.iter().collect()).unwrap_or_default(),
        _ => vec![],
    };
    polys.into_iter().filter_map(Value::as_array).flatten().filter_map(Value::as_array).collect()
}

fn lon_lat(p: &Value) -> Option<(f64, f64)> {
    Some((p.get(0)?.as_f64()?, p.get(1)?.as_f64()?))
}

/// A choropleth as inline SVG (no scripts, no tiles: readable in the sandboxed public page) with
/// its legend; "" when no place has a shape. Colours: the result's legend colours, else the dashboard's.
pub fn map_svg(areas: &[Value], shapes: &Map<String, Value>, colors: &[String]) -> String {
    let colors: Vec<String> = if colors.is_empty() { MAP_COLORS.iter().map(|c| c.to_string()).collect() } else { colors.to_vec() };
    let drawn: Vec<(&Value, Vec<&Vec<Value>>)> = areas.iter().filter_map(|a| Some((a, rings(shapes.get(a[0].as_str()?)?)))).filter(|(_, r)| !r.is_empty()).collect();
    let pts = || drawn.iter().flat_map(|(_, r)| r.iter().flat_map(|ring| ring.iter().filter_map(lon_lat)));
    let (mut x0, mut y0, mut x1, mut y1) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
    for (x, y) in pts() {
        (x0, y0, x1, y1) = (x0.min(x), y0.min(y), x1.max(x), y1.max(y));
    }
    if drawn.is_empty() || x0 > x1 {
        return String::new();
    }
    // equirectangular, longitudes narrowed by the middle latitude's cosine
    let k = ((y0 + y1) / 2.0).to_radians().cos().max(0.1);
    let scale = MAP_W / ((x1 - x0) * k).max(1e-9);
    let h = ((y1 - y0) * scale).clamp(80.0, 640.0);
    let scale = scale.min(h / (y1 - y0).max(1e-9));
    let xoff = (MAP_W - (x1 - x0) * k * scale) / 2.0;
    let values: Vec<f64> = drawn.iter().filter_map(|(a, _)| a[2].as_f64()).collect();
    let br = breaks(&values, colors.len());
    let color = |v: Option<f64>| match v {
        None => "#cccccc".to_string(),
        Some(v) => colors[br.iter().position(|b| v <= *b).unwrap_or(colors.len() - 1)].clone(),
    };
    let mut paths = String::new();
    for (a, rs) in &drawn {
        let mut d = String::new();
        for ring in rs {
            let mut last = String::new();
            for (i, (x, y)) in ring.iter().filter_map(lon_lat).enumerate() {
                let p = format!("{:.1} {:.1}", xoff + (x - x0) * k * scale, (y1 - y) * scale);
                if p != last {
                    d += if i == 0 { "M" } else { "L" };
                    d += &p;
                    last = p;
                }
            }
            d += "Z";
        }
        paths += &format!(
            "<path d=\"{d}\" fill=\"{}\"><title>{}: {}</title></path>",
            esc(&color(a[2].as_f64())),
            esc(&python_str(&a[1])),
            num(&a[2])
        );
    }
    let low = values.iter().copied().fold(f64::INFINITY, f64::min);
    let legend: String = br
        .iter()
        .enumerate()
        .filter(|(i, b)| *i == 0 || **b > br[i - 1])
        .map(|(i, b)| {
            let from = if i == 0 { low } else { br[i - 1] };
            format!("<span><i style=\"background:{}\"></i>{} - {}</span>", esc(&colors[i]), num(&json!(from)), num(&json!(b)))
        })
        .collect();
    format!(
        "<svg class=\"map\" viewBox=\"0 0 {MAP_W} {h:.0}\" role=\"img\" aria-label=\"map\" fill-rule=\"evenodd\" stroke=\"#555\" stroke-width=\"0.5\" stroke-linejoin=\"round\">{paths}</svg><div class=\"legend\">{legend}</div>"
    )
}

// --------------------------------------------------------------- json

/// The report definition (no computed data), importable with import_spec.
pub async fn to_spec(db: &dix_common::Db, rep_id: &str) -> Result<Option<Value>, DbError> {
    let Some(rep) = q::get_report(db, rep_id).await? else { return Ok(None) };
    let pick = |v: &Value, keys: &[&str]| -> Value { Value::Object(keys.iter().map(|k| (k.to_string(), v.get(*k).cloned().unwrap_or(Value::Null))).collect()) };
    let sections: Vec<Value> = rep["sections"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|s| {
            let queries: Vec<Value> = s["queries"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|x| {
                    let mut o = pick(x, &["qry_id", "name", "description", "query"]);
                    o["results"] = Value::Array(x["results"].as_array().into_iter().flatten().map(|r| pick(r, &["name", "description", "style"])).collect());
                    o
                })
                .collect();
            let scen: Vec<Value> = s["scenarios"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|c| {
                    let mut o = pick(c, &["sce_id", "name", "description"]);
                    o["detail"] = if crate::truthy(&c["detail"]) { pick(&c["detail"], &["ref_id", "fnc_id", "links"]) } else { Value::Null };
                    o
                })
                .collect();
            let mut o = pick(s, &["sct_id", "subtitle", "observation", "layout"]);
            o["queries"] = Value::Array(queries);
            o["scenarios"] = Value::Array(scen);
            o
        })
        .collect();
    Ok(Some(json!({
        "format": SPEC_FORMAT, "version": 1,
        "exported_at": chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S+00:00").to_string(),
        "report": pick(&rep, &["rep_id", "title", "author", "summary", "status", "report_type", "options", "regions"]),
        "sections": sections,
        "citations": rep["citations"].as_array().into_iter().flatten().map(|c| pick(c, &["citation", "url"])).collect::<Vec<_>>(),
    })))
}

fn loc_repr(loc: &Value) -> String {
    let parts: Vec<String> = loc.as_array().into_iter().flatten().map(|p| match p {
        Value::String(s) => format!("'{s}'"),
        other => other.to_string(),
    }).collect();
    if parts.len() == 1 { format!("({},)", parts[0]) } else { format!("({})", parts.join(", ")) }
}

/// Validates a spec before anything is written (Err with the first problem, as the API shows it).
fn check_spec(spec: &Value) -> Result<(), String> {
    let schemas = &*crate::SCHEMAS;
    let pyd = |name: &str, v: &Value, extra: Option<Value>| -> Result<(), String> {
        let first = match schemas.value(name, v.clone()) {
            Err(p) => p.into_iter().next(),
            Ok(_) => extra,
        };
        match first {
            Some(p) => Err(format!("Invalid export: {}: {}", loc_repr(&p["loc"]), python_str(&p["msg"]))),
            None => Ok(()),
        }
    };
    if spec.get("format").and_then(Value::as_str) != Some(SPEC_FORMAT) {
        return Err(format!("Invalid export: not a {SPEC_FORMAT} export"));
    }
    let rep = spec.get("report").filter(|r| crate::truthy(r)).cloned().unwrap_or(json!({}));
    if !crate::truthy(&rep["title"]) || !crate::truthy(&rep["author"]) {
        return Err("Invalid export: report.title and report.author are required".into());
    }
    if crate::truthy(&rep["options"]) {
        pyd("ReportOptions", &rep["options"], crate::models::check_options(&rep["options"], vec![]).into_iter().next())?;
    }
    for s in spec["sections"].as_array().into_iter().flatten() {
        for x in s["queries"].as_array().into_iter().flatten() {
            let qv = if x["query"].is_object() { x["query"].clone() } else { json!({}) };
            if !results::is_legacy(&qv) {
                pyd("QueryDefinition", &qv, crate::models::check_query(&qv, json!([])))?;
            }
            for r in x["results"].as_array().into_iter().flatten() {
                pyd("ResultStyle", &r["style"], crate::models::check_style(&r["style"], json!([])))?;
            }
        }
        for c in s["scenarios"].as_array().into_iter().flatten() {
            if crate::truthy(&c["detail"]) && crate::truthy(&c["detail"]["links"]["qry_id"]) {
                pyd("ScenarioLinks", &c["detail"]["links"], None)?;
            }
        }
    }
    Ok(())
}

fn field<'a>(v: &'a Value, k: &str) -> Result<&'a Value, String> {
    v.get(k).ok_or_else(|| format!("Invalid export: '{k}'"))
}

fn obj(v: &Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

/// Creates a new report from a spec with fresh ids: scenario results point at the new scenarios
/// and scenario details at the new queries.
pub async fn import_spec(db: &dix_common::Db, spec: &Value, title: Option<&str>) -> Result<Value, Result<String, DbError>> {
    check_spec(spec).map_err(Ok)?;
    let src = obj(&spec["report"]);
    let rep_id = q::gen_id("rep_");
    let mut body = src.clone();
    body.insert("title".into(), title.filter(|t| !t.is_empty()).map(|t| json!(t)).unwrap_or(src["title"].clone()));
    body.insert("regions".into(), src.get("regions").filter(|r| crate::truthy(r)).cloned().unwrap_or(json!([])));
    q::save_report(db, &rep_id, &body, true).await.map_err(Err)?;
    for s in spec["sections"].as_array().into_iter().flatten() {
        let sct_id = q::gen_id(&format!("{rep_id}_sct_"));
        q::create_section(db, &rep_id, &sct_id, &obj(s)).await.map_err(Err)?;
        let (mut new_sce, mut new_qry): (Map<String, Value>, Map<String, Value>) = (Map::new(), Map::new());
        for c in s["scenarios"].as_array().into_iter().flatten() {
            let sce_id = q::gen_id(&format!("{sct_id}_sc_"));
            new_sce.insert(python_str(&c["sce_id"]), json!(sce_id));
            field(c, "name").map_err(Ok)?;
            q::save_scenario(db, &sce_id, &obj(c), Some(&sct_id)).await.map_err(Err)?;
        }
        for x in s["queries"].as_array().into_iter().flatten() {
            let qry_id = q::gen_id(&format!("{sct_id}_q_"));
            new_qry.insert(python_str(&x["qry_id"]), json!(qry_id));
            field(x, "name").map_err(Ok)?;
            q::save_query(db, &qry_id, &obj(x), Some(&sct_id)).await.map_err(Err)?;
            for r in x["results"].as_array().into_iter().flatten() {
                let mut style = obj(field(r, "style").map_err(Ok)?);
                if let Some(sid) = style.get("sce_id").filter(|v| crate::truthy(v)).cloned() {
                    style.insert("sce_id".into(), new_sce.get(&python_str(&sid)).cloned().unwrap_or(sid));
                }
                let mut rb = obj(r);
                rb.insert("style".into(), Value::Object(style));
                q::save_result(db, &q::gen_id(&format!("{qry_id}_r_")), &rb, Some(&qry_id)).await.map_err(Err)?;
            }
        }
        for c in s["scenarios"].as_array().into_iter().flatten() {
            if crate::truthy(&c["detail"]) {
                let mut links = obj(&c["detail"]["links"]);
                if let Some(qid) = links.get("qry_id").filter(|v| crate::truthy(v)).cloned() {
                    links.insert("qry_id".into(), new_qry.get(&python_str(&qid)).cloned().unwrap_or(qid));
                }
                let mut d = obj(&c["detail"]);
                d.insert("links".into(), Value::Object(links));
                let sce = new_sce.get(&python_str(&c["sce_id"])).and_then(Value::as_str).unwrap_or("").to_string();
                q::set_scenario_detail(db, &sce, &d).await.map_err(Err)?;
            }
        }
    }
    for c in spec["citations"].as_array().into_iter().flatten() {
        q::check_citation_url(&obj(c)).map_err(Ok)?;
        q::save_citation(db, &q::gen_id("cit_"), &obj(c), Some(&rep_id)).await.map_err(Err)?;
    }
    Ok(q::get_report(db, &rep_id).await.map_err(Err)?.unwrap_or(Value::Null))
}

// ----------------------------------------------------------- documents

fn thousands(s: &str) -> String {
    let (int, frac) = s.split_once('.').map(|(a, b)| (a, Some(b))).unwrap_or((s, None));
    let (sign, digits) = int.strip_prefix('-').map(|d| ("-", d)).unwrap_or(("", int));
    let mut out = String::new();
    for (i, ch) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(ch);
    }
    format!("{sign}{out}{}", frac.map(|f| format!(".{f}")).unwrap_or_default())
}

/// A value for a document cell: numbers with thousands separators.
pub fn num(v: &Value) -> String {
    match v {
        Value::Null => "-".into(),
        Value::Bool(b) => (*b as i64).to_string(),
        Value::Number(n) => {
            let f = n.as_f64().unwrap_or(0.0);
            if !f.is_finite() {
                return "-".into();
            }
            if f.abs() >= 100.0 || f.fract() == 0.0 { thousands(&format!("{f:.0}")) } else { thousands(&format!("{f:.2}")) }
        }
        other => python_str(other),
    }
}

/// One line describing a query's indicator and filters.
pub fn query_line(query: &Value) -> String {
    let mut parts: Vec<String> = vec![target_label(&resolve_target(query)).unwrap_or("").to_string()];
    let s = |k: &str| query.get(k).filter(|v| crate::truthy(v)).map(python_str);
    if s("date_from").is_some() || s("date_to").is_some() {
        parts.push(format!("{} to {}", s("date_from").unwrap_or("...".into()), s("date_to").unwrap_or("...".into())));
    }
    for (key, label) in [("hips_ids", "hazards"), ("geo_ids", "places"), ("sector_ids", "sectors"), ("asset_ids", "assets"), ("human_effect_ids", "effects")] {
        if let Some(a) = query.get(key).filter(|v| crate::truthy(v)) {
            let n = a.as_array().map(Vec::len).unwrap_or_else(|| python_str(a).chars().count());
            parts.push(format!("{n} {label}"));
        }
    }
    if results::is_legacy(query) {
        parts.push("legacy filter, not applied".into());
    }
    parts.into_iter().filter(|p| !p.is_empty()).collect::<Vec<_>>().join(" · ")
}

/// The automatic citations, then the author's.
fn sources(rep: &Value) -> Vec<Value> {
    rep["auto_citations"].as_array().into_iter().flatten().chain(rep["citations"].as_array().into_iter().flatten()).cloned().collect()
}

fn s_or(v: &Value, d: &str) -> String {
    if crate::truthy(v) { python_str(v) } else { d.into() }
}

fn cell(v: &Value) -> String {
    if v.is_null() { String::new() } else { python_str(v) }
}

fn now_utc() -> String {
    chrono::Utc::now().format("%Y-%m-%d %H:%M").to_string()
}

/// A section's text callouts (layout.callouts, written in the dashboard's report editor), not empty.
fn callouts(s: &Value) -> Vec<String> {
    s["layout"]["callouts"].as_array().into_iter().flatten().map(|c| python_str(&c["text"])).filter(|t| !t.trim().is_empty() && t != "None").collect()
}

pub fn to_markdown(rep: &Value) -> String {
    let mut out = vec![format!("# {}", python_str(&rep["title"])), String::new(), format!("*{}* · {} · generated {} UTC", python_str(&rep["author"]), s_or(&rep["status"], ""), now_utc()), String::new()];
    if crate::truthy(&rep["summary"]) {
        out.extend([python_str(&rep["summary"]), String::new()]);
    }
    for s in rep["sections"].as_array().into_iter().flatten() {
        out.extend([format!("## {}", s_or(&s["subtitle"], "Section")), String::new()]);
        if crate::truthy(&s["observation"]) {
            out.extend([python_str(&s["observation"]), String::new()]);
        }
        for text in callouts(s) {
            out.extend([text.lines().map(|l| format!("> {l}")).collect::<Vec<_>>().join("\n"), String::new()]);
        }
        for x in s["queries"].as_array().into_iter().flatten() {
            let qv = if x["query"].is_object() { x["query"].clone() } else { json!({}) };
            for r in x["results"].as_array().into_iter().flatten() {
                let d = &r["data"];
                out.extend([format!("### {}", python_str(&r["name"])), String::new(), format!("_{}: {}_", python_str(&x["name"]), query_line(&qv)), String::new()]);
                if crate::truthy(&r["description"]) {
                    out.extend([python_str(&r["description"]), String::new()]);
                }
                if crate::truthy(&d["error"]) {
                    out.extend([format!("> Could not compute: {}", python_str(&d["error"])), String::new()]);
                    continue;
                }
                let rows = d["rows"].as_array().cloned().unwrap_or_default();
                if rows.is_empty() {
                    out.extend(["No data.".to_string(), String::new()]);
                    continue;
                }
                if python_str(&d["kind"]) == "figure" {
                    // one figure, or one per variable ([name, value])
                    for row in &rows {
                        match row.as_array().map(Vec::len) {
                            Some(2) => out.push(format!("**{}** {}", num(&row[1]), cell(&row[0]))),
                            _ => out.push(format!("**{}**", num(&row[0]))),
                        }
                        out.push(String::new()); // a paragraph each
                    }
                    continue;
                }
                let cols: Vec<String> = d["columns"].as_array().into_iter().flatten().map(python_str).collect();
                out.push(format!("| {} |", cols.join(" | ")));
                out.push(format!("|{}|", vec!["---"; cols.len() - 1].into_iter().chain(["---:"]).collect::<Vec<_>>().join("|")));
                for row in rows.iter().take(TABLE_ROWS) {
                    let a = row.as_array().cloned().unwrap_or_default();
                    let (labels, last) = a.split_at(a.len().saturating_sub(1));
                    out.push(format!("| {} | {} |", labels.iter().map(|c| cell(c).replace('|', "/")).collect::<Vec<_>>().join(" | "), num(last.first().unwrap_or(&Value::Null))));
                }
                if rows.len() > TABLE_ROWS {
                    out.push(format!("\n{} more rows in the CSV export.", rows.len() - TABLE_ROWS));
                }
                if crate::truthy(&d["source"]) {
                    out.extend([String::new(), format!("_{}_", python_str(&d["source"]))]);
                }
                out.push(String::new());
            }
        }
    }
    let cites = sources(rep);
    if !cites.is_empty() {
        out.extend(["## Sources".to_string(), String::new()]);
        out.extend(cites.iter().map(|c| format!("- {}{}", python_str(&c["citation"]), if q::is_web_url(&python_str(&c["url"])) { format!(" <{}>", python_str(&c["url"])) } else { String::new() })));
    }
    out.join("\n") + "\n"
}

/// html.escape(s, quote=True)
pub fn esc(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#x27;")
}

fn is_number(v: &Value) -> bool {
    v.is_number() || v.is_boolean()
}

/// Horizontal bars (label, value) for distribution / hazard results.
fn bars(rows: &[Value]) -> String {
    let vals: Vec<f64> = rows.iter().filter_map(|r| r.as_array()?.last().filter(|v| is_number(v)).map(|v| v.as_f64().unwrap_or(if v == &json!(true) { 1.0 } else { 0.0 }))).collect();
    let top = vals.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    let top = if vals.is_empty() { 0.0 } else { top };
    let mut items = String::new();
    for r in rows.iter().take(15) {
        let a = r.as_array().cloned().unwrap_or_default();
        let last = a.last().cloned().unwrap_or(Value::Null);
        let v = if is_number(&last) { last.as_f64().unwrap_or(0.0) } else { 0.0 };
        let pct = if top == 0.0 { 0.0 } else { (100.0 * v / top).max(0.5) };
        let label = a[..a.len().saturating_sub(1)].iter().filter(|c| crate::truthy(c)).map(python_str).collect::<Vec<_>>().join(" · ");
        items += &format!(
            "<div class=\"bar\"><span class=\"bl\">{}</span><span class=\"bt\"><span class=\"bf\" style=\"width:{pct:.1}%\"></span></span><span class=\"bv\">{}</span></div>",
            esc(&label),
            num(&last)
        );
    }
    format!("<div class=\"bars\">{items}</div>")
}

/// Inline SVG line of a single-series time series.
fn line(rows: &[Value]) -> String {
    let pts: Vec<(String, f64)> = rows
        .iter()
        .filter_map(|r| {
            let a = r.as_array()?;
            let last = a.last()?;
            (is_number(last) || last.is_null()).then(|| (python_str(&a[0]), last.as_f64().unwrap_or(0.0)))
        })
        .collect();
    let series: std::collections::HashSet<String> = rows.iter().filter_map(|r| r.as_array().filter(|a| a.len() > 2).map(|a| a[1].to_string())).collect();
    if pts.len() < 2 || series.len() > 1 {
        return String::new();
    }
    let (w, h) = (640.0, 160.0);
    let max = pts.iter().map(|p| p.1).fold(f64::NEG_INFINITY, f64::max);
    let top = if max == 0.0 { 1.0 } else { max };
    let n = (pts.len() - 1) as f64;
    let xy = pts.iter().enumerate().map(|(i, (_, v))| format!("{:.1},{:.1}", 10.0 + i as f64 * (w - 20.0) / n, h - 20.0 - (v / top) * (h - 40.0))).collect::<Vec<_>>().join(" ");
    format!(
        "<svg class=\"line\" viewBox=\"0 0 {w} {h}\" role=\"img\" aria-label=\"time series\"><polyline points=\"{xy}\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\"/><text x=\"10\" y=\"{}\">{}</text><text x=\"{}\" y=\"{}\" text-anchor=\"end\">{}</text><text x=\"10\" y=\"12\">{}</text></svg>",
        h - 4.0,
        esc(&pts[0].0),
        w - 10.0,
        h - 4.0,
        esc(&pts[pts.len() - 1].0),
        num(&json!(top))
    )
}

const HTML_STYLE: &str = include_str!("../report.css");

pub fn to_html(rep: &Value) -> String {
    let mut body = vec![
        format!("<h1>{}</h1>", esc(&python_str(&rep["title"]))),
        format!("<p class=\"meta\">{} · {} · generated {} UTC</p>", esc(&python_str(&rep["author"])), esc(&s_or(&rep["status"], "")), now_utc()),
    ];
    // a published report: its publication date at the top
    if python_str(&rep["status"]).eq_ignore_ascii_case("published") {
        if let Some(day) = rep["published_at"].as_str().and_then(|d| d.get(..10)) {
            body.insert(0, format!("<p class=\"meta\">Published {}</p>", esc(day)));
        }
    }
    if crate::truthy(&rep["summary"]) {
        body.push(format!("<p class=\"obs\">{}</p>", esc(&python_str(&rep["summary"]))));
    }
    for s in rep["sections"].as_array().into_iter().flatten() {
        body.push(format!("<h2>{}</h2>", esc(&s_or(&s["subtitle"], "Section"))));
        if crate::truthy(&s["observation"]) {
            body.push(format!("<p class=\"obs\">{}</p>", esc(&python_str(&s["observation"]))));
        }
        for text in callouts(s) {
            body.push(format!("<blockquote class=\"callout\">{}</blockquote>", esc(&text)));
        }
        for x in s["queries"].as_array().into_iter().flatten() {
            let qv = if x["query"].is_object() { x["query"].clone() } else { json!({}) };
            for r in x["results"].as_array().into_iter().flatten() {
                let d = &r["data"];
                body.push(format!("<h3>{}</h3><p class=\"q\">{}: {}</p>", esc(&python_str(&r["name"])), esc(&python_str(&x["name"])), esc(&query_line(&qv))));
                if crate::truthy(&r["description"]) {
                    body.push(format!("<p>{}</p>", esc(&python_str(&r["description"]))));
                }
                if crate::truthy(&d["error"]) {
                    body.push(format!("<p class=\"err\">Could not compute: {}</p>", esc(&python_str(&d["error"]))));
                    continue;
                }
                let rows = d["rows"].as_array().cloned().unwrap_or_default();
                if rows.is_empty() {
                    body.push("<p class=\"q\">No data.</p>".into());
                    continue;
                }
                let kind = python_str(&d["kind"]);
                if kind == "figure" {
                    for row in &rows {
                        match row.as_array().map(Vec::len) {
                            Some(2) => body.push(format!("<p class=\"figure\">{} <span class=\"q\">{}</span></p>", num(&row[1]), esc(&cell(&row[0])))),
                            _ => body.push(format!("<p class=\"figure\">{}</p>", num(&row[0]))),
                        }
                    }
                    continue;
                }
                // the map or graph as the dashboard showed it when it was added; a map is only its image
                let shot = r["style"]["image"].as_str().filter(|u| crate::models::is_image_data_url(u));
                if let Some(src) = shot {
                    body.push(format!("<img class=\"shot\" alt=\"{}\" src=\"{}\">", esc(&python_str(&r["name"])), src));
                    if kind == "map" {
                        continue;
                    }
                }
                if let Some(svg) = d["svg"].as_str() {
                    body.push(svg.to_string());
                    if crate::truthy(&d["source"]) {
                        body.push(format!("<p class=\"q\">{}</p>", esc(&python_str(&d["source"]))));
                    }
                    continue;
                }
                let base = kind.strip_prefix("scenario_").unwrap_or(&kind);
                if shot.is_some() {
                    // the image instead of the drawn bars or line; the table follows
                } else if base == "distribution" || base == "hazard" {
                    body.push(bars(&rows));
                } else if base == "timeseries" {
                    body.push(line(&rows));
                }
                let cols: Vec<String> = d["columns"].as_array().into_iter().flatten().map(python_str).collect();
                let head = cols[..cols.len() - 1].iter().map(|c| format!("<th>{}</th>", esc(c))).collect::<String>() + &format!("<th class=\"n\">{}</th>", esc(&cols[cols.len() - 1]));
                let trs: String = rows
                    .iter()
                    .take(TABLE_ROWS)
                    .map(|row| {
                        let a = row.as_array().cloned().unwrap_or_default();
                        let (labels, last) = a.split_at(a.len().saturating_sub(1));
                        format!("<tr>{}<td class=\"n\">{}</td></tr>", labels.iter().map(|c| format!("<td>{}</td>", esc(&cell(c)))).collect::<String>(), num(last.first().unwrap_or(&Value::Null)))
                    })
                    .collect();
                let more = if rows.len() > TABLE_ROWS { format!("<p class=\"q\">{} more rows in the CSV export.</p>", rows.len() - TABLE_ROWS) } else { String::new() };
                let source = if crate::truthy(&d["source"]) { format!("<p class=\"q\">{}</p>", esc(&python_str(&d["source"]))) } else { String::new() };
                body.push(format!("<table><thead><tr>{head}</tr></thead><tbody>{trs}</tbody></table>{more}{source}"));
            }
        }
    }
    let cites = sources(rep);
    if !cites.is_empty() {
        body.push(format!(
            "<h2>Sources</h2><ul>{}</ul>",
            cites
                .iter()
                .map(|c| format!("<li>{}{}</li>", esc(&python_str(&c["citation"])), if q::is_web_url(&python_str(&c["url"])) { format!(" <a href=\"{0}\">{0}</a>", esc(&python_str(&c["url"]))) } else { String::new() }))
                .collect::<String>()
        ));
    }
    format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>{}</title><style>{HTML_STYLE}</style></head><body>{}</body></html>",
        esc(&python_str(&rep["title"])),
        body.join("")
    )
}

pub fn to_csv(rep: &Value) -> String {
    let mut w = csv::WriterBuilder::new().terminator(csv::Terminator::CRLF).from_writer(vec![]);
    let _ = w.write_record(["section", "query", "result", "kind", "label_1", "label_2", "label_3", "value", "error"]);
    for s in rep["sections"].as_array().into_iter().flatten() {
        for x in s["queries"].as_array().into_iter().flatten() {
            for r in x["results"].as_array().into_iter().flatten() {
                let d = &r["data"];
                let base = [cell(&s["subtitle"]), cell(&x["name"]), cell(&r["name"]), cell(&d["kind"])];
                if crate::truthy(&d["error"]) {
                    let _ = w.write_record(base.iter().cloned().chain([String::new(), String::new(), String::new(), String::new(), cell(&d["error"])]));
                }
                for row in d["rows"].as_array().into_iter().flatten() {
                    let a = row.as_array().cloned().unwrap_or_default();
                    let (labels, last) = a.split_at(a.len().saturating_sub(1));
                    let mut l: Vec<String> = labels.iter().map(cell).collect();
                    l.resize(3.max(l.len()), String::new());
                    l.truncate(3);
                    let _ = w.write_record(base.iter().cloned().chain(l).chain([cell(last.first().unwrap_or(&Value::Null)), String::new()]));
                }
            }
        }
    }
    String::from_utf8(w.into_inner().unwrap_or_default()).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_query_keeps_how_the_dashboard_showed_it() {
        let view = json!({"reference": {"ref_id": "rpop_dane", "year": 2020, "map_mode": "multivariate"},
                          "map": {"classification": "jenks", "classes": 5, "zoom": 6.5}, "hazard_events": null});
        let q = crate::SCHEMAS.value("QueryDefinition", json!({"target": "human", "view": view.clone()})).ok().expect("valid");
        assert_eq!(q["view"], view);
        let q = crate::SCHEMAS.value("QueryDefinition", json!({"target": "human"})).ok().expect("valid");
        assert!(q["view"].is_null(), "older queries have none");
    }

    #[test]
    fn result_images_are_png_or_jpeg_data_urls_and_shown_in_the_html_export() {
        use crate::models::{check_style, is_image_data_url};
        assert!(is_image_data_url("data:image/png;base64,iVBORw0KGgo="));
        assert!(is_image_data_url("data:image/jpeg;base64,/9j/4AAQ"));
        assert!(!is_image_data_url("data:image/svg+xml;base64,PHN2Zz4="), "no SVG: it can carry script");
        assert!(!is_image_data_url("data:image/png;base64,abc\" onerror=\"x"), "base64 characters only");
        assert!(!is_image_data_url("https://example.org/a.png"));
        assert!(check_style(&json!({"kind": "map", "image": "data:image/jpeg;base64,/9j/"}), json!(["body"])).is_none());
        assert!(check_style(&json!({"kind": "map", "image": "javascript:alert(1)"}), json!(["body"])).is_some());
        assert!(check_style(&json!({"kind": "map"}), json!(["body"])).is_none());

        let rep = json!({"title": "T", "author": "A", "status": "Published", "published_at": "2026-12-09T10:00:00+00:00",
            "sections": [{"subtitle": "S", "queries": [{"name": "Q", "query": {}, "results": [
                {"name": "M", "style": {"kind": "map", "image": "data:image/png;base64,AAAA"},
                 "data": {"kind": "map", "columns": ["Place", "Deaths"], "rows": [["North", 3]]}}]}]}]});
        let html = to_html(&rep);
        assert!(html.contains("Published 2026-12-09"));
        assert!(html.contains("<img class=\"shot\" alt=\"M\" src=\"data:image/png;base64,AAAA\">"));
        assert!(!html.contains("<table>"), "a map is only its image");
    }

    #[test]
    fn map_draws_one_series_with_quantile_colours() {
        let data = json!([
            {"geo_id": "A", "geo_name": "North", "asset_id": "x", "value": 10},
            {"geo_id": "B", "geo_name": "South <b>", "asset_id": "x", "value": 1},
            {"geo_id": "A", "geo_name": "North", "asset_id": "y", "value": 99}
        ]);
        let areas = map_areas(&data);
        assert_eq!(areas.len(), 2, "only the first series");
        let square = |x: f64| json!({"type": "Polygon", "coordinates": [[[x, 0.0], [x + 1.0, 0.0], [x + 1.0, 1.0], [x, 1.0], [x, 0.0]]]});
        let mut shapes = Map::new();
        shapes.insert("A".into(), square(0.0));
        shapes.insert("B".into(), json!({"type": "MultiPolygon", "coordinates": [square(1.0)["coordinates"]]}));
        let svg = map_svg(&areas, &shapes, &["#111111".into(), "#222222".into()]);
        assert_eq!(svg.matches("<path").count(), 2);
        assert!(svg.contains("fill=\"#222222\"><title>North: 10") && svg.contains("fill=\"#111111\"><title>South &lt;b&gt;: 1"));
        assert!(!svg.contains("<script"));
        assert_eq!(map_svg(&areas, &Map::new(), &[]), "", "no shapes, no map");
        assert_eq!(breaks(&[5.0, 1.0, 3.0, 2.0, 4.0], 5), vec![1.0, 2.0, 3.0, 4.0, 5.0]);
    }
}
