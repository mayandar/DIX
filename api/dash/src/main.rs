// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Dashboard host (dix-dash, port 9000). Serves the browser app and forwards /geo, /ref,
// /dmg, /rpt, /dsm and /haz requests to the services (Dasymetric and Hazards optional: its hexagon layers in the
// thematic map), so the page, its API calls and the embedded Reference module (/ref/ui) share one
// origin: no CORS, one token in the browser. The proxied requests are not checked here; each service
// enforces its own scopes. Big JSON answers travel gzip-compressed to the browser. Also the Users
// module (/auth, users.rs): register and sign in with e-mail and password, reset links made by an
// administrator (or `dix-dash reset-link <e-mail>`), users and roles, API keys.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use dix_common::settings::Settings;
use serde_json::{Map, Value, json};
use tower_http::compression::CompressionLayer;
use tower_http::compression::predicate::{NotForContentType, Predicate, SizeAbove};
use tower_http::services::ServeDir;

mod users;

/// request headers passed on to a service, and response headers passed back
const FORWARD_REQUEST: &[&str] = &["authorization", "x-api-key", "content-type", "accept", "accept-language"];
const FORWARD_RESPONSE: &[&str] =
    &["content-type", "content-disposition", "cache-control", "location", "www-authenticate", "content-security-policy", "x-content-type-options"];
const SERVICES: &[(&str, &str, &str)] = &[
    ("geo", "DASH_GEO_URL", "http://127.0.0.1:9004"),
    ("ref", "DASH_REF_URL", "http://127.0.0.1:9001"),
    ("dmg", "DASH_DMG_URL", "http://127.0.0.1:9002"),
    ("rpt", "DASH_RPT_URL", "http://127.0.0.1:9003"),
    ("dsm", "DASH_DSM_URL", "http://127.0.0.1:9005"),
    ("haz", "DASH_HAZ_URL", "http://127.0.0.1:9006"),
];

struct Dash {
    peers: Vec<(&'static str, Option<String>)>,
    http: reqwest::Client,
    /// the installation's name, "<DIX_INSTANCE>-dix" (e.g. my-dix)
    instance: String,
    /// the project title shown next to the logo (DIX_TITLE, default DIX)
    title: String,
}

impl Dash {
    fn url(&self, key: &str) -> Option<&str> {
        self.peers.iter().find(|(k, _)| *k == key).and_then(|(_, u)| u.as_deref())
    }
}

type S = State<Arc<Dash>>;

fn detail(status: StatusCode, text: String) -> Response {
    (status, axum::Json(json!({"detail": text}))).into_response()
}

async fn health(State(d): S) -> Response {
    let mut out = Map::new();
    for (key, url) in &d.peers {
        let Some(url) = url else { continue };
        let status = match d.http.get(format!("{}/health", url.trim_end_matches('/'))).timeout(Duration::from_secs(3)).send().await {
            Ok(r) if r.status().as_u16() == 200 => match r.json::<Value>().await {
                Ok(v) => v.get("status").and_then(Value::as_str).map(str::to_string).unwrap_or("http 200".into()),
                Err(_) => "http 200".into(),
            },
            Ok(r) => format!("http {}", r.status().as_u16()),
            Err(e) => format!("unreachable ({})", if e.is_timeout() { "ReadTimeout" } else { "ConnectError" }),
        };
        out.insert(key.to_string(), json!(status));
    }
    let ok = out.values().all(|v| v == "ok");
    axum::Json(json!({"service": "dash", "status": if ok { "ok" } else { "degraded" }, "peers": out})).into_response()
}

/// The project title (next to the logo of the page) and the installation's name (in its settings menu).
async fn instance(State(d): S) -> Response {
    axum::Json(json!({"name": d.instance, "title": d.title})).into_response()
}

async fn forward(d: &Dash, key: &str, path: &str, method: Method, uri: &Uri, headers: &HeaderMap, body: Bytes) -> Response {
    let Some(base) = d.url(key) else {
        return detail(StatusCode::SERVICE_UNAVAILABLE, format!("{key} service is not configured (DASH_{}_URL)", key.to_uppercase()));
    };
    let mut url = format!("{}/{key}/{path}", base.trim_end_matches('/'));
    if let Some(q) = uri.query().filter(|q| !q.is_empty()) {
        url = format!("{url}?{q}");
    }
    let mut req = d.http.request(method, &url).body(body);
    for (k, v) in headers {
        if FORWARD_REQUEST.contains(&k.as_str()) {
            req = req.header(k, v);
        }
    }
    // the address the browser used: links the services write (OGC paging) point back here
    let host = headers.get("x-forwarded-host").or(headers.get(header::HOST)).and_then(|v| v.to_str().ok()).unwrap_or("localhost");
    let proto = headers.get("x-forwarded-proto").and_then(|v| v.to_str().ok()).unwrap_or("http");
    req = req.header("x-forwarded-host", host).header("x-forwarded-proto", proto);
    let r = match req.send().await {
        Ok(r) => r,
        Err(e) => return detail(StatusCode::BAD_GATEWAY, format!("{key} service unreachable: {}", if e.is_timeout() { "ReadTimeout" } else { "ConnectError" })),
    };
    let status = StatusCode::from_u16(r.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let mut out_headers = HeaderMap::new();
    for (k, v) in r.headers() {
        if FORWARD_RESPONSE.contains(&k.as_str())
            && let (Ok(name), Ok(value)) = (HeaderName::from_bytes(k.as_str().as_bytes()), HeaderValue::from_bytes(v.as_bytes()))
        {
            out_headers.insert(name, value);
        }
    }
    // streamed as it arrives: a big answer is not held in memory, and a broken one ends as an
    // aborted response the browser sees as an error (not an empty 200)
    let mut resp = Response::new(Body::from_stream(r.bytes_stream()));
    *resp.status_mut() = status;
    *resp.headers_mut() = out_headers;
    resp
}

fn proxy(key: &'static str) -> axum::routing::MethodRouter<Arc<Dash>> {
    any(move |State(d): S, Path(path): Path<String>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes| async move {
        if !matches!(method, Method::GET | Method::POST | Method::PUT | Method::PATCH | Method::DELETE) {
            return detail(StatusCode::METHOD_NOT_ALLOWED, "Method Not Allowed".into());
        }
        forward(&d, key, &path, method, &uri, &headers, body).await
    })
}

async fn static_headers(mut r: Response) -> Response {
    if r.status() == StatusCode::NOT_FOUND {
        return detail(StatusCode::NOT_FOUND, "Not Found".into());
    }
    let h = r.headers_mut();
    if let Some(ct) = h.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).map(str::to_string)
        && (ct.starts_with("text/") || ct == "application/javascript")
        && !ct.contains("charset")
    {
        h.insert(header::CONTENT_TYPE, HeaderValue::from_str(&format!("{ct}; charset=utf-8")).unwrap());
    }
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    r
}

fn ui_dir(s: &Settings) -> PathBuf {
    PathBuf::from(s.get("DASH_UI_DIR").unwrap_or_else(|| "api/dash/ui".into()))
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let settings = Settings::load();
    dix_common::app::init_logging(&settings, false);
    // it signs users' tokens: same rule as the services
    dix_common::app::check_auth(&settings)?;
    let peers: Vec<(&'static str, Option<String>)> = SERVICES
        .iter()
        .map(|(key, var, default)| {
            let url = match settings.raw(var) {
                Some(v) if v.trim().is_empty() => None,
                Some(v) => Some(v),
                None => Some(default.to_string()),
            };
            (*key, url)
        })
        .collect();
    // redirects go back to the browser, as httpx does not follow them
    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(180))
        .connect_timeout(Duration::from_secs(5))
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let title = settings.get("DIX_TITLE").unwrap_or_else(|| "DIX".into());
    let db = dix_common::db::Db::connect(&settings, "dix-dash", settings.db_pool_max)?;
    let users = Arc::new(users::Users::new(&settings, db)?);
    // `dix-dash reset-link <e-mail>`: prints a password-reset link (no e-mail is sent) and exits
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        [] => {}
        ["reset-link", email] => {
            match users.reset_link_for_email(email).await? {
                Some(link) => println!("{link}\n(one use, valid {} minutes)", users::LINK_MINUTES),
                None => anyhow::bail!("no account with e-mail {email}"),
            }
            return Ok(());
        }
        _ => anyhow::bail!("usage: dix-dash                       (serve the dashboard)\n       dix-dash reset-link <e-mail>  (print a password-reset link)"),
    }
    let dash = Arc::new(Dash { peers, http, instance: settings.install_name(), title });
    let dir = ui_dir(&settings);
    if !dir.join("index.html").exists() {
        tracing::warn!("dashboard files not found in {} (DASH_UI_DIR)", dir.display());
    }
    // the browser app, revalidated on every load (ETag / Last-Modified: 304 when unchanged); text
    // types carry their charset, a missing file is a JSON 404 (as Starlette's StaticFiles)
    let ui = Router::new()
        .fallback_service(ServeDir::new(&dir).append_index_html_on_directories(true))
        .layer(axum::middleware::map_response(static_headers));
    let mut app = Router::new().route("/health", get(health)).route("/instance", get(instance));
    for (key, _, _) in SERVICES {
        app = app.route(&format!("/{key}/{{*path}}"), proxy(key));
    }
    // big JSON answers (dasymetric hexagons: ~10 MB at H3 6 over Colombia) travel compressed
    let gzip = CompressionLayer::new().gzip(true).quality(tower_http::CompressionLevel::Precise(5)).compress_when(SizeAbove::new(2048).and(NotForContentType::const_new("text/event-stream")));
    let app = app
        .with_state(dash)
        .merge(users::routes(users))
        .fallback_service(ui)
        .layer(gzip)
        .layer(axum::extract::DefaultBodyLimit::max(dix_common::app::MAX_BODY_BYTES));
    let port = settings.get_or("DASH_PORT", 9000u16);
    dix_common::app::serve(app, &settings.host, port, "Dashboard", "/").await
}
