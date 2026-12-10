// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Service app factory. Every dix service is one process that serves its REST API
// under its prefix (/geo/v1, /ref/v1, /dmg/v1, /rpt/v1, /dsm/v1), its MCP server at /mcp
// (Streamable HTTP, same port), /health, OpenAPI docs and, optionally, a static browser UI at
// /<key>/ui - all behind the built-in token middleware (the UI files themselves are public).
// `run` is the binary's main: `dix-geo` serves HTTP, `dix-geo --stdio` serves MCP over stdio.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::extract::DefaultBodyLimit;
use axum::http::{HeaderName, HeaderValue, header};
use axum::response::{Html, IntoResponse, Redirect, Response};
use axum::routing::get;
use serde_json::{Value, json};
use tower_http::cors::{AllowOrigin, Any, CorsLayer};
use tower_http::services::ServeDir;

use crate::auth::{self, Auth};
use crate::db::Db;
use crate::mcp::{self, McpServer, ServerInfo, Tools};
use crate::settings::{AuthMode, Settings};

#[derive(Clone)]
pub struct ServiceInfo {
    pub key: &'static str,         // scope prefix and schema: geo | ref | dmg | rpt | dsm
    pub title: &'static str,       // Geography | Reference | Damages | Reports | Dasymetric
    pub prefix: &'static str,      // /geo/v1 ...
    pub version: &'static str,
    pub description: &'static str,
    pub mcp_service: &'static str, // MCP server name = "<instance>-dix-<mcp_service>"
    pub instructions: &'static str,
    pub port_key: &'static str,    // setting that holds the port, e.g. GEO_PORT
    pub default_port: u16,
}

/// What every handler needs: settings, database and identity.
pub struct Core {
    pub settings: Settings,
    pub db: Db,
    pub info: ServiceInfo,
    pub http: reqwest::Client,
}

impl Core {
    pub fn new(info: ServiceInfo, settings: Settings, app_suffix: &str) -> anyhow::Result<Core> {
        let db = Db::connect(&settings, &format!("dix-{}{app_suffix}", info.key), settings.db_pool_max)?;
        let http = reqwest::Client::builder().timeout(Duration::from_secs(120)).build()?;
        Ok(Core { settings, db, info, http })
    }

    pub fn mcp_name(&self) -> String {
        format!("{}-{}", self.settings.install_name(), self.info.mcp_service)
    }
}

pub struct Peers {
    pub required: Vec<(&'static str, Option<String>)>,
    pub optional: Vec<(&'static str, Option<String>)>,
}

async fn peer_status(http: &reqwest::Client, url: &Option<String>) -> String {
    let Some(url) = url else { return "not configured".into() };
    match http.get(format!("{}/health", url.trim_end_matches('/'))).timeout(Duration::from_secs(2)).send().await {
        Ok(r) if r.status().as_u16() == 200 => "ok".into(),
        Ok(r) => format!("http {}", r.status().as_u16()),
        Err(e) => format!("unreachable ({})", if e.is_timeout() { "ReadTimeout" } else if e.is_connect() { "ConnectError" } else { "HTTPError" }),
    }
}

async fn health(core: Arc<Core>, peers: Arc<Peers>) -> Response {
    let db_ok = core.db.ping().await;
    let mut required = serde_json::Map::new();
    for (name, url) in &peers.required {
        required.insert((*name).into(), Value::String(peer_status(&core.http, url).await));
    }
    let mut optional = serde_json::Map::new();
    for (name, url) in &peers.optional {
        optional.insert((*name).into(), Value::String(peer_status(&core.http, url).await));
    }
    let ok = db_ok && required.values().all(|v| v == "ok");
    axum::Json(json!({
        "service": core.info.key,
        "title": core.info.title,
        "version": core.info.version,
        "status": if ok { "ok" } else { "degraded" },
        "database": if db_ok { "ok" } else { "unreachable" },
        "required_peers": required,
        "optional_peers": optional,
        "auth_mode": core.settings.auth_mode.as_str(),
        "rest": core.info.prefix,
        "mcp": "/mcp",
    }))
    .into_response()
}

fn docs_page(title: &str) -> Html<String> {
    Html(format!(
        r##"<!DOCTYPE html>
<html>
<head>
<link type="text/css" rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui.css">
<link rel="shortcut icon" href="https://fastapi.tiangolo.com/img/favicon.png">
<title>{title} - Swagger UI</title>
</head>
<body>
<div id="swagger-ui"></div>
<script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
<script>
const ui = SwaggerUIBundle({{
    url: '/openapi.json',
    "dom_id": "#swagger-ui",
    "layout": "BaseLayout",
    "deepLinking": true,
    "showExtensions": true,
    "showCommonExtensions": true,
    presets: [SwaggerUIBundle.presets.apis, SwaggerUIBundle.SwaggerUIStandalonePreset],
}})
</script>
</body>
</html>"##
    ))
}

pub struct AppParts {
    pub core: Arc<Core>,
    pub api: Router,                 // the service's routes, full paths, state applied
    pub openapi: &'static str,       // the service's OpenAPI document
    pub mcp: Arc<McpServer>,
    pub peers: Peers,
    pub ui_dir: Option<PathBuf>,
}

pub fn mcp_server(core: &Core, catalogue: &str, tools: Arc<dyn Tools>) -> Arc<McpServer> {
    Arc::new(McpServer::new(
        ServerInfo {
            name: core.mcp_name(),
            title: format!("dix {}", core.info.title),
            description: core.info.description.into(),
            version: core.info.version.into(),
            instructions: core.info.instructions.into(),
        },
        catalogue,
        tools,
        core.settings.mcp_max_chars,
        core.settings.mcp_cache_seconds,
    ))
}

pub fn build(parts: AppParts) -> Router {
    let AppParts { core, api, openapi, mcp, peers, ui_dir } = parts;
    let peers = Arc::new(peers);
    let title = format!("dix {}", core.info.title);
    let ui_path = format!("/{}/ui", core.info.key);

    let mut app = Router::new()
        .route("/health", get({
            let (c, p) = (core.clone(), peers.clone());
            move || health(c.clone(), p.clone())
        }))
        .route("/docs", get(move || async move { docs_page(&title) }))
        .route("/openapi.json", get(move || async move { ([(header::CONTENT_TYPE, "application/json")], openapi) }))
        .route("/mcp", axum::routing::post(mcp::http_post).get(mcp::http_other).delete(mcp::http_other).with_state(mcp))
        .merge(api);

    // "<prefix>/public/..." answers without a token in every AUTH_MODE: what a service chooses to show
    // anyone (Reports: its published reports)
    let mut public_prefixes = vec![format!("{}/public", core.info.prefix)];
    if let Some(dir) = ui_dir {
        let p = ui_path.clone();
        app = app
            .route(&ui_path, get(move || async move { Redirect::temporary(&format!("{p}/")) }))
            .nest_service(
                &format!("{ui_path}/"),
                Router::new()
                    .fallback_service(ServeDir::new(dir).append_index_html_on_directories(true))
                    .layer(axum::middleware::map_response(static_file)),
            );
        public_prefixes.push(ui_path);
    }

    let s = &core.settings;
    let auth = Arc::new(Auth::new(core.info.key, s.auth_mode, &s.jwt_secret, &s.jwt_issuer, public_prefixes, core.db.clone()));
    let origins = s.cors_list();
    let allow_origin = if origins.iter().any(|o| o == "*") {
        AllowOrigin::any()
    } else {
        AllowOrigin::list(origins.iter().filter_map(|o| HeaderValue::from_str(o).ok()))
    };
    let cors = CorsLayer::new()
        .allow_origin(allow_origin)
        .allow_methods(Any)
        .allow_headers(Any)
        .expose_headers([HeaderName::from_static("mcp-session-id")]);
    // fallbacks first, so 404 / 405 answers pass through auth and CORS too (a preflight is answered by CORS)
    app.fallback(|| async { (axum::http::StatusCode::NOT_FOUND, axum::Json(json!({"detail": "Not Found"}))) })
        .method_not_allowed_fallback(|| async {
            (axum::http::StatusCode::METHOD_NOT_ALLOWED, axum::Json(json!({"detail": "Method Not Allowed"})))
        })
        .layer(axum::middleware::from_fn_with_state(auth, auth::middleware))
        .layer(cors)
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
}

/// Largest request body (record and reference imports: xlsx, csv); nginx allows the same.
pub const MAX_BODY_BYTES: usize = 50 * 1024 * 1024;

/// Static files as Starlette's StaticFiles serves them: text types with their charset, a missing
/// file as a JSON 404.
pub async fn static_file(mut r: Response) -> Response {
    if r.status() == axum::http::StatusCode::NOT_FOUND {
        return (axum::http::StatusCode::NOT_FOUND, axum::Json(json!({"detail": "Not Found"}))).into_response();
    }
    let h = r.headers_mut();
    if let Some(ct) = h.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).map(str::to_string)
        && (ct.starts_with("text/") || ct == "application/javascript")
        && !ct.contains("charset")
        && let Ok(v) = HeaderValue::from_str(&format!("{ct}; charset=utf-8"))
    {
        h.insert(header::CONTENT_TYPE, v);
    }
    r
}

pub fn init_logging(settings: &Settings, stdio: bool) {
    let filter = tracing_subscriber::EnvFilter::try_new(format!("{},tower_http=warn", settings.log_level.to_lowercase()))
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
    // over stdio, stdout carries the protocol: logs go to stderr
    let _ = tracing_subscriber::fmt().with_env_filter(filter).with_writer(std::io::stderr).with_target(false).try_init();
    let _ = stdio;
}

/// With tokens checked (AUTH_MODE on or public) a weak JWT_SECRET would let anyone sign a write
/// token, so the service does not start; AUTH_MODE=off (development) only warns.
pub fn check_auth(s: &Settings) -> anyhow::Result<()> {
    if matches!(s.auth_mode, AuthMode::On | AuthMode::Public) && weak_secret(&s.jwt_secret) {
        anyhow::bail!("AUTH_MODE={} needs a random JWT_SECRET of 32+ characters in .env (not the example value)", s.auth_mode.as_str());
    }
    if s.auth_mode == AuthMode::Off {
        tracing::warn!("AUTH_MODE=off - every request is accepted (development only)");
    }
    Ok(())
}

fn weak_secret(secret: &str) -> bool {
    secret.len() < 32 || secret.starts_with("change-me") || secret.starts_with('<')
}

/// Ctrl-C, or SIGTERM (systemd, docker stop): the server stops taking requests and finishes the running ones.
async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let term = async {
        if let Ok(mut s) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            s.recv().await;
        }
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    tokio::select! { _ = ctrl_c => {}, _ = term => {} }
}

pub async fn serve(router: Router, host: &str, port: u16, title: &str, prefix: &str) -> anyhow::Result<()> {
    let listener = tokio::net::TcpListener::bind((host, port)).await?;
    tracing::info!("{title} service ready on {host}:{port}: REST {prefix}, MCP /mcp");
    axum::serve(listener, router).with_graceful_shutdown(shutdown_signal()).await?;
    Ok(())
}

/// The binary's main: HTTP (REST + MCP), or MCP over stdio with `--stdio`.
pub async fn run<F>(info: ServiceInfo, make: F) -> anyhow::Result<()>
where
    F: FnOnce(Arc<Core>) -> anyhow::Result<AppParts>,
{
    let stdio = std::env::args().any(|a| a == "--stdio");
    let settings = Settings::load();
    init_logging(&settings, stdio);
    let core = Arc::new(Core::new(info.clone(), settings, if stdio { "-stdio" } else { "" })?);
    let parts = make(core.clone())?;
    if stdio {
        return parts.mcp.run_stdio().await;
    }
    check_auth(&core.settings)?;
    let port = core.settings.get_or(info.port_key, info.default_port);
    let host = core.settings.host.clone();
    serve(build(parts), &host, port, info.title, info.prefix).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn settings(mode: &str, secret: &str) -> Settings {
        Settings::from_vars(HashMap::from([("AUTH_MODE".into(), mode.into()), ("JWT_SECRET".into(), secret.into())]))
    }

    #[test]
    fn weak_secret_stops_the_service() {
        assert!(check_auth(&settings("public", "change-me-in-.env")).is_err());
        assert!(check_auth(&settings("on", "short")).is_err());
        assert!(check_auth(&settings("public", "<random 48+ characters>")).is_err());
        assert!(check_auth(&settings("public", &"x".repeat(48))).is_ok());
        assert!(check_auth(&settings("off", "change-me-in-.env")).is_ok());
    }
}
