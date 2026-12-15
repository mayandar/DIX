// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: MCP server of a dix service: JSON-RPC over Streamable HTTP at /mcp (stateless,
// plain JSON answers: no session to create, hold open or lose when a service restarts) and over
// stdio for local AI clients. The tool catalogue (names, descriptions, input schemas, read-only
// annotations) is the service's mcp.json; arguments are checked and completed with defaults from
// those schemas before the service's handler runs. Results follow jsonx::to_text, and an identical
// call is answered from memory for MCP_CACHE_SECONDS.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use futures::future::BoxFuture;
use serde_json::{Map, Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

use crate::jsonx;

pub const PROTOCOL_VERSIONS: &[&str] = &["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
const CACHE_ENTRIES: usize = 256;

/// Validated tool arguments (defaults already filled in from the input schema).
#[derive(Clone, Debug, Default)]
pub struct Args(pub Map<String, Value>);

impl Args {
    pub fn get(&self, k: &str) -> Option<&Value> {
        self.0.get(k).filter(|v| !v.is_null())
    }
    pub fn str(&self, k: &str) -> String {
        self.opt_str(k).unwrap_or_default()
    }
    pub fn opt_str(&self, k: &str) -> Option<String> {
        self.get(k).and_then(|v| v.as_str()).map(str::to_string)
    }
    pub fn i64(&self, k: &str) -> i64 {
        self.opt_i64(k).unwrap_or(0)
    }
    pub fn opt_i64(&self, k: &str) -> Option<i64> {
        self.get(k).and_then(|v| v.as_i64())
    }
    pub fn f64(&self, k: &str) -> f64 {
        self.opt_f64(k).unwrap_or(0.0)
    }
    pub fn opt_f64(&self, k: &str) -> Option<f64> {
        self.get(k).and_then(|v| v.as_f64())
    }
    pub fn bool(&self, k: &str) -> bool {
        self.get(k).and_then(|v| v.as_bool()).unwrap_or(false)
    }
    pub fn opt_bool(&self, k: &str) -> Option<bool> {
        self.get(k).and_then(|v| v.as_bool())
    }
    pub fn value(&self, k: &str) -> Value {
        self.get(k).cloned().unwrap_or(Value::Null)
    }
    /// Regions as one comma separated string: "COL", "COL,ECU" or ["COL", "ECU"]; None when empty.
    pub fn regions(&self, k: &str) -> Option<String> {
        let v = match self.get(k)? {
            Value::Array(a) => a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(","),
            other => other.as_str()?.to_string(),
        };
        let regs = crate::sql::regions_of(&v);
        (!regs.is_empty()).then(|| regs.join(","))
    }
    pub fn str_list(&self, k: &str) -> Option<Vec<String>> {
        self.get(k).and_then(|v| v.as_array()).map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
    }
}

pub type ToolResult = Result<Value, String>;

/// A service's tools and resources.
pub trait Tools: Send + Sync + 'static {
    fn call<'a>(&'a self, name: &'a str, args: Args) -> BoxFuture<'a, ToolResult>;

    /// A resource by URI (Ok(None) = no such resource).
    fn read_resource<'a>(&'a self, _uri: &'a str) -> BoxFuture<'a, Result<Option<Value>, String>> {
        Box::pin(async { Ok(None) })
    }
}

pub struct ServerInfo {
    pub name: String,
    pub title: String,
    pub description: String,
    pub version: String,
    pub instructions: String,
}

pub struct McpServer {
    pub info: ServerInfo,
    catalogue: Vec<Value>,
    schemas: HashMap<String, Value>,
    templates: Vec<Value>,
    no_cache: HashSet<String>,
    max_chars_for: HashMap<String, usize>,
    tools: Arc<dyn Tools>,
    max_chars: usize,
    ttl: Duration,
    cache: Mutex<HashMap<String, (Instant, String)>>,
}

impl McpServer {
    /// `catalogue` is the service's mcp.json: {"tools": [...], "resourceTemplates": [...],
    /// "noCache": ["tool", ...], "maxChars": {"tool": n}}.
    pub fn new(info: ServerInfo, catalogue: &str, tools: Arc<dyn Tools>, max_chars: usize, cache_seconds: u64) -> Self {
        let cat: Value = serde_json::from_str(catalogue).expect("mcp.json is valid JSON");
        let list: Vec<Value> = cat["tools"].as_array().cloned().unwrap_or_default();
        let schemas = list
            .iter()
            .map(|t| (t["name"].as_str().unwrap_or("").to_string(), t["inputSchema"].clone()))
            .collect();
        McpServer {
            info,
            schemas,
            catalogue: list,
            templates: cat["resourceTemplates"].as_array().cloned().unwrap_or_default(),
            no_cache: cat["noCache"]
                .as_array()
                .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
                .unwrap_or_default(),
            max_chars_for: cat["maxChars"]
                .as_object()
                .map(|m| m.iter().filter_map(|(k, v)| v.as_u64().map(|n| (k.clone(), n as usize))).collect())
                .unwrap_or_default(),
            tools,
            max_chars,
            ttl: Duration::from_secs(cache_seconds),
            cache: Mutex::new(HashMap::new()),
        }
    }

    pub fn tool_names(&self) -> Vec<String> {
        self.catalogue.iter().filter_map(|t| t["name"].as_str().map(str::to_string)).collect()
    }

    /// Calls a tool as an MCP client would; Err is the error text (isError: true).
    pub async fn call_tool(&self, name: &str, raw: Map<String, Value>) -> Result<String, String> {
        let Some(schema) = self.schemas.get(name) else {
            return Err(format!("Unknown tool: {name}"));
        };
        let args = validate(name, schema, raw).map_err(|e| format!("Error executing tool {name}: {e}"))?;
        let use_cache = !self.ttl.is_zero() && !self.no_cache.contains(name);
        let key = format!("{name}\u{1}{}", canonical(&Value::Object(args.0.clone())));
        if use_cache
            && let Some((until, text)) = self.cache.lock().unwrap().get(&key)
            && *until > Instant::now()
        {
            return Ok(text.clone());
        }
        // as the Python SDK: argument errors are explained, a failure inside the tool is not
        let value = self.tools.call(name, args).await.map_err(|e| {
            tracing::warn!("tool {name} failed: {e}");
            format!("Error executing tool {name}")
        })?;
        let text = jsonx::to_text(value, *self.max_chars_for.get(name).unwrap_or(&self.max_chars));
        if use_cache {
            let mut c = self.cache.lock().unwrap();
            let now = Instant::now();
            c.retain(|_, (until, _)| *until > now);
            if c.len() >= CACHE_ENTRIES * self.catalogue.len().max(1) {
                if let Some(oldest) = c.iter().min_by_key(|(_, (u, _))| *u).map(|(k, _)| k.clone()) {
                    c.remove(&oldest);
                }
            }
            c.insert(key, (now + self.ttl, text.clone()));
        }
        Ok(text)
    }

    /// One JSON-RPC message; None for notifications (no answer).
    pub async fn handle(&self, msg: Value) -> Option<Value> {
        let id = msg.get("id").cloned();
        let method = msg.get("method").and_then(|m| m.as_str()).unwrap_or("").to_string();
        let params = msg.get("params").cloned().unwrap_or(json!({}));
        let id = match id {
            None => return None, // notification (notifications/initialized, cancelled, ...)
            Some(id) => id,
        };
        let result: Result<Value, (i64, String, Option<Value>)> = match method.as_str() {
            "initialize" => {
                let asked = params["protocolVersion"].as_str().unwrap_or("");
                let version = if PROTOCOL_VERSIONS.contains(&asked) { asked } else { PROTOCOL_VERSIONS.last().unwrap() };
                Ok(json!({
                    "capabilities": {
                        "prompts": {"listChanged": false},
                        "resources": {"listChanged": false, "subscribe": false},
                        "tools": {"listChanged": false}
                    },
                    "instructions": self.info.instructions,
                    "protocolVersion": version,
                    "serverInfo": {
                        "description": self.info.description,
                        "name": self.info.name,
                        "title": self.info.title,
                        "version": self.info.version
                    }
                }))
            }
            "ping" => Ok(json!({})),
            "tools/list" => Ok(json!({ "tools": self.catalogue })),
            "tools/call" => {
                let name = params["name"].as_str().unwrap_or("").to_string();
                let args = params["arguments"].as_object().cloned().unwrap_or_default();
                let (text, is_error) = match self.call_tool(&name, args).await {
                    Ok(t) => (t, false),
                    Err(e) => (e, true),
                };
                Ok(json!({ "content": [{"type": "text", "text": text}], "isError": is_error }))
            }
            "resources/list" => Ok(json!({ "resources": [] })),
            "resources/templates/list" => Ok(json!({ "resourceTemplates": self.templates })),
            "resources/read" => {
                let uri = params["uri"].as_str().unwrap_or("").to_string();
                match self.tools.read_resource(&uri).await {
                    Ok(Some(v)) => {
                        let mime = self
                            .templates
                            .iter()
                            .find(|t| template_matches(t["uriTemplate"].as_str().unwrap_or(""), &uri))
                            .and_then(|t| t["mimeType"].as_str())
                            .unwrap_or("application/json")
                            .to_string();
                        let text = match v {
                            Value::String(s) => s,
                            v => serde_json::to_string_pretty(&v).unwrap_or_default(),
                        };
                        Ok(json!({ "contents": [{"mimeType": mime, "text": text, "uri": uri}] }))
                    }
                    Ok(None) => Err((-32602, format!("Unknown resource: {uri}"), None)),
                    Err(e) => Err((0, format!("Error reading resource {uri}: {e}"), None)),
                }
            }
            "prompts/list" => Ok(json!({ "prompts": [] })),
            "resources/subscribe" | "resources/unsubscribe" | "logging/setLevel" => Ok(json!({})),
            _ => Err((-32601, "Method not found".into(), Some(Value::String(method.clone())))),
        };
        Some(match result {
            Ok(r) => json!({ "jsonrpc": "2.0", "id": id, "result": r }),
            Err((code, message, data)) => {
                let mut e = json!({ "code": code, "message": message });
                if let Some(d) = data {
                    e["data"] = d;
                }
                json!({ "jsonrpc": "2.0", "id": id, "error": e })
            }
        })
    }

    /// MCP over stdio: one JSON-RPC message per line in, one per line out.
    pub async fn run_stdio(self: Arc<Self>) -> anyhow::Result<()> {
        let mut lines = BufReader::new(tokio::io::stdin()).lines();
        let mut out = tokio::io::stdout();
        while let Some(line) = lines.next_line().await? {
            if line.trim().is_empty() {
                continue;
            }
            let answer = match serde_json::from_str::<Value>(&line) {
                Ok(Value::Array(batch)) => {
                    let mut answers = vec![];
                    for m in batch {
                        if let Some(a) = self.handle(m).await {
                            answers.push(a);
                        }
                    }
                    (!answers.is_empty()).then_some(Value::Array(answers))
                }
                Ok(msg) => self.handle(msg).await,
                Err(_) => Some(parse_error()),
            };
            if let Some(a) = answer {
                out.write_all(format!("{}\n", jsonx::dumps(&a)).as_bytes()).await?;
                out.flush().await?;
            }
        }
        Ok(())
    }
}

fn parse_error() -> Value {
    json!({"jsonrpc": "2.0", "id": null, "error": {"code": -32700, "message": "Parse error"}})
}

/// `geo://{geo_id}` matches `geo://00046`.
fn template_matches(template: &str, uri: &str) -> bool {
    let prefix = template.split('{').next().unwrap_or("");
    !prefix.is_empty() && uri.starts_with(prefix)
}

/// The value of `{name}` in a URI matched against a template.
pub fn template_var(template: &str, uri: &str) -> Option<String> {
    let prefix = template.split('{').next()?;
    let suffix = template.rsplit('}').next()?;
    let rest = uri.strip_prefix(prefix)?;
    let v = rest.strip_suffix(suffix).unwrap_or(rest);
    (!v.is_empty()).then(|| v.to_string())
}

/// POST /mcp
pub async fn http_post(State(server): State<Arc<McpServer>>, body: Bytes) -> Response {
    let msg: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => return (StatusCode::BAD_REQUEST, axum::Json(parse_error())).into_response(),
    };
    match msg {
        Value::Array(batch) => {
            let mut answers = vec![];
            for m in batch {
                if let Some(a) = server.handle(m).await {
                    answers.push(a);
                }
            }
            if answers.is_empty() { StatusCode::ACCEPTED.into_response() } else { axum::Json(Value::Array(answers)).into_response() }
        }
        m => match server.handle(m).await {
            Some(a) => axum::Json(a).into_response(),
            None => StatusCode::ACCEPTED.into_response(),
        },
    }
}

/// GET / DELETE /mcp: stateless server, no event stream and no session to close.
pub async fn http_other() -> Response {
    (
        StatusCode::METHOD_NOT_ALLOWED,
        [(axum::http::header::ALLOW, "POST")],
        axum::Json(json!({"jsonrpc": "2.0", "id": "server-error", "error": {"code": -32000, "message": "Method Not Allowed"}})),
    )
        .into_response()
}

fn canonical(v: &Value) -> String {
    match v {
        Value::Object(m) => {
            let mut keys: Vec<&String> = m.keys().collect();
            keys.sort();
            let inner: Vec<String> = keys.iter().map(|k| format!("{}:{}", jsonx::dumps(&json!(k)), canonical(&m[*k]))).collect();
            format!("{{{}}}", inner.join(","))
        }
        Value::Array(a) => format!("[{}]", a.iter().map(canonical).collect::<Vec<_>>().join(",")),
        v => jsonx::dumps(v),
    }
}

// ------------------------------------------------------------ argument checking (pydantic-like)

/// Python's repr of a JSON value, as pydantic shows inputs in its messages.
fn py_repr(v: &Value) -> String {
    match v {
        Value::Null => "None".into(),
        Value::Bool(b) => if *b { "True".into() } else { "False".into() },
        Value::Number(n) => n.to_string(),
        Value::String(s) => {
            if s.contains('\'') && !s.contains('"') {
                format!("\"{s}\"")
            } else {
                format!("'{}'", s.replace('\\', "\\\\").replace('\'', "\\'"))
            }
        }
        Value::Array(a) => format!("[{}]", a.iter().map(py_repr).collect::<Vec<_>>().join(", ")),
        Value::Object(m) => format!("{{{}}}", m.iter().map(|(k, v)| format!("'{k}': {}", py_repr(v))).collect::<Vec<_>>().join(", ")),
    }
}

const PYDANTIC_URL: &str = "https://errors.pydantic.dev/2.14/v";

fn type_name(v: &Value) -> &'static str {
    match v {
        Value::Null => "NoneType",
        Value::Bool(_) => "bool",
        Value::Number(n) if n.is_f64() => "float",
        Value::Number(_) => "int",
        Value::String(_) => "str",
        Value::Array(_) => "list",
        Value::Object(_) => "dict",
    }
}

struct Problem {
    kind: &'static str,
    msg: String,
}

fn coerce(schema: &Value, v: Value, defs: &Value) -> Result<Value, Problem> {
    if let Some(r) = schema.get("$ref").and_then(|r| r.as_str()) {
        let name = r.rsplit('/').next().unwrap_or("");
        return coerce(&defs[name], v, defs);
    }
    if let Some(any) = schema.get("anyOf").and_then(|a| a.as_array()) {
        if v.is_null() && any.iter().any(|s| s["type"] == "null") {
            return Ok(Value::Null);
        }
        let mut last = None;
        for s in any.iter().filter(|s| s["type"] != "null") {
            match coerce(s, v.clone(), defs) {
                Ok(x) => return Ok(x),
                Err(e) => last = Some(e),
            }
        }
        return Err(last.unwrap_or(Problem { kind: "none_required", msg: "Input should be None".into() }));
    }
    if let Some(options) = schema.get("enum").and_then(|e| e.as_array()) {
        if options.contains(&v) {
            return Ok(v);
        }
        let shown: Vec<String> = options.iter().map(|o| o.as_str().map(|s| format!("'{s}'")).unwrap_or(o.to_string())).collect();
        let expected = match shown.len() {
            0 => String::new(),
            1 => shown[0].clone(),
            n => format!("{} or {}", shown[..n - 1].join(", "), shown[n - 1]),
        };
        return Err(Problem { kind: "literal_error", msg: format!("Input should be {expected}") });
    }
    if let Some(c) = schema.get("const") {
        return if *c == v { Ok(v) } else { Err(Problem { kind: "literal_error", msg: format!("Input should be {c}") }) };
    }
    let ty = schema.get("type").and_then(|t| t.as_str()).unwrap_or("");
    let out = match ty {
        "string" => match v {
            Value::String(_) => v,
            _ => return Err(Problem { kind: "string_type", msg: "Input should be a valid string".into() }),
        },
        "integer" => match &v {
            Value::Number(n) if n.is_i64() || n.is_u64() => v,
            Value::Number(n) if n.as_f64().is_some_and(|f| f.fract() == 0.0) => json!(n.as_f64().unwrap() as i64),
            Value::Number(_) => {
                return Err(Problem { kind: "int_from_float", msg: "Input should be a valid integer, got a number with a fractional part".into() });
            }
            Value::String(s) => match s.trim().parse::<i64>() {
                Ok(i) => json!(i),
                Err(_) => {
                    return Err(Problem { kind: "int_parsing", msg: "Input should be a valid integer, unable to parse string as an integer".into() });
                }
            },
            _ => return Err(Problem { kind: "int_type", msg: "Input should be a valid integer".into() }),
        },
        "number" => match &v {
            Value::Number(_) => v,
            Value::String(s) => match s.trim().parse::<f64>() {
                Ok(f) => json!(f),
                Err(_) => {
                    return Err(Problem { kind: "float_parsing", msg: "Input should be a valid number, unable to parse string as a number".into() });
                }
            },
            _ => return Err(Problem { kind: "float_type", msg: "Input should be a valid number".into() }),
        },
        "boolean" => match &v {
            Value::Bool(_) => v,
            Value::Number(n) if n.as_i64() == Some(0) || n.as_i64() == Some(1) => json!(n.as_i64() == Some(1)),
            Value::String(s) => match s.to_lowercase().as_str() {
                "true" | "1" | "yes" | "on" | "t" | "y" => json!(true),
                "false" | "0" | "no" | "off" | "f" | "n" => json!(false),
                _ => return Err(Problem { kind: "bool_parsing", msg: "Input should be a valid boolean, unable to interpret input".into() }),
            },
            _ => return Err(Problem { kind: "bool_type", msg: "Input should be a valid boolean".into() }),
        },
        "object" => match v {
            Value::Object(_) => v,
            _ => return Err(Problem { kind: "dict_type", msg: "Input should be a valid dictionary".into() }),
        },
        "array" => match v {
            Value::Array(items) => {
                let item_schema = schema.get("items").cloned().unwrap_or(json!({}));
                let mut out = Vec::with_capacity(items.len());
                for it in items {
                    out.push(coerce(&item_schema, it, defs)?);
                }
                Value::Array(out)
            }
            _ => return Err(Problem { kind: "list_type", msg: "Input should be a valid list".into() }),
        },
        "null" => match v {
            Value::Null => v,
            _ => return Err(Problem { kind: "none_required", msg: "Input should be None".into() }),
        },
        _ => v,
    };
    if let Some(n) = out.as_f64() {
        let fmt = |b: &Value| b.to_string();
        if let Some(m) = schema.get("maximum").filter(|m| m.as_f64().is_some_and(|m| n > m)) {
            return Err(Problem { kind: "less_than_equal", msg: format!("Input should be less than or equal to {}", fmt(m)) });
        }
        if let Some(m) = schema.get("minimum").filter(|m| m.as_f64().is_some_and(|m| n < m)) {
            return Err(Problem { kind: "greater_than_equal", msg: format!("Input should be greater than or equal to {}", fmt(m)) });
        }
        if let Some(m) = schema.get("exclusiveMinimum").filter(|m| m.as_f64().is_some_and(|m| n <= m)) {
            return Err(Problem { kind: "greater_than", msg: format!("Input should be greater than {}", fmt(m)) });
        }
        if let Some(m) = schema.get("exclusiveMaximum").filter(|m| m.as_f64().is_some_and(|m| n >= m)) {
            return Err(Problem { kind: "less_than", msg: format!("Input should be less than {}", fmt(m)) });
        }
    }
    if let Some(s) = out.as_str() {
        let len = s.chars().count() as u64;
        if let Some(m) = schema.get("minLength").and_then(|m| m.as_u64()).filter(|m| len < *m) {
            let p = if m == 1 { "" } else { "s" };
            return Err(Problem { kind: "string_too_short", msg: format!("String should have at least {m} character{p}") });
        }
        if let Some(m) = schema.get("maxLength").and_then(|m| m.as_u64()).filter(|m| len > *m) {
            let p = if m == 1 { "" } else { "s" };
            return Err(Problem { kind: "string_too_long", msg: format!("String should have at most {m} character{p}") });
        }
    }
    Ok(out)
}

/// The arguments checked against the tool's input schema, defaults filled in; Err is a
/// pydantic-style message listing every problem.
pub fn validate(tool: &str, schema: &Value, mut raw: Map<String, Value>) -> Result<Args, String> {
    let whole = py_repr(&Value::Object(raw.clone()));
    let props = schema["properties"].as_object().cloned().unwrap_or_default();
    let required: HashSet<&str> =
        schema["required"].as_array().map(|a| a.iter().filter_map(|v| v.as_str()).collect()).unwrap_or_default();
    let defs = schema.get("$defs").cloned().unwrap_or(json!({}));
    let mut out = Map::new();
    let mut problems: Vec<String> = vec![];
    for (name, s) in &props {
        match raw.remove(name) {
            Some(v) => {
                let shown = py_repr(&v);
                let input_type = type_name(&v);
                match coerce(s, v, &defs) {
                    Ok(x) => {
                        out.insert(name.clone(), x);
                    }
                    Err(p) => problems.push(format!(
                        "{name}\n  {} [type={}, input_value={shown}, input_type={input_type}]\n    For further information visit {PYDANTIC_URL}/{}",
                        p.msg, p.kind, p.kind
                    )),
                }
            }
            None if required.contains(name.as_str()) => problems.push(format!(
                "{name}\n  Field required [type=missing, input_value={whole}, input_type=dict]\n    For further information visit {PYDANTIC_URL}/missing"
            )),
            None => {
                out.insert(name.clone(), s.get("default").cloned().unwrap_or(Value::Null));
            }
        }
    }
    if problems.is_empty() {
        return Ok(Args(out));
    }
    let n = problems.len();
    let title = schema["title"].as_str().map(str::to_string).unwrap_or(format!("{tool}Arguments"));
    Err(format!("{n} validation error{} for {title}\n{}", if n == 1 { "" } else { "s" }, problems.join("\n")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn regions_from_string_or_list() {
        let a = Args(json!({"one": "col", "csv": "COL, ecu", "list": ["ECU", "col", "ECU"], "empty": [], "none": null}).as_object().unwrap().clone());
        assert_eq!(a.regions("one").as_deref(), Some("COL"));
        assert_eq!(a.regions("csv").as_deref(), Some("COL,ECU"));
        assert_eq!(a.regions("list").as_deref(), Some("ECU,COL"));
        assert_eq!(a.regions("empty"), None);
        assert_eq!(a.regions("none"), None);
        assert_eq!(a.regions("missing"), None);
    }

    #[test]
    fn validates_like_pydantic() {
        let schema = json!({
            "properties": {
                "query": {"title": "Query", "type": "string"},
                "level": {"anyOf": [{"type": "integer"}, {"type": "null"}], "default": null},
                "limit": {"default": 10, "type": "integer"}
            },
            "required": ["query"], "title": "search_geographyArguments", "type": "object"
        });
        let a = validate("search_geography", &schema, json!({"query": "x", "level": "2"}).as_object().unwrap().clone()).unwrap();
        assert_eq!(a.i64("limit"), 10);
        assert_eq!(a.opt_i64("level"), Some(2));
        let e = validate("search_geography", &schema, Map::new()).unwrap_err();
        assert!(e.starts_with("1 validation error for search_geographyArguments\nquery\n  Field required"));
        assert_eq!(template_var("geo://{geo_id}", "geo://00046").as_deref(), Some("00046"));
    }
}
