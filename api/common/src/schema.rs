// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Request bodies checked against the service's OpenAPI schemas (the pydantic models of
// the Python services, recorded in openapi.json), the way FastAPI does: lax coercion ("5" -> 5),
// declared fields only with their defaults filled in (pydantic's model_dump), and every problem
// reported at once as a 422 with its location (["body", "damages", 0, "asset_id"]).

use serde_json::{Map, Value, json};

use crate::web::{ApiError, ApiResult};

pub struct Schemas {
    components: Value,
}

fn fail(problems: &mut Vec<Value>, loc: &[Value], kind: &str, msg: String, input: &Value, ctx: Option<Value>) -> Option<Value> {
    let mut p = json!({"type": kind, "loc": loc, "msg": msg, "input": input});
    if let Some(c) = ctx {
        p["ctx"] = c;
    }
    problems.push(p);
    None
}

fn expected(options: &[Value]) -> String {
    let shown: Vec<String> = options.iter().map(|o| o.as_str().map(|s| format!("'{s}'")).unwrap_or(o.to_string())).collect();
    match shown.len() {
        0 => String::new(),
        1 => shown[0].clone(),
        n => format!("{} or {}", shown[..n - 1].join(", "), shown[n - 1]),
    }
}

impl Schemas {
    /// From the service's openapi.json text.
    pub fn new(openapi: &str) -> Schemas {
        let doc: Value = serde_json::from_str(openapi).unwrap_or(Value::Null);
        Schemas { components: doc["components"]["schemas"].clone() }
    }

    /// A body checked against a component schema by name ("RecordIn") or against an inline schema
    /// such as {"type": "array", "items": {"$ref": "#/components/schemas/RegionLinkIn"}}.
    pub fn body(&self, schema: &str, raw: &[u8]) -> ApiResult<Value> {
        let value: Value = crate::web::body(raw)?;
        let s = if schema.starts_with('{') {
            serde_json::from_str(schema).unwrap_or(Value::Null)
        } else {
            json!({"$ref": format!("#/components/schemas/{schema}")})
        };
        let mut problems = vec![];
        let out = self.check(&s, value, vec![json!("body")], &mut problems);
        if problems.is_empty() { Ok(out.unwrap_or(Value::Null)) } else { Err(ApiError::unprocessable(problems)) }
    }

    /// A value checked against a component schema, outside a request (locations start at the
    /// value itself): the coerced value, or every problem.
    pub fn value(&self, schema: &str, value: Value) -> Result<Value, Vec<Value>> {
        let s = json!({"$ref": format!("#/components/schemas/{schema}")});
        let mut problems = vec![];
        let out = self.check(&s, value, vec![], &mut problems);
        if problems.is_empty() { Ok(out.unwrap_or(Value::Null)) } else { Err(problems) }
    }

    fn resolve<'a>(&'a self, s: &'a Value) -> &'a Value {
        match s.get("$ref").and_then(Value::as_str) {
            Some(r) => &self.components[r.rsplit('/').next().unwrap_or("")],
            None => s,
        }
    }

    fn check(&self, schema: &Value, v: Value, loc: Vec<Value>, problems: &mut Vec<Value>) -> Option<Value> {
        let s = self.resolve(schema);
        if let Some(any) = s.get("anyOf").and_then(Value::as_array) {
            if v.is_null() && any.iter().any(|x| x["type"] == "null") {
                return Some(Value::Null);
            }
            let members: Vec<&Value> = any.iter().filter(|x| x["type"] != "null").collect();
            // pydantic's smart union: a member of exactly the input's type wins over coercion
            let exact = |m: &Value| {
                let t = self.resolve(m).get("type").and_then(Value::as_str).unwrap_or("");
                matches!((t, &v), ("string", Value::String(_)) | ("boolean", Value::Bool(_)) | ("array", Value::Array(_)) | ("object", Value::Object(_)))
                    || (t == "integer" && (v.is_i64() || v.is_u64()))
                    || (t == "number" && v.is_number())
            };
            if let Some(m) = members.iter().find(|m| exact(m)) {
                let mut p = vec![];
                if let Some(x) = self.check(m, v.clone(), loc.clone(), &mut p)
                    && p.is_empty()
                {
                    return Some(x);
                }
            }
            let mut last = vec![];
            for m in &members {
                let mut p = vec![];
                if let Some(x) = self.check(m, v.clone(), loc.clone(), &mut p)
                    && p.is_empty()
                {
                    return Some(x);
                }
                last = p;
            }
            problems.extend(last);
            return None;
        }
        if let Some(options) = s.get("enum").and_then(Value::as_array) {
            if options.contains(&v) {
                return Some(v);
            }
            let e = expected(options);
            return fail(problems, &loc, "literal_error", format!("Input should be {e}"), &v, Some(json!({"expected": e})));
        }
        if let Some(c) = s.get("const") {
            if *c == v {
                return Some(v);
            }
            let e = expected(std::slice::from_ref(c));
            return fail(problems, &loc, "literal_error", format!("Input should be {e}"), &v, Some(json!({"expected": e})));
        }
        let ty = s.get("type").and_then(Value::as_str).unwrap_or("");
        // the input as given, for the messages of the constraints (scalars only)
        let orig = if v.is_array() || v.is_object() { Value::Null } else { v.clone() };
        let out = match ty {
            "string" => match &v {
                Value::String(_) => v.clone(),
                _ => return fail(problems, &loc, "string_type", "Input should be a valid string".into(), &v, None),
            },
            "integer" => match &v {
                Value::Number(n) if n.is_i64() || n.is_u64() => v.clone(),
                Value::Number(n) if n.as_f64().is_some_and(|f| f.fract() == 0.0) => json!(n.as_f64().unwrap() as i64),
                Value::Number(_) => {
                    return fail(problems, &loc, "int_from_float", "Input should be a valid integer, got a number with a fractional part".into(), &v, None);
                }
                Value::String(t) => match t.trim().parse::<i64>() {
                    Ok(i) => json!(i),
                    Err(_) => return fail(problems, &loc, "int_parsing", "Input should be a valid integer, unable to parse string as an integer".into(), &v, None),
                },
                Value::Bool(b) => json!(*b as i64),
                _ => return fail(problems, &loc, "int_type", "Input should be a valid integer".into(), &v, None),
            },
            "number" => match &v {
                Value::Number(n) => json!(n.as_f64().unwrap_or(0.0)),
                Value::String(t) => match t.trim().parse::<f64>() {
                    Ok(f) => json!(f),
                    Err(_) => return fail(problems, &loc, "float_parsing", "Input should be a valid number, unable to parse string as a number".into(), &v, None),
                },
                Value::Bool(b) => json!(if *b { 1.0 } else { 0.0 }),
                _ => return fail(problems, &loc, "float_type", "Input should be a valid number".into(), &v, None),
            },
            "boolean" => match &v {
                Value::Bool(_) => v.clone(),
                Value::Number(n) if n.as_i64() == Some(0) || n.as_i64() == Some(1) => json!(n.as_i64() == Some(1)),
                Value::String(t) => match t.to_lowercase().as_str() {
                    "true" | "1" | "yes" | "on" | "t" | "y" => json!(true),
                    "false" | "0" | "no" | "off" | "f" | "n" => json!(false),
                    _ => return fail(problems, &loc, "bool_parsing", "Input should be a valid boolean, unable to interpret input".into(), &v, None),
                },
                _ => return fail(problems, &loc, "bool_type", "Input should be a valid boolean".into(), &v, None),
            },
            "array" => match v {
                Value::Array(items) => {
                    let item_schema = s.get("items").cloned().unwrap_or(json!({}));
                    let mut out = vec![];
                    for (i, it) in items.into_iter().enumerate() {
                        let mut l = loc.clone();
                        l.push(json!(i));
                        if let Some(x) = self.check(&item_schema, it, l, problems) {
                            out.push(x);
                        }
                    }
                    Value::Array(out)
                }
                other => return fail(problems, &loc, "list_type", "Input should be a valid list".into(), &other, None),
            },
            "object" if s.get("properties").is_some() => match v {
                Value::Object(m) => {
                    let props = s["properties"].as_object().cloned().unwrap_or_default();
                    let required: Vec<&str> = s["required"].as_array().map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
                    let mut out = Map::new();
                    for (name, ps) in &props {
                        let mut l = loc.clone();
                        l.push(json!(name));
                        match m.get(name) {
                            Some(x) => {
                                if let Some(c) = self.check(ps, x.clone(), l, problems) {
                                    out.insert(name.clone(), c);
                                }
                            }
                            None if required.contains(&name.as_str()) => {
                                problems.push(json!({"type": "missing", "loc": l, "msg": "Field required", "input": Value::Object(m.clone())}));
                            }
                            None => {
                                out.insert(name.clone(), self.resolve(ps).get("default").or(ps.get("default")).cloned().unwrap_or(Value::Null));
                            }
                        }
                    }
                    if s.get("additionalProperties") == Some(&Value::Bool(true)) {
                        for (k, x) in &m {
                            if !props.contains_key(k) {
                                out.insert(k.clone(), x.clone());
                            }
                        }
                    }
                    Value::Object(out)
                }
                other => {
                    return fail(problems, &loc, "model_attributes_type", "Input should be a valid dictionary or object to extract fields from".into(), &other, None);
                }
            },
            "object" => match v {
                Value::Object(m) => {
                    // dict[str, X]
                    match s.get("additionalProperties").filter(|a| a.is_object()) {
                        Some(item) => {
                            let mut out = Map::new();
                            for (k, x) in m {
                                let mut l = loc.clone();
                                l.push(json!(k));
                                if let Some(c) = self.check(item, x, l, problems) {
                                    out.insert(k, c);
                                }
                            }
                            Value::Object(out)
                        }
                        None => Value::Object(m),
                    }
                }
                other => return fail(problems, &loc, "dict_type", "Input should be a valid dictionary".into(), &other, None),
            },
            _ => v.clone(),
        };
        // constraints
        if let Some(n) = out.as_f64().filter(|_| matches!(ty, "integer" | "number")) {
            let show = |b: &Value| b.to_string();
            if let Some(m) = s.get("maximum").filter(|m| m.as_f64().is_some_and(|m| n > m)) {
                return fail(problems, &loc, "less_than_equal", format!("Input should be less than or equal to {}", show(m)), &orig, Some(json!({"le": m})));
            }
            if let Some(m) = s.get("minimum").filter(|m| m.as_f64().is_some_and(|m| n < m)) {
                return fail(problems, &loc, "greater_than_equal", format!("Input should be greater than or equal to {}", show(m)), &orig, Some(json!({"ge": m})));
            }
        }
        if let Some(t) = out.as_str().filter(|_| ty == "string") {
            let len = t.chars().count() as u64;
            if let Some(m) = s.get("minLength").and_then(Value::as_u64).filter(|m| len < *m) {
                let p = if m == 1 { "" } else { "s" };
                return fail(problems, &loc, "string_too_short", format!("String should have at least {m} character{p}"), &orig, Some(json!({"min_length": m})));
            }
            if let Some(m) = s.get("maxLength").and_then(Value::as_u64).filter(|m| len > *m) {
                let p = if m == 1 { "" } else { "s" };
                return fail(problems, &loc, "string_too_long", format!("String should have at most {m} character{p}"), &orig, Some(json!({"max_length": m})));
            }
            if let Some(p) = s.get("pattern").and_then(Value::as_str)
                && let Ok(re) = regex::Regex::new(p)
                && !re.is_match(t)
            {
                return fail(problems, &loc, "string_pattern_mismatch", format!("String should match pattern '{p}'"), &orig, Some(json!({"pattern": p})));
            }
        }
        Some(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_like_fastapi() {
        let openapi = r##"{"components": {"schemas": {
            "Item": {"properties": {"id": {"type": "string"}, "n": {"anyOf": [{"type": "integer"}, {"type": "null"}], "default": null}},
                     "required": ["id"], "type": "object"},
            "Box": {"properties": {"items": {"type": "array", "items": {"$ref": "#/components/schemas/Item"}},
                                   "kind": {"enum": ["a", "b"], "type": "string", "default": "a"}},
                    "required": ["items"], "type": "object"}}}}"##;
        let s = Schemas::new(openapi);
        let ok = s.body("Box", br#"{"items": [{"id": "x", "n": "5", "extra": 1}]}"#).unwrap();
        assert_eq!(ok, json!({"items": [{"id": "x", "n": 5}], "kind": "a"}));
        let err = s.body("Box", br#"{"items": [{"n": 1.5}], "kind": "c"}"#).unwrap_err();
        let d = err.detail.as_array().unwrap();
        assert_eq!(d.len(), 3);
        assert_eq!(d[0]["loc"], json!(["body", "items", 0, "id"]));
        assert_eq!(d[1]["type"], "int_from_float");
        assert_eq!(d[2]["msg"], "Input should be 'a' or 'b'");
    }
}
