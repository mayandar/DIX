// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Land cover classes, raster class schemes and weight presets (lulc.json, written from
// the Python dix_dsm.lulc that builds the grids, so both read the same tables) and the weights:
// resolving a preset or {class: weight} object, and a piece's weight as SQL.

use std::sync::LazyLock;

use indexmap::IndexMap;
use serde_json::Value;

pub static LULC: LazyLock<Value> = LazyLock::new(|| serde_json::from_str(include_str!("../lulc.json")).expect("lulc.json"));

/// Canonical classes, in the order of dsm.grid_cells.class_ha (1-based in SQL arrays).
pub fn classes() -> Vec<String> {
    LULC["classes"].as_array().unwrap().iter().map(|c| c.as_str().unwrap().to_string()).collect()
}

fn class_index(name: &str) -> Option<usize> {
    classes().iter().position(|c| c == name)
}

pub fn preset_names() -> Vec<String> {
    LULC["presets"].as_object().unwrap().keys().cloned().collect()
}

pub type Weights = IndexMap<String, f64>;

/// (preset name or None, {class: weight}) from a preset name or a {class: weight} object.
pub fn resolve_weights(weights: &Value) -> Result<(Option<String>, Weights), String> {
    let w = match weights {
        Value::Null => Value::String("population".into()),
        Value::String(s) if s.is_empty() => Value::String("population".into()),
        v => v.clone(),
    };
    match &w {
        Value::String(name) => {
            let p = LULC["presets"].get(name).ok_or_else(|| {
                format!("unknown preset '{name}' (use {} or a {{class: weight}} object)", preset_names().join(", "))
            })?;
            let out = p["weights"].as_object().unwrap().iter().map(|(k, v)| (k.clone(), v.as_f64().unwrap_or(0.0))).collect();
            Ok((Some(name.clone()), out))
        }
        Value::Object(m) => {
            let mut out = Weights::new();
            for (k, v) in m {
                let name = k.trim().to_lowercase().replace(' ', "_");
                if class_index(&name).is_none() {
                    return Err(format!("unknown land cover class '{k}' (use {})", classes().join(", ")));
                }
                let w = match v {
                    Value::Number(n) => n.as_f64(),
                    Value::String(s) => s.trim().parse::<f64>().ok(),
                    Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
                    _ => None,
                }
                .ok_or_else(|| format!("weight of {name} is not a number"))?;
                if !w.is_finite() || w < 0.0 {
                    return Err(format!("weight of {name} must be zero or positive"));
                }
                if w != 0.0 {
                    out.insert(name, w);
                }
            }
            if out.is_empty() {
                return Err("every weight is zero".into());
            }
            Ok((None, out))
        }
        _ => Err("weights must be a preset name or a {class: weight} object".into()),
    }
}

/// Weights from a layer's stored jsonb.
pub fn weights_of(v: &Value) -> Weights {
    v.as_object().map(|m| m.iter().map(|(k, x)| (k.clone(), x.as_f64().unwrap_or(0.0))).collect()).unwrap_or_default()
}

/// Python's repr of a float (1.0, 0.05), as the SQL text of a weight.
fn float_repr(w: f64) -> String {
    format!("{w:?}")
}

/// SQL expression of a piece's weight from its hectares per class (validated floats only, no user text).
pub fn weight_sql(weights: &Weights, column: &str) -> String {
    let mut items: Vec<(&String, &f64)> = weights.iter().collect();
    items.sort_by(|a, b| a.0.cmp(b.0));
    let terms: Vec<String> = items
        .into_iter()
        .filter_map(|(c, w)| {
            let i = class_index(c)?;
            (*w != 0.0).then(|| format!("COALESCE({column}[{}], 0) * {}", i + 1, float_repr(*w)))
        })
        .collect();
    if terms.is_empty() { "0".into() } else { format!("({})", terms.join(" + ")) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn weights() {
        let (p, w) = resolve_weights(&json!("built")).unwrap();
        assert_eq!(p.as_deref(), Some("built"));
        assert_eq!(weight_sql(&w, "c.class_ha"), "(COALESCE(c.class_ha[5], 0) * 1.0)");
        assert!(resolve_weights(&json!({"lava": 1})).is_err());
        assert!(resolve_weights(&json!({"crops": 0})).unwrap_err().contains("zero"));
    }
}
