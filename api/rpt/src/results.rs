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

/// Damages analysis parameters for a stored query (only the ones its target uses, as DIX_4).
pub fn filters(query: &Value) -> Params {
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
        "human" => {
            p.push(("humaneff_ids".into(), ids(&g("human_effect_ids"))));
            if many("human_effect_ids") {
                p.push(("combine".into(), json!(true)));
            }
        }
        "sectors" => p.push(("sector_ids".into(), ids(&g("sector_ids")))),
        "economic" => p.push(("currency".into(), or(g("currency"), "usd"))),
        "assets" => {
            p.push(("sector_ids".into(), ids(&g("sector_ids"))));
            p.push(("asset_ids".into(), ids(&g("asset_ids"))));
            p.push(("metric".into(), or(g("metric"), "total")));
            if many("asset_ids") && g("metric").as_str() == Some("economic") {
                p.push(("combine".into(), json!(true)));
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
    let target = resolve_target(query);
    let mut params = filters(query);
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
