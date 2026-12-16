// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Replays a report query through the Damages analysis API (DIX_4 reports.js
// fetchResultData): a result stores only which view of its query it shows, so its data is recomputed
// on every read, export or draft. Also the single-place metric a scenario's function argument can be
// bound to (DIX_4 fetch_single_geo_metric).

use serde_json::{Value, json};

use crate::models::resolve_target;
use crate::peers::{PeerError, Peers};

pub enum ResultError {
    Bad(String),
    Peer(PeerError),
}

impl From<PeerError> for ResultError {
    fn from(e: PeerError) -> Self {
        ResultError::Peer(e)
    }
}

pub type Params = Vec<(String, Value)>;

fn ids(v: &Value) -> Value {
    match v.as_array() {
        Some(a) if !a.is_empty() => Value::String(a.iter().map(|x| crate::peers::python_str(x)).collect::<Vec<_>>().join(",")),
        _ => Value::Null,
    }
}

pub fn set(p: &mut Params, k: &str, v: Value) {
    match p.iter_mut().find(|(key, _)| key == k) {
        Some(entry) => entry.1 = v,
        None => p.push((k.to_string(), v)),
    }
}

/// One variable of a query that draws several on their own: an asset with one metric
/// ("damaged_destroyed" when its Damaged and Destroyed are added together), or a human effect.
#[derive(Debug, Clone, PartialEq)]
pub struct Var {
    pub id: String,
    pub metric: String,
}

fn metric_parts(metric: &str) -> Vec<String> {
    if metric == "damaged_destroyed" { vec!["damaged".into(), "destroyed".into()] } else { vec![metric.into()] }
}

pub fn metric_label(metric: &str) -> &'static str {
    match metric {
        "damaged" => "Damaged",
        "destroyed" => "Destroyed",
        "damaged_destroyed" => "Damaged + Destroyed",
        "economic" => "Economic",
        _ => "Total",
    }
}

fn str_list(v: Option<&Value>) -> Vec<String> {
    v.and_then(Value::as_array).into_iter().flatten().map(crate::peers::python_str).filter(|x| !x.is_empty()).collect()
}

/// The variables of a query drawn on its own (the dashboard's grouped bars, one pie each): several
/// human effects without "Sum values" (`human_sum` false; a query from before it was optional added
/// them up), or assets with their own metrics (`asset_metrics`, `asset_sum`) giving more than one
/// asset and metric. None for a query with one variable, or one whose items are added together.
pub fn variables(query: &Value) -> Option<Vec<Var>> {
    let target = resolve_target(query);
    let vars: Vec<Var> = match target.as_str() {
        "human" => {
            let ids = str_list(query.get("human_effect_ids"));
            let summed = query.get("human_sum").map(crate::truthy).unwrap_or(true);
            if summed { return None; }
            ids.into_iter().map(|id| Var { id, metric: String::new() }).collect()
        }
        "assets" => {
            let metrics = query.get("asset_metrics").filter(|m| m.is_object())?;
            let metric = query.get("metric").and_then(Value::as_str).unwrap_or("total");
            let sum = query.get("asset_sum").map(crate::truthy).unwrap_or(metric == "damaged_destroyed");
            let mut out = vec![];
            for id in str_list(query.get("asset_ids")) {
                let parts = metrics.get(&id).map(|p| str_list(Some(p))).filter(|p| !p.is_empty()).unwrap_or_else(|| metric_parts(metric));
                if parts.len() == 2 && sum {
                    out.push(Var { id, metric: "damaged_destroyed".into() });
                } else {
                    out.extend(parts.into_iter().map(|m| Var { id: id.clone(), metric: m }));
                }
            }
            out
        }
        _ => return None,
    };
    (vars.len() > 1).then_some(vars)
}

/// Damages analysis parameters for a stored query (only the ones its target uses, as DIX_4). A query
/// with several variables drawn on their own gives its first (a scenario or an AI headline needs one).
pub fn filters(query: &Value) -> Params {
    let vars = variables(query);
    let target = resolve_target(query);
    let g = |k: &str| query.get(k).cloned().unwrap_or(Value::Null);
    let mut p: Params = vec![
        ("hips_ids".into(), ids(&g("hips_ids"))),
        ("geo_ids".into(), ids(&g("geo_ids"))),
        ("date_from".into(), g("date_from")),
        ("date_to".into(), g("date_to")),
        ("reg_id".into(), g("reg_id")),
    ];
    let or = |v: Value, d: &str| if v.is_null() || v.as_str() == Some("") || v == json!(false) { json!(d) } else { v };
    let many = |k: &str| g(k).as_array().is_some_and(|a| a.len() > 1);
    match target.as_str() {
        // several effects are a sum (the dashboard's "Sum values"), as several assets with Economic
        "human" => match &vars {
            Some(v) => p.push(("humaneff_ids".into(), json!(v[0].id))),
            None => {
                p.push(("humaneff_ids".into(), ids(&g("human_effect_ids"))));
                if many("human_effect_ids") {
                    p.push(("combine".into(), json!(true)));
                }
            }
        },
        "sectors" => p.push(("sector_ids".into(), ids(&g("sector_ids")))),
        "economic" => p.push(("currency".into(), or(g("currency"), "usd"))),
        "assets" => {
            p.push(("sector_ids".into(), ids(&g("sector_ids"))));
            if let Some(v) = &vars {
                p.push(("asset_ids".into(), json!(v[0].id)));
                p.push(("metric".into(), json!(v[0].metric)));
            } else if query.get("asset_metrics").is_some_and(Value::is_object) {
                // one asset, its own metric (assets are never added together)
                let ids_ = str_list(query.get("asset_ids"));
                let one = ids_.first().and_then(|id| query["asset_metrics"].get(id)).map(|p| str_list(Some(p))).unwrap_or_default();
                p.push(("asset_ids".into(), ids(&g("asset_ids"))));
                p.push(("metric".into(), if one.len() == 2 { json!("damaged_destroyed") } else { one.first().map(|m| json!(m)).unwrap_or_else(|| or(g("metric"), "total")) }));
            } else {
                p.push(("asset_ids".into(), ids(&g("asset_ids"))));
                p.push(("metric".into(), or(g("metric"), "total")));
                if many("asset_ids") && g("metric").as_str() == Some("economic") {
                    p.push(("combine".into(), json!(true)));
                }
            }
        }
        _ => {}
    }
    p
}

/// DIX_4 hand-imported shape (filter.conditions) that the dashboard never replays; runs unfiltered.
pub fn is_legacy(query: &Value) -> bool {
    let truthy = |v: Option<&Value>| crate::truthy(v.unwrap_or(&Value::Null));
    query.get("filter").is_some() && !query.get("target").is_some_and(Value::is_string) && !["mode", "hips_ids", "geo_ids", "date_from"].iter().any(|k| truthy(query.get(*k)))
}

// "figure": a headline figure, the query's one total (Damages /total; none for the relative dsi)
const SHAPES: &[(&str, &str)] = &[("map", "by-geography"), ("distribution", "geography-distribution"), ("hazard", "by-hips"), ("timeseries", "timeseries"), ("table", "table"), ("figure", "total")];

/// The rows a result of `kind` shows for `query` (scenario_* kinds are run by scenarios::run).
pub async fn result_data(peers: &Peers, query: &Value, kind: &str, table_limit: i64) -> Result<Value, ResultError> {
    if kind.is_empty() {
        return Err(ResultError::Bad("No style captured for this result (style.kind is missing)".into()));
    }
    if let Some(vars) = variables(query) {
        return multi_data(peers, query, kind, table_limit, &vars).await;
    }
    single_data(peers, query, kind, table_limit, filters(query)).await
}

/// One view of the query through Damages with these parameters (one variable, or several with
/// one row each).
async fn single_data(peers: &Peers, query: &Value, kind: &str, table_limit: i64, mut params: Params) -> Result<Value, ResultError> {
    let target = resolve_target(query);
    if kind == "sector" {
        let path = match target.as_str() {
            "assets" => Some("analysis/assets/by-sector"),
            "human" => Some("analysis/human/by-humaneffect"),
            _ => None,
        };
        return match path {
            Some(p) => Ok(peers.damages(p, &params).await?),
            None => Ok(json!([])),
        };
    }
    let Some((_, shape)) = SHAPES.iter().find(|(k, _)| *k == kind) else {
        return Err(ResultError::Bad(format!("unknown result kind '{kind}'")));
    };
    let gl = query.get("geo_level").cloned().unwrap_or(Value::Null);
    if ["map", "distribution", "table"].contains(&kind) && !(gl.is_null() || gl.as_str() == Some("")) {
        set(&mut params, "geo_level", gl);
    }
    let hl = query.get("hazard_level").cloned().unwrap_or(Value::Null);
    if ["hazard", "table"].contains(&kind) && crate::truthy(&hl) {
        set(&mut params, "hazard_level", hl);
    }
    let tb = query.get("temporal_bucket").cloned().unwrap_or(Value::Null);
    if kind == "timeseries" {
        set(&mut params, "temporal_bucket", if crate::truthy(&tb) { tb.clone() } else { json!("month") });
    }
    if kind == "table" {
        set(&mut params, "temporal_bucket", tb);
        set(&mut params, "limit", json!(table_limit));
        set(&mut params, "order", json!("value"));
    }
    Ok(peers.damages(&format!("analysis/{target}/{shape}"), &params).await?)
}

/// A view of a query with several variables drawn on their own: each row names its variable in
/// `asset` ("Roads - Damaged", "Deaths"). Human effects come in one call (Damages gives a row per
/// effect when they are not combined); assets in one call per metric. By Geography and the headline
/// figure are one answer per variable; the table has a last column naming the variable.
async fn multi_data(peers: &Peers, query: &Value, kind: &str, table_limit: i64, vars: &[Var]) -> Result<Value, ResultError> {
    let target = resolve_target(query);
    let mut base = filters(query);
    base.retain(|(k, _)| !["humaneff_ids", "asset_ids", "metric", "combine"].contains(&k.as_str()));
    let human = target == "human";
    let all_ids = |vs: &[&Var]| json!(vs.iter().map(|v| v.id.clone()).collect::<Vec<_>>().join(","));
    // names: a human effect's own name, an asset's name and metric
    let named_rows = |rows: Value, metric: &str| -> Vec<Value> {
        rows.as_array().cloned().unwrap_or_default().into_iter().map(|mut r| {
            if !human {
                let a = crate::peers::python_str(r.get("asset").unwrap_or(&Value::Null));
                r["asset"] = json!(format!("{a} - {}", metric_label(metric)));
            }
            r
        }).collect()
    };
    // the variables in groups of one query each: human effects all together, assets by metric
    let mut groups: Vec<(String, Vec<&Var>)> = vec![];
    for v in vars {
        let key = if human { String::new() } else { v.metric.clone() };
        match groups.iter_mut().find(|(k, _)| *k == key) {
            Some((_, g)) => g.push(v),
            None => groups.push((key, vec![v])),
        }
    }
    let with = |vs: &[&Var], metric: &str| -> Params {
        let mut p = base.clone();
        if human {
            p.push(("humaneff_ids".into(), all_ids(vs)));
        } else {
            p.push(("asset_ids".into(), all_ids(vs)));
            p.push(("metric".into(), json!(metric)));
        }
        p
    };

    if kind == "figure" {
        // one total per variable: Damages' per-item totals (assets: every metric at once)
        let path = if human { "analysis/human/by-humaneffect" } else { "analysis/assets/by-sector" };
        let all: Vec<&Var> = vars.iter().collect();
        let mut p = with(&all, "total");
        p.retain(|(k, _)| k != "metric");
        let rows = peers.damages(path, &p).await?;
        let rows = rows.as_array().cloned().unwrap_or_default();
        let key = if human { "humaneff_id" } else { "asset_id" };
        let out: Vec<Value> = vars.iter().filter_map(|v| {
            let r = rows.iter().find(|r| crate::peers::python_str(r.get(key).unwrap_or(&Value::Null)) == v.id)?;
            let (name, value) = if human {
                (r.get("asset").cloned().unwrap_or(Value::Null), r.get("value").cloned().unwrap_or(Value::Null))
            } else {
                let a = crate::peers::python_str(r.get("asset").unwrap_or(&Value::Null));
                (json!(format!("{a} - {}", metric_label(&v.metric))), r.get(v.metric.as_str()).cloned().unwrap_or(Value::Null))
            };
            Some(json!({"asset": name, "value": value}))
        }).collect();
        return Ok(Value::Array(out));
    }

    // the items' names (By Geography and the table name every variable, even an item alone in its query)
    let names: std::collections::HashMap<String, String> = if !["distribution", "table"].contains(&kind) {
        Default::default()
    } else if human {
            let all: Vec<&Var> = vars.iter().collect();
            let rows = peers.damages("analysis/human/by-humaneffect", &with(&all, "")).await?;
            rows.as_array().into_iter().flatten().map(|r| (crate::peers::python_str(&r["humaneff_id"]), crate::peers::python_str(&r["asset"]))).collect()
        } else {
            let all: Vec<&Var> = vars.iter().collect();
            let mut p = with(&all, "total");
            p.retain(|(k, _)| k != "metric");
            let rows = peers.damages("analysis/assets/by-sector", &p).await?;
            rows.as_array().into_iter().flatten().map(|r| (crate::peers::python_str(&r["asset_id"]), crate::peers::python_str(&r["asset"]))).collect()
        };

    if kind == "distribution" {
        // each variable's own top places
        let mut out = vec![];
        for v in vars {
            let rows = single_data(peers, query, kind, table_limit, with(&[v], &v.metric)).await?;
            let name = names.get(&v.id).cloned().unwrap_or_else(|| v.id.clone());
            let name = if human { name } else { format!("{name} - {}", metric_label(&v.metric)) };
            out.extend(rows.as_array().cloned().unwrap_or_default().into_iter().map(|mut r| { r["asset"] = json!(name); r }));
        }
        return Ok(Value::Array(out));
    }

    if kind == "table" {
        // one table per group, a last "Variable" column; rows of every group in one order
        let (mut columns, mut rows, mut total) = (vec![], vec![], 0i64);
        for (metric, vs) in &groups {
            let t = single_data(peers, query, kind, table_limit, with(vs, metric)).await?;
            let cols: Vec<String> = t["columns"].as_array().into_iter().flatten().map(crate::peers::python_str).collect();
            let per_item = cols.last().is_some_and(|c| c == "Asset" || c == "Human effect");
            columns = cols.iter().filter(|c| !(per_item && (*c == "Asset" || *c == "Human effect"))).cloned().collect();
            total += t["total_count"].as_i64().unwrap_or(0);
            for r in t["rows"].as_array().cloned().unwrap_or_default() {
                let mut parts = r["parts"].as_array().cloned().unwrap_or_default();
                let item = if per_item { parts.pop().map(|p| crate::peers::python_str(&p)).unwrap_or_default() } else { String::new() };
                let alone = || names.get(&vs[0].id).cloned().unwrap_or_else(|| vs[0].id.clone());
                let item = if per_item { item } else { alone() };
                let name = if human { item } else { format!("{item} - {}", metric_label(metric)) };
                parts.push(json!(name));
                rows.push(json!({"parts": parts, "value": r["value"], "ids": r["ids"]}));
            }
        }
        let key = |r: &Value| r["parts"].as_array().into_iter().flatten().map(crate::peers::python_str).collect::<Vec<_>>();
        rows.sort_by_key(key);
        columns.push("Variable".into());
        return Ok(json!({"total_count": total, "columns": columns, "rows": rows}));
    }

    // map, hazard, timeseries, sector: every row already one variable's
    let mut out = vec![];
    for (metric, vs) in &groups {
        out.extend(named_rows(single_data(peers, query, kind, table_limit, with(vs, metric)).await?, metric));
    }
    if kind == "timeseries" {
        out.sort_by_key(|r| crate::peers::python_str(r.get("bucket").unwrap_or(&Value::Null)));
    }
    Ok(Value::Array(out))
}

#[cfg(test)]
mod multi_tests {
    use super::*;

    #[test]
    fn human_effects_summed_or_not() {
        let q = json!({"target": "human", "human_effect_ids": ["a", "b"]});
        assert_eq!(variables(&q), None, "a query from before Sum values was optional added them up");
        let q = json!({"target": "human", "human_effect_ids": ["a", "b"], "human_sum": false});
        assert_eq!(variables(&q).unwrap().len(), 2);
        assert_eq!(python_param(&filters(&q), "humaneff_ids"), "a");
        let q = json!({"target": "human", "human_effect_ids": ["a"], "human_sum": false});
        assert_eq!(variables(&q), None);
    }

    #[test]
    fn asset_variables() {
        let q = json!({"target": "assets", "asset_ids": ["h", "r"], "metric": "damaged",
            "asset_metrics": {"h": ["damaged", "destroyed"], "r": ["total"]}, "asset_sum": false});
        let v = variables(&q).unwrap();
        assert_eq!(v.iter().map(|x| format!("{}:{}", x.id, x.metric)).collect::<Vec<_>>(), ["h:damaged", "h:destroyed", "r:total"]);
        let q = json!({"target": "assets", "asset_ids": ["h"], "metric": "damaged",
            "asset_metrics": {"h": ["damaged", "destroyed"]}, "asset_sum": true});
        assert_eq!(variables(&q), None);
        assert_eq!(python_param(&filters(&q), "metric"), "damaged_destroyed");
        // a query from before: several assets with Economic are still added up
        let q = json!({"target": "assets", "asset_ids": ["h", "r"], "metric": "economic"});
        assert_eq!(variables(&q), None);
        assert_eq!(python_param(&filters(&q), "combine"), "true");
    }

    fn python_param(p: &Params, k: &str) -> String {
        p.iter().find(|(key, _)| key == k).map(|(_, v)| crate::peers::query_str(v)).unwrap_or_default()
    }
}
