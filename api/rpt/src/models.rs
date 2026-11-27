// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Reports authoring shapes and their validation (DIX_4 reports.py rules). Request
// bodies are checked against the pydantic models recorded in openapi.json (dix_common::schema); the
// rules a JSON schema cannot say are here: a query needs a target or a mode, a scenario-produced
// result names its scenario, section and query keys are unique, and pydantic's model_dump options
// (exclude_none) when a body is stored.

use serde_json::{Map, Value, json};

pub const QUERY_TARGETS: &[&str] = &["sectors", "assets", "human", "economic", "records", "dsi"];

/// Effective target of a stored query: `target`, else DIX_4's legacy `mode` (sector -> assets).
pub fn resolve_target(query: &Value) -> String {
    if let Some(t) = query.get("target").and_then(Value::as_str)
        && QUERY_TARGETS.contains(&t)
    {
        return t.to_string();
    }
    if query.get("mode").and_then(Value::as_str) == Some("human") { "human".into() } else { "assets".into() }
}

/// pydantic's exclude_none: null fields dropped at every depth.
pub fn exclude_none(v: &Value) -> Value {
    match v {
        Value::Object(m) => Value::Object(m.iter().filter(|(_, x)| !x.is_null()).map(|(k, x)| (k.clone(), exclude_none(x))).collect()),
        Value::Array(a) => Value::Array(a.iter().map(exclude_none).collect()),
        other => other.clone(),
    }
}

fn value_error(loc: Value, msg: &str, input: &Value) -> Value {
    json!({"type": "value_error", "loc": loc, "msg": format!("Value error, {msg}"), "input": input, "ctx": {"error": {}}})
}

/// QueryDefinition's model validator: either target or mode is required.
pub fn check_query(q: &Value, loc: Value) -> Option<Value> {
    let set = |k: &str| q.get(k).is_some_and(crate::truthy);
    (!set("target") && !set("mode")).then(|| value_error(loc, "either target or mode is required", q))
}

/// ResultStyle's validator: a scenario-produced result names its scenario.
pub fn check_style(style: &Value, loc: Value) -> Option<Value> {
    let kind = style.get("kind").and_then(Value::as_str).unwrap_or("");
    (kind.starts_with("scenario_") && !style.get("sce_id").is_some_and(crate::truthy))
        .then(|| value_error(loc, "style.sce_id is required for a scenario-produced result", style))
}

/// ReportOptions: unique section keys and, per section, unique query keys; every query checked.
pub fn check_options(options: &Value, loc: Vec<Value>) -> Vec<Value> {
    let mut problems = vec![];
    let sections = options.get("sections").and_then(Value::as_array).cloned().unwrap_or_default();
    let keys: Vec<&str> = sections.iter().filter_map(|s| s["key"].as_str()).collect();
    if keys.len() != keys.iter().collect::<std::collections::HashSet<_>>().len() {
        let mut l = loc.clone();
        l.push(json!("sections"));
        problems.push(value_error(Value::Array(l), "duplicate section keys", &json!(sections)));
    }
    for (i, s) in sections.iter().enumerate() {
        let queries = s.get("queries").and_then(Value::as_array).cloned().unwrap_or_default();
        let qk: Vec<&str> = queries.iter().filter_map(|q| q["key"].as_str()).collect();
        if qk.len() != qk.iter().collect::<std::collections::HashSet<_>>().len() {
            let mut l = loc.clone();
            l.extend([json!("sections"), json!(i), json!("queries")]);
            problems.push(value_error(Value::Array(l), "duplicate query keys", &json!(queries)));
        }
        for (j, q) in queries.iter().enumerate() {
            let mut l = loc.clone();
            l.extend([json!("sections"), json!(i), json!("queries"), json!(j), json!("query")]);
            if let Some(p) = check_query(&q["query"], Value::Array(l)) {
                problems.push(p);
            }
        }
    }
    problems
}

/// The fields of a validated body that were sent (pydantic's exclude_unset).
pub fn only_sent(validated: &Value, raw: &Map<String, Value>) -> Map<String, Value> {
    validated.as_object().map(|m| m.iter().filter(|(k, _)| raw.contains_key(*k)).map(|(k, v)| (k.clone(), v.clone())).collect()).unwrap_or_default()
}
