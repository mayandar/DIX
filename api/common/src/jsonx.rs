// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: How MCP tool results are written (port of dix_common/mcp_tools.py): ONE compact
// JSON text (no indentation, no empty fields, whole numbers without ".0"); an oversized result
// keeps the rows of its longest list that fit and a `truncated` note says how many were left out.

use serde_json::{Map, Number, Value, json};

/// Python's built-in sum() of floats: since Python 3.12 it is a compensated (Neumaier) sum, so a
/// port must not add floats in a plain loop where the Python code calls sum().
pub fn py_sum<I: IntoIterator<Item = f64>>(items: I) -> f64 {
    let (mut total, mut c) = (0.0f64, 0.0f64);
    for x in items {
        let t = total + x;
        if total.abs() >= x.abs() {
            c += (total - t) + x;
        } else {
            c += (x - t) + total;
        }
        total = t;
    }
    if c != 0.0 && c.is_finite() { total + c } else { total }
}

/// Python's round(x, n): the exact value rounded to n decimals (half to even).
pub fn py_round(x: f64, n: usize) -> f64 {
    format!("{x:.n$}").parse().unwrap_or(x)
}

/// JSON-ready copy for tools: no null fields in objects, whole floats as integers.
pub fn clean(value: Value) -> Value {
    match value {
        Value::Object(m) => Value::Object(m.into_iter().filter(|(_, v)| !v.is_null()).map(|(k, v)| (k, clean(v))).collect()),
        Value::Array(a) => Value::Array(a.into_iter().map(clean).collect()),
        Value::Number(n) if n.is_f64() => {
            let f = n.as_f64().unwrap_or(0.0);
            if f.fract() == 0.0 && f.abs() < 9_007_199_254_740_992.0 {
                Value::Number(Number::from(f as i64))
            } else {
                Value::Number(n)
            }
        }
        v => v,
    }
}

pub fn dumps(v: &Value) -> String {
    serde_json::to_string(v).unwrap_or_default()
}

fn char_len(s: &str) -> usize {
    s.chars().count()
}

fn cut(text: &str, max_chars: usize) -> String {
    let head: String = text.chars().take(max_chars).collect();
    format!("{head}\n... (cut: result too long)")
}

/// How many leading rows serialize within `room` characters.
fn fit(rows: &[Value], room: i64) -> usize {
    let mut used: i64 = 0;
    let mut n = 0;
    for row in rows {
        used += char_len(&dumps(row)) as i64 + 1;
        if used > room {
            break;
        }
        n += 1;
    }
    n
}

/// The tool result as compact JSON, cut to max_chars the way the Python services do.
pub fn to_text(value: Value, max_chars: usize) -> String {
    if let Value::String(s) = &value {
        return if char_len(s) <= max_chars { s.clone() } else { cut(s, max_chars) };
    }
    let value = clean(value);
    let text = dumps(&value);
    if char_len(&text) <= max_chars {
        return text;
    }
    let mut obj: Map<String, Value> = match value {
        Value::Array(a) => Map::from_iter([("items".to_string(), Value::Array(a))]),
        Value::Object(m) => m,
        _ => return cut(&text, max_chars),
    };
    let key = obj
        .iter()
        .filter(|(_, v)| v.is_array())
        .max_by_key(|(_, v)| char_len(&dumps(v)))
        .map(|(k, _)| k.clone());
    let Some(key) = key else {
        return cut(&text, max_chars);
    };
    let total_len = char_len(&dumps(&Value::Object(obj.clone())));
    let rows = obj.get(&key).and_then(Value::as_array).cloned().unwrap_or_default();
    let room = max_chars as i64 - (total_len as i64 - char_len(&dumps(&Value::Array(rows.clone()))) as i64) - 200;
    let kept = fit(&rows, room);
    obj.insert(key.clone(), Value::Array(rows[..kept].to_vec()));
    obj.insert(
        "truncated".into(),
        json!({
            "field": key, "returned": kept, "available": rows.len(),
            "hint": "result cut to fit: narrow the filters, or page with limit / offset where the tool has them"
        }),
    );
    dumps(&Value::Object(obj))
}

/// The rows without the fields a list does not need (the one-item tool still gives them).
pub fn without(rows: Vec<crate::db::Row>, fields: &[&str]) -> Value {
    Value::Array(
        rows.into_iter()
            .map(|mut r| {
                for f in fields {
                    r.shift_remove(*f);
                }
                Value::Object(r)
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn python_sum_and_round() {
        assert_eq!(py_sum([0.1; 10]), 1.0);
        assert_eq!(py_sum([1e100, 1.0, -1e100]), 1.0);
        assert_eq!(py_round(2.675, 2), 2.67);
        assert_eq!(py_round(0.125, 2), 0.12);
    }

    #[test]
    fn cleans_and_cuts() {
        assert_eq!(to_text(json!({"a": null, "b": 2.0, "c": 1.5}), 100), r#"{"b":2,"c":1.5}"#);
        let rows: Vec<Value> = (0..100).map(|i| json!({"id": i, "name": "x".repeat(50)})).collect();
        let t: Value = serde_json::from_str(&to_text(Value::Array(rows), 1000)).unwrap();
        assert_eq!(t["truncated"]["field"], "items");
        assert_eq!(t["truncated"]["available"], 100);
        assert!(t["items"].as_array().unwrap().len() < 100);
    }
}
