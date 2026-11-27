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

/// Python's repr of a float (json.dumps writes floats this way): shortest digits, exponent form
/// below 1e-4 or from 1e16 (1e+16, 1e-05), else positional with at least one decimal (5.0).
pub fn py_float_repr(f: f64) -> String {
    if f.is_nan() {
        return "NaN".into();
    }
    if f.is_infinite() {
        return if f > 0.0 { "Infinity".into() } else { "-Infinity".into() };
    }
    if f == 0.0 {
        return if f.is_sign_negative() { "-0.0".into() } else { "0.0".into() };
    }
    let e = format!("{f:e}"); // shortest round-trip digits: d.ddde<exp>
    let (mant, exp) = e.split_once('e').unwrap_or((&e, "0"));
    let exp: i32 = exp.parse().unwrap_or(0);
    let sign = if mant.starts_with('-') { "-" } else { "" };
    let digits: String = mant.chars().filter(|c| c.is_ascii_digit()).collect();
    if !(-4..16).contains(&exp) {
        let m = if digits.len() > 1 { format!("{}.{}", &digits[..1], &digits[1..]) } else { digits.clone() };
        return format!("{sign}{m}e{}{:02}", if exp < 0 { '-' } else { '+' }, exp.abs());
    }
    let n = digits.len() as i32;
    if exp >= 0 {
        if n <= exp + 1 {
            format!("{sign}{digits}{}.0", "0".repeat((exp + 1 - n) as usize))
        } else {
            format!("{sign}{}.{}", &digits[..(exp + 1) as usize], &digits[(exp + 1) as usize..])
        }
    } else {
        format!("{sign}0.{}{digits}", "0".repeat((-exp - 1) as usize))
    }
}

/// Python's json.dumps(v) with its defaults: ", " and ": " separators, non-ASCII escaped.
pub fn py_dumps(v: &Value) -> String {
    py_dumps_with(v, true)
}

/// json.dumps(v, ensure_ascii=False): the same, non-ASCII characters kept.
pub fn py_dumps_unicode(v: &Value) -> String {
    py_dumps_with(v, false)
}

fn py_dumps_with(v: &Value, ascii: bool) -> String {
    let py_dumps = |x: &Value| py_dumps_with(x, ascii);
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => (if *b { "true" } else { "false" }).into(),
        Value::Number(n) => match (n.as_i64(), n.as_u64()) {
            (Some(i), _) => i.to_string(),
            (_, Some(u)) => u.to_string(),
            _ => py_float_repr(n.as_f64().unwrap_or(0.0)),
        },
        Value::String(s) => {
            let mut out = String::from('"');
            for c in s.chars() {
                match c {
                    '"' => out.push_str(r#"\""#),
                    '\\' => out.push_str(r"\\"),
                    '\n' => out.push_str(r"\n"),
                    '\r' => out.push_str(r"\r"),
                    '\t' => out.push_str(r"\t"),
                    '\u{8}' => out.push_str(r"\b"),
                    '\u{c}' => out.push_str(r"\f"),
                    c if (c as u32) < 0x20 || (ascii && (c as u32) > 0x7e) => {
                        let mut buf = [0u16; 2];
                        for u in c.encode_utf16(&mut buf) {
                            out.push_str(&format!(r"\u{u:04x}"));
                        }
                    }
                    c => out.push(c),
                }
            }
            out.push('"');
            out
        }
        Value::Array(a) => format!("[{}]", a.iter().map(py_dumps).collect::<Vec<_>>().join(", ")),
        Value::Object(m) => format!(
            "{{{}}}",
            m.iter().map(|(k, x)| format!("{}: {}", py_dumps(&Value::String(k.clone())), py_dumps(x))).collect::<Vec<_>>().join(", ")
        ),
    }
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
    fn python_json() {
        assert_eq!(py_float_repr(5.0), "5.0");
        assert_eq!(py_float_repr(1e16), "1e+16");
        assert_eq!(py_float_repr(0.0001), "0.0001");
        assert_eq!(py_float_repr(1e-5), "1e-05");
        assert_eq!(py_float_repr(123.456), "123.456");
        assert_eq!(py_dumps(&json!({"a": [1, 2.5, "é"]})), "{\"a\": [1, 2.5, \"\\u00e9\"]}");
    }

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
