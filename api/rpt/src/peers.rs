// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Calls from Reports to its peer services over REST (no shared code with them). Damages
// analysis is how a report query is replayed. The caller's token is forwarded, else RPT_PEER_TOKEN is
// used (MCP and background calls), so a peer still enforces its own read scope.

use std::time::Duration;

use axum::http::HeaderMap;
use dix_common::app::Core;
use serde_json::Value;

#[derive(Debug)]
pub struct PeerError(pub String);

impl std::fmt::Display for PeerError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

#[derive(Clone)]
pub struct Peers {
    http: reqwest::Client,
    geo: Option<String>,
    refs: Option<String>,
    dmg: Option<String>,
    auth: Option<String>,
}

fn url(c: &Core, key: &str, default: &str) -> Option<String> {
    // RPT_*_URL set to an empty value disables the peer
    match c.settings.raw(key) {
        Some(v) if v.trim().is_empty() => None,
        Some(v) => Some(v),
        None => Some(default.into()),
    }
}

impl Peers {
    /// Peers for a request: its Authorization header is forwarded.
    pub fn new(c: &Core, headers: Option<&HeaderMap>) -> Peers {
        let forwarded = headers.and_then(|h| h.get("authorization")).and_then(|v| v.to_str().ok()).map(str::to_string);
        let token = c.settings.get("RPT_PEER_TOKEN").map(|t| format!("Bearer {t}"));
        Peers {
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(60))
                .connect_timeout(Duration::from_secs(5))
                .redirect(reqwest::redirect::Policy::none()) // as httpx
                .build()
                .unwrap_or_default(),
            geo: url(c, "RPT_GEO_URL", "http://127.0.0.1:9004"),
            refs: url(c, "RPT_REF_URL", "http://127.0.0.1:9001"),
            dmg: url(c, "RPT_DMG_URL", "http://127.0.0.1:9002"),
            auth: forwarded.or(token),
        }
    }

    pub fn urls(c: &Core) -> Vec<(&'static str, Option<String>)> {
        vec![
            ("geography", url(c, "RPT_GEO_URL", "http://127.0.0.1:9004")),
            ("reference", url(c, "RPT_REF_URL", "http://127.0.0.1:9001")),
            ("damages", url(c, "RPT_DMG_URL", "http://127.0.0.1:9002")),
        ]
    }

    pub async fn get(&self, name: &str, path: &str, params: &[(String, Value)]) -> Result<Value, PeerError> {
        let base = match name {
            "damages" => &self.dmg,
            "geography" => &self.geo,
            _ => &self.refs,
        };
        let Some(base) = base else {
            let short: String = name.chars().take(3).collect::<String>().to_uppercase();
            return Err(PeerError(format!("{name} service is not configured (RPT_{short}_URL)")));
        };
        let query: Vec<(String, String)> = params
            .iter()
            .filter(|(_, v)| !(v.is_null() || v.as_str() == Some("") || v.as_array().is_some_and(|a| a.is_empty())))
            .map(|(k, v)| (k.clone(), query_str(v)))
            .collect();
        let mut req = self.http.get(format!("{}{path}", base.trim_end_matches('/'))).query(&query);
        if let Some(a) = &self.auth {
            req = req.header("Authorization", a);
        }
        let r = req.send().await.map_err(|e| {
            let kind = if e.is_timeout() { "ReadTimeout" } else if e.is_connect() { "ConnectError" } else { "HTTPError" };
            PeerError(format!("{name} service unreachable: {kind}"))
        })?;
        let status = r.status().as_u16();
        let text = r.text().await.unwrap_or_default();
        if status >= 400 {
            let detail = match serde_json::from_str::<Value>(&text) {
                Ok(v) => python_str(&v.get("detail").cloned().unwrap_or(Value::Null)),
                Err(_) => text.chars().take(200).collect(),
            };
            return Err(PeerError(format!("{name} {path}: HTTP {status} {detail}")));
        }
        serde_json::from_str(&text).map_err(|_| PeerError(format!("{name} {path}: not JSON")))
    }

    /// GET /dmg/v1/<path> on the Damages service.
    pub async fn damages(&self, path: &str, params: &[(String, Value)]) -> Result<Value, PeerError> {
        self.get("damages", &format!("/dmg/v1/{}", path.trim_start_matches('/')), params).await
    }
}

/// A value as httpx writes it into a query string (booleans in lower case).
pub fn query_str(v: &Value) -> String {
    match v {
        Value::Bool(b) => (if *b { "true" } else { "false" }).into(),
        other => python_str(other),
    }
}

/// A value as Python's str() writes it into a message.
pub fn python_str(v: &Value) -> String {
    match v {
        Value::Null => "None".into(),
        Value::Bool(b) => (if *b { "True" } else { "False" }).into(),
        Value::String(s) => s.clone(),
        Value::Number(n) if n.is_f64() => dix_common::jsonx::py_float_repr(n.as_f64().unwrap_or(0.0)),
        Value::Number(n) => n.to_string(),
        other => dix_common::jsonx::py_dumps(other).replace('"', "'"),
    }
}
