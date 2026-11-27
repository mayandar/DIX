// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Dasymetric distribution, shared by the REST API and the MCP tools. Values known per
// admin unit (any level, mixed levels allowed) are spread over a layer's H3 hexagons through
// queries::distribute_round; a unit with no hexagon of its own (no geometry at that level, smaller
// than a land cover pixel) falls back to its nearest ancestor that has some, and is reported.
// "spread" sums counts (people, deaths, losses: the hexagon values add up to the input); "assign"
// gives each hexagon the weight-averaged value of the units under it (rates, indices). Hexagons come
// back as GeoJSON. distribute_auto picks the layer of a preset by the area to cover: the finest H3
// resolution (up to max_res) whose hexagons under the places stay within the cap.

use std::collections::{BTreeSet, HashMap};
use std::str::FromStr;

use dix_common::db::{Db, DbError, Row};
use h3o::{CellIndex, LatLng};
use indexmap::IndexMap;
use serde_json::{Map, Value, json};

use crate::lulc::{self, weights_of};
use crate::queries as q;

pub const MODES: &[&str] = &["spread", "assign"];
const GUUID_STEP: usize = 5; // characters per admin level

pub enum DsmError {
    NotFound(String), // 404
    Bad(String),      // 400
    Db(DbError),
}

impl From<DbError> for DsmError {
    fn from(e: DbError) -> Self {
        DsmError::Db(e)
    }
}

impl DsmError {
    pub fn message(&self) -> String {
        match self {
            DsmError::NotFound(m) | DsmError::Bad(m) => m.clone(),
            DsmError::Db(e) => e.0.clone(),
        }
    }
}

type R<T> = Result<T, DsmError>;

pub use dix_common::jsonx::{py_round, py_sum};

fn f(row: &Row, k: &str) -> f64 {
    row.get(k).and_then(Value::as_f64).unwrap_or(0.0)
}

fn s(row: &Row, k: &str) -> String {
    row.get(k).and_then(Value::as_str).unwrap_or("").to_string()
}

fn cell(id: &str) -> Option<CellIndex> {
    CellIndex::from_str(id).ok()
}

pub fn hex_geometry(id: &str) -> Value {
    let Some(c) = cell(id) else { return Value::Null };
    let mut ring: Vec<Value> = c.boundary().iter().map(|ll| json!([py_round(ll.lng(), 5), py_round(ll.lat(), 5)])).collect();
    if let Some(first) = ring.first().cloned() {
        ring.push(first);
    }
    json!({"type": "Polygon", "coordinates": [ring]})
}

/// {geo_id: value} from a {geo_id: value} object or [{geo_id, value}] rows; null / NaN values are
/// left out, repeats summed (first-seen order kept).
pub fn clean_values(values: &Value) -> IndexMap<String, f64> {
    let pairs: Vec<(Value, Value)> = match values {
        Value::Object(m) => m.iter().map(|(k, v)| (Value::String(k.clone()), v.clone())).collect(),
        Value::Array(a) => a
            .iter()
            .map(|r| (r.get("geo_id").cloned().unwrap_or(Value::Null), r.get("value").cloned().unwrap_or(Value::Null)))
            .collect(),
        _ => vec![],
    };
    let mut out: IndexMap<String, f64> = IndexMap::new();
    for (g, v) in pairs {
        let g = match g {
            Value::String(s) if !s.is_empty() => s,
            Value::Number(n) if n.as_f64() != Some(0.0) => n.to_string(),
            Value::Bool(true) => "True".into(),
            _ => continue,
        };
        let x = match v {
            Value::Number(n) => n.as_f64(),
            Value::String(s) => s.trim().parse::<f64>().ok(),
            Value::Bool(b) => Some(if b { 1.0 } else { 0.0 }),
            _ => None,
        };
        if let Some(x) = x.filter(|x| x.is_finite()) {
            *out.entry(g).or_insert(0.0) += x;
        }
    }
    out
}

pub async fn layer_or_raise(db: &Db, layer_id: &str) -> R<Row> {
    q::get_layer(db, layer_id).await?.ok_or_else(|| DsmError::NotFound(format!("dasymetric layer {layer_id} not found")))
}

#[derive(Default)]
struct Acc {
    spread: f64,
    vw: f64,
    ww: f64,
    area_ha: f64,
    weight: f64,
    units: BTreeSet<String>,
}

fn thousands(n: usize) -> String {
    let s = n.to_string();
    let mut out = String::new();
    for (i, ch) in s.chars().enumerate() {
        if i > 0 && (s.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

/// Spreads {geo_id: value} over a layer's hexagons; a GeoJSON FeatureCollection with the hexagons
/// (properties h3, value, area_ha, units) and a summary of how each unit was spread.
pub async fn distribute(
    db: &Db,
    layer_id: &str,
    vals: &IndexMap<String, f64>,
    mode: &str,
    geometry: bool,
    zeros: bool,
    max_cells: Option<usize>,
) -> R<Map<String, Value>> {
    if !MODES.contains(&mode) {
        return Err(DsmError::Bad(format!("mode must be one of {}", MODES.join(", "))));
    }
    let layer = layer_or_raise(db, layer_id).await?;
    if vals.is_empty() {
        return Err(DsmError::Bad("no values: give [{geo_id, value}] with numbers".into()));
    }
    let weights = weights_of(layer.get("weights").unwrap_or(&Value::Null));
    let grid_id = s(&layer, "grid_id");
    let mut acc: IndexMap<String, Acc> = IndexMap::new();
    let mut method: HashMap<String, Map<String, Value>> = HashMap::new();
    // original geo_id -> id queried this round (itself, then ancestors)
    let mut remaining: IndexMap<String, String> = vals.keys().map(|g| (g.clone(), g.clone())).collect();
    let mut fallback: HashMap<String, String> = HashMap::new();
    let mut unmatched: Vec<String> = vec![];
    while !remaining.is_empty() {
        let mut groups: IndexMap<String, Vec<String>> = IndexMap::new();
        for (orig, qid) in &remaining {
            groups.entry(qid.clone()).or_default().push(orig.clone());
        }
        let qvals: IndexMap<String, f64> = groups
            .iter()
            .map(|(qid, os)| {
                let sum: f64 = py_sum(os.iter().map(|o| vals[o]));
                (qid.clone(), if mode == "spread" { sum } else { sum / os.len() as f64 })
            })
            .collect();
        let (cells, units) = q::distribute_round(db, &grid_id, &weights, &qvals).await?;
        for c in &cells {
            let a = acc.entry(s(c, "h3")).or_default();
            a.spread += f(c, "spread");
            a.vw += f(c, "vw");
            a.ww += f(c, "ww");
            a.area_ha += f(c, "area_ha");
            a.weight += f(c, "weight");
            for u in c.get("units").and_then(Value::as_array).into_iter().flatten() {
                if let Some(os) = u.as_str().and_then(|u| groups.get(u)) {
                    a.units.extend(os.iter().cloned());
                }
            }
        }
        let matched: std::collections::HashSet<String> = units.iter().map(|u| s(u, "geo_id")).collect();
        for u in &units {
            let gid = s(u, "geo_id");
            for o in groups.get(&gid).into_iter().flatten() {
                let weighted = u.get("weighted").and_then(Value::as_bool).unwrap_or(false);
                let mut m = Map::new();
                m.insert("geo_id".into(), json!(o));
                m.insert("method".into(), json!(if weighted { "dasymetric" } else { "area" }));
                m.insert("cells".into(), u.get("cells").cloned().unwrap_or(Value::Null));
                m.insert("area_ha".into(), json!(py_round(f(u, "area_ha"), 1)));
                if gid != *o {
                    m.insert("spread_over".into(), json!(gid));
                    fallback.insert(o.clone(), gid.clone());
                }
                method.insert(o.clone(), m);
            }
        }
        let mut next = IndexMap::new();
        for (qid, os) in &groups {
            if matched.contains(qid) {
                continue;
            }
            for o in os {
                if qid.chars().count() > GUUID_STEP {
                    let keep = qid.chars().count() - GUUID_STEP;
                    next.insert(o.clone(), qid.chars().take(keep).collect::<String>());
                } else {
                    unmatched.push(o.clone());
                }
            }
        }
        remaining = next;
    }
    let mut feats: Vec<Value> = vec![];
    for (id, a) in &acc {
        let value = if mode == "spread" {
            Some(a.spread)
        } else if a.ww > 0.0 {
            Some(a.vw / a.ww)
        } else {
            None
        };
        // hexagons with nothing (no weighted land under a unit with a value) are left out unless asked
        if !zeros && (value.is_none() || (mode == "spread" && value == Some(0.0))) {
            continue;
        }
        let mut ft = json!({"type": "Feature", "id": id, "properties": {
            "h3": id, "value": value, "area_ha": py_round(a.area_ha, 1), "units": a.units.iter().collect::<Vec<_>>()
        }});
        if geometry {
            ft["geometry"] = hex_geometry(id);
        }
        feats.push(ft);
    }
    if let Some(limit) = max_cells.filter(|l| *l > 0 && feats.len() > *l) {
        return Err(DsmError::Bad(format!(
            "{} hexagons; at most {} per answer - choose a coarser layer (lower H3 resolution) or fewer places",
            thousands(feats.len()),
            thousands(limit)
        )));
    }
    let val = |ft: &Value| ft["properties"]["value"].as_f64().unwrap_or(0.0);
    feats.sort_by(|a, b| (-val(a)).partial_cmp(&-val(b)).unwrap_or(std::cmp::Ordering::Equal));
    let total_in: f64 = py_sum(vals.iter().filter(|(g, _)| !unmatched.contains(g)).map(|(_, v)| *v));
    let total_out = (mode == "spread").then(|| py_sum(feats.iter().map(val)));
    let mut notes: Vec<String> = vec![];
    if !fallback.is_empty() {
        notes.push(format!("{} places have no hexagon of their own and were spread over an ancestor", fallback.len()));
    }
    if !unmatched.is_empty() {
        notes.push(format!("{} places are not in this layer's grid (other region, or no land cover)", unmatched.len()));
    }
    let area_units = method.values().filter(|m| m["method"] == "area").count();
    if area_units > 0 {
        notes.push(format!("{area_units} places have no land weighted by this layer: spread by area"));
    }
    let mut units: Vec<Map<String, Value>> = method.into_values().collect();
    units.sort_by(|a, b| a["geo_id"].as_str().cmp(&b["geo_id"].as_str()));
    unmatched.sort();
    let n = feats.len();
    let out = json!({
        "type": "FeatureCollection",
        "layer_id": layer_id, "name": layer.get("name"), "h3_res": layer.get("h3_res"), "mode": mode,
        "weights": layer.get("weights"), "cells": n,
        "total_in": total_in,
        "total_out": total_out,
        "units": units,
        "unmatched": unmatched,
        "notes": notes,
        "features": feats,
    });
    Ok(out.as_object().cloned().unwrap_or_default())
}

fn class_dict(class_ha: &[f64]) -> Map<String, Value> {
    let classes = lulc::classes();
    class_ha
        .iter()
        .enumerate()
        .filter(|(i, v)| **v != 0.0 && *i < classes.len())
        .map(|(i, v)| (classes[i].clone(), json!(py_round(*v, 1))))
        .collect()
}

fn floats(v: Option<&Value>) -> Vec<f64> {
    v.and_then(Value::as_array).map(|a| a.iter().map(|x| x.as_f64().unwrap_or(0.0)).collect()).unwrap_or_default()
}

/// The layer itself as hexagons: weight (weighted hectares), its share of the region (or of
/// geo_id), hectares and hectares per class.
pub async fn layer_map(db: &Db, layer_id: &str, geo_id: Option<&str>, geometry: bool, max_cells: Option<usize>) -> R<Value> {
    let layer = layer_or_raise(db, layer_id).await?;
    let weights = weights_of(layer.get("weights").unwrap_or(&Value::Null));
    let n_classes = lulc::classes().len();
    struct C {
        weight: f64,
        area_ha: f64,
        class_ha: Vec<f64>,
        units: Vec<String>,
    }
    let mut by_cell: IndexMap<String, C> = IndexMap::new();
    for p in q::layer_pieces(db, &s(&layer, "grid_id"), &weights, geo_id).await? {
        let a = by_cell.entry(s(&p, "h3")).or_insert_with(|| C { weight: 0.0, area_ha: 0.0, class_ha: vec![0.0; n_classes], units: vec![] });
        a.weight += f(&p, "weight");
        a.area_ha += f(&p, "area_ha");
        a.units.push(s(&p, "geo_id"));
        for (i, v) in floats(p.get("class_ha")).into_iter().enumerate() {
            if i < a.class_ha.len() {
                a.class_ha[i] += v;
            } else {
                a.class_ha.push(v);
            }
        }
    }
    if let Some(limit) = max_cells.filter(|l| *l > 0 && by_cell.len() > *l) {
        return Err(DsmError::Bad(format!("{} hexagons; at most {} per answer - pass geo_id", thousands(by_cell.len()), thousands(limit))));
    }
    let sum: f64 = py_sum(by_cell.values().map(|a| a.weight));
    let total = if sum == 0.0 { 1.0 } else { sum };
    let mut items: Vec<(String, C)> = by_cell.into_iter().collect();
    items.sort_by(|a, b| (-a.1.weight).partial_cmp(&-b.1.weight).unwrap_or(std::cmp::Ordering::Equal));
    let feats: Vec<Value> = items
        .into_iter()
        .map(|(id, mut a)| {
            a.units.sort();
            let mut ft = json!({"type": "Feature", "id": id, "properties": {
                "h3": id, "value": py_round(a.weight, 2), "share": a.weight / total,
                "area_ha": py_round(a.area_ha, 1), "class_ha": class_dict(&a.class_ha), "units": a.units
            }});
            if geometry {
                ft["geometry"] = hex_geometry(&id);
            }
            ft
        })
        .collect();
    Ok(json!({"type": "FeatureCollection", "layer_id": layer_id, "name": layer.get("name"), "h3_res": layer.get("h3_res"),
              "geo_id": geo_id, "weights": layer.get("weights"), "cells": feats.len(), "features": feats}))
}

/// One hexagon of a layer: its admin unit pieces with hectares per class and weight.
pub async fn cell_detail(db: &Db, layer_id: &str, id: &str) -> R<Map<String, Value>> {
    let layer = layer_or_raise(db, layer_id).await?;
    let Some(c) = cell(id) else { return Err(DsmError::Bad(format!("{id} is not an H3 cell"))) };
    let weights = weights_of(layer.get("weights").unwrap_or(&Value::Null));
    let lut: Vec<f64> = lulc::classes().iter().map(|k| *weights.get(k).unwrap_or(&0.0)).collect();
    let mut pieces = vec![];
    for p in q::cell_pieces(db, &s(&layer, "grid_id"), id).await? {
        let cls = floats(p.get("class_ha"));
        let w: f64 = py_sum(lut.iter().zip(cls.iter()).map(|(w, v)| w * v));
        pieces.push(json!({"geo_id": p.get("geo_id"), "geo_name": p.get("geo_name"), "area_ha": py_round(f(&p, "area_ha"), 1),
                           "weight": py_round(w, 2), "class_ha": class_dict(&cls)}));
    }
    let center = LatLng::from(c);
    let out = json!({
        "layer_id": layer_id, "h3": id, "h3_res": u8::from(c.resolution()),
        "center": [py_round(center.lng(), 5), py_round(center.lat(), 5)],
        "cell_area_ha": py_round(c.area_km2() * 100.0, 1),
        "pieces": pieces, "geometry": hex_geometry(id),
    });
    Ok(out.as_object().cloned().unwrap_or_default())
}

/// The layer of a preset in a region for these places: the finest resolution within
/// [min_res, max_res] whose hexagons under the places number at most max_cells; else the coarsest.
async fn choose_layer(
    db: &Db,
    reg_id: &str,
    preset: &str,
    geo_ids: Vec<String>,
    max_res: Option<i64>,
    min_res: Option<i64>,
    max_cells: Option<usize>,
) -> R<(Row, Vec<Value>)> {
    let res = |l: &Row| l.get("h3_res").and_then(Value::as_i64).unwrap_or(0);
    let mut layers: Vec<Row> = q::list_layers(db, Some(reg_id))
        .await?
        .into_iter()
        .filter(|l| l.get("preset").and_then(Value::as_str) == Some(preset))
        .filter(|l| max_res.is_none_or(|m| res(l) <= m) && min_res.is_none_or(|m| res(l) >= m))
        .collect();
    if layers.is_empty() {
        let between = if max_res.is_some() || min_res.is_some() {
            let show = |v: Option<i64>| v.map(|x| x.to_string()).unwrap_or_else(|| "None".into());
            format!(" between H3 {} and {}", show(min_res), show(max_res))
        } else {
            String::new()
        };
        return Err(DsmError::NotFound(format!("no '{preset}' dasymetric layer in {reg_id}{between}")));
    }
    layers.sort_by_key(|l| -res(l));
    let mut ids: Vec<String> = geo_ids.into_iter().filter(|g| !g.is_empty()).collect();
    ids.sort();
    ids.dedup();
    let mut tried = vec![];
    for lay in &layers {
        let n = q::count_cells(db, &s(lay, "grid_id"), &ids).await?;
        tried.push(json!({"h3_res": res(lay), "cells": n}));
        if max_cells.is_none_or(|m| m == 0 || n as usize <= m) {
            return Ok((lay.clone(), tried));
        }
    }
    Ok((layers.last().cloned().unwrap(), tried))
}

/// distribute() over the preset's layer chosen by choose_layer() for the places with values.
#[allow(clippy::too_many_arguments)]
pub async fn distribute_auto(
    db: &Db,
    reg_id: &str,
    preset: &str,
    values: &Value,
    mode: &str,
    max_res: Option<i64>,
    min_res: Option<i64>,
    geometry: bool,
    zeros: bool,
    max_cells: Option<usize>,
) -> R<Map<String, Value>> {
    let vals = clean_values(values);
    if vals.is_empty() {
        return Err(DsmError::Bad("no values: give [{geo_id, value}] with numbers".into()));
    }
    let (layer, tried) = choose_layer(db, reg_id, preset, vals.keys().cloned().collect(), max_res, min_res, max_cells).await?;
    let mut out = distribute(db, &s(&layer, "layer_id"), &vals, mode, geometry, zeros, max_cells).await?;
    out.insert("auto".into(), json!({"preset": preset, "h3_res": layer.get("h3_res"), "max_res": max_res, "tried": tried}));
    Ok(out)
}
