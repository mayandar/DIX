// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Built-in token auth for every dix service (REST and MCP): signed JWTs (HS256,
// shared secret) and API keys stored hashed in sys.api_keys, both carrying scopes such as
// "geo:read" or "dmg:write". AUTH_MODE=off accepts everything; on needs a token with
// <service>:read; public lets requests without credentials read (except PRIVATE_SERVICES: Reports)
// and needs a token to write.
// Tokens are issued with the `dix-token` command (Python, dix_common.auth), or by dix-dash when a
// user signs in with e-mail and password: that token names the user and session generation
// ("user:<user_id>:<gen>") and every request reads the user's role, enabled flag and generation
// from sys.users (cached a minute), so disabling a user, changing the role or the password applies
// without new tokens.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::{Request, State};
use axum::http::{HeaderMap, Method, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::db::{Db, P};
use crate::settings::AuthMode;
use crate::web::ApiError;

/// Paths that never need a token on any service.
pub const PUBLIC_PATHS: &[&str] = &["/health", "/docs", "/redoc", "/openapi.json", "/favicon.ico"];
pub const API_KEY_PREFIX: &str = "dix_";
/// Services that AUTH_MODE=public does not open to anonymous reads: reports (and the AI prompt, which
/// spends the provider's credits) are for signed-in users only.
pub const PRIVATE_SERVICES: &[&str] = &["rpt"];
const KEY_CACHE_TTL: Duration = Duration::from_secs(60);
/// Most keys held at once (valid ones only: random key strings must not grow it).
const KEY_CACHE_MAX: usize = 10_000;

#[derive(Clone, Debug)]
pub struct Principal {
    pub subject: String,
    pub scopes: HashSet<String>,
    pub kind: &'static str, // anonymous | jwt | api_key | user
}

/// The roles of sys.users (migration 023) and what each may do.
pub const ROLES: &[&str] = &["administrator", "analyst"];

/// Administrators do everything (users and API keys included: "sys:admin"; any report and the
/// functions: "rpt:admin"); analysts read every service (references, functions and hazardous events
/// included) and write only their own reports (rpt:write, the owner checked by Reports).
pub fn role_scopes(role: &str) -> HashSet<String> {
    let scopes: &[&str] = match role {
        "administrator" => &["*"],
        "analyst" => &["*:read", "rpt:write"],
        _ => &[],
    };
    scopes.iter().map(|s| s.to_string()).collect()
}

impl Principal {
    pub fn anonymous_all() -> Self {
        Principal { subject: "anonymous".into(), scopes: HashSet::from(["*".to_string()]), kind: "anonymous" }
    }
    pub fn anonymous_read() -> Self {
        Principal { subject: "anonymous".into(), scopes: HashSet::from(["*:read".to_string()]), kind: "anonymous" }
    }

    /// '*' allows everything; 'geo:*' allows any geo scope; 'geo:write' implies 'geo:read'.
    pub fn allows(&self, scope: &str) -> bool {
        if self.scopes.contains("*") || self.scopes.contains(scope) {
            return true;
        }
        let (svc, action) = scope.split_once(':').unwrap_or((scope, ""));
        if self.scopes.contains(&format!("{svc}:*")) {
            return true;
        }
        action == "read" && (self.scopes.contains(&format!("{svc}:write")) || self.scopes.contains("*:read"))
    }

    /// 403 unless the principal holds the scope (write routes call it first).
    pub fn require(&self, scope: &str) -> Result<(), ApiError> {
        if self.allows(scope) { Ok(()) } else { Err(ApiError::forbidden(format!("Token lacks scope '{scope}'"))) }
    }
}

#[derive(Deserialize)]
struct Claims {
    sub: String,
    #[serde(default)]
    scope: Option<String>,
}

pub fn verify_jwt(token: &str, secret: &str, issuer: &str) -> Option<Principal> {
    let mut v = jsonwebtoken::Validation::new(jsonwebtoken::Algorithm::HS256);
    v.set_issuer(&[issuer]);
    v.required_spec_claims = HashSet::new();
    v.leeway = 0;
    let data = jsonwebtoken::decode::<Claims>(token, &jsonwebtoken::DecodingKey::from_secret(secret.as_bytes()), &v).ok()?;
    let scopes = data.claims.scope.unwrap_or_default().split_whitespace().map(str::to_string).collect();
    Some(Principal { subject: data.claims.sub, scopes, kind: "jwt" })
}

pub fn hash_secret(secret: &str) -> String {
    hex::encode(Sha256::digest(secret.as_bytes()))
}

/// 'dix_<key_id>_<secret>' -> (key_id, secret).
pub fn split_api_key(key: &str) -> Option<(&str, &str)> {
    let rest = key.strip_prefix(API_KEY_PREFIX)?;
    let (id, secret) = rest.split_once('_')?;
    (!id.is_empty() && !secret.is_empty()).then_some((id, secret))
}

#[derive(Clone)]
pub struct Auth {
    pub service_key: String,
    pub mode: AuthMode,
    pub jwt_secret: String,
    pub jwt_issuer: String,
    pub public_prefixes: Vec<String>,
    pub db: Db,
    cache: Arc<Mutex<HashMap<String, (Instant, Principal)>>>,
}

impl Auth {
    pub fn new(service_key: &str, mode: AuthMode, secret: &str, issuer: &str, public_prefixes: Vec<String>, db: Db) -> Self {
        Auth {
            service_key: service_key.into(),
            mode,
            jwt_secret: secret.into(),
            jwt_issuer: issuer.into(),
            public_prefixes,
            db,
            cache: Default::default(),
        }
    }

    async fn verify_api_key(&self, key: &str) -> Option<Principal> {
        if let Some((at, p)) = self.cache.lock().unwrap().get(key)
            && at.elapsed() < KEY_CACHE_TTL
        {
            return Some(p.clone());
        }
        let principal = match split_api_key(key) {
            None => None,
            Some((key_id, secret)) => {
                let row = self
                    .db
                    .one(
                        "SELECT key_id, name, secret_hash, scopes FROM sys.api_keys
                         WHERE key_id = %s AND revoked_at IS NULL
                           AND (expires_at IS NULL OR expires_at > now())",
                        &[P::from(key_id)],
                    )
                    .await
                    .ok()
                    .flatten();
                match row {
                    Some(r) => {
                        let stored = r.get("secret_hash").and_then(|v| v.as_str()).unwrap_or("");
                        if stored.as_bytes().ct_eq(hash_secret(secret).as_bytes()).into() {
                            let _ = self
                                .db
                                .execute("UPDATE sys.api_keys SET last_used_at = now() WHERE key_id = %s", &[P::from(key_id)])
                                .await;
                            let scopes = r
                                .get("scopes")
                                .and_then(|v| v.as_array())
                                .map(|a| a.iter().filter_map(|s| s.as_str().map(str::to_string)).collect())
                                .unwrap_or_default();
                            let name = r.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
                            Some(Principal { subject: name, scopes, kind: "api_key" })
                        } else {
                            None
                        }
                    }
                    None => None,
                }
            }
        };
        // only valid keys are cached; a full cache starts again empty
        if let Some(p) = &principal {
            let mut cache = self.cache.lock().unwrap();
            if cache.len() >= KEY_CACHE_MAX {
                cache.clear();
            }
            cache.insert(key.to_string(), (Instant::now(), p.clone()));
        }
        principal
    }

    pub async fn authenticate(&self, headers: &HeaderMap) -> Option<Principal> {
        let mut token = headers.get("x-api-key").and_then(|v| v.to_str().ok()).map(str::to_string);
        if token.is_none() {
            let auth = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).unwrap_or("");
            if auth.len() > 7 && auth[..7].eq_ignore_ascii_case("bearer ") {
                token = Some(auth[7..].trim().to_string());
            }
        }
        let token = token.filter(|t| !t.is_empty())?;
        if token.starts_with(API_KEY_PREFIX) {
            return self.verify_api_key(&token).await;
        }
        let p = verify_jwt(&token, &self.jwt_secret, &self.jwt_issuer)?;
        match p.subject.strip_prefix("user:") {
            Some(id) => self.verify_user(id).await,
            None => Some(p),
        }
    }

    /// A signed-in user ("<id>:<gen>"), while enabled and the session generation still current (a
    /// password change raises it): the role's scopes, the e-mail (or name) as subject.
    pub async fn verify_user(&self, user: &str) -> Option<Principal> {
        let (id, gen_) = user.split_once(':')?;
        let (id, gen_): (i64, i32) = (id.parse().ok()?, gen_.parse().ok()?);
        let key = format!("user:{id}:{gen_}");
        if let Some((at, p)) = self.cache.lock().unwrap().get(&key)
            && at.elapsed() < KEY_CACHE_TTL
        {
            return Some(p.clone());
        }
        let row = self
            .db
            .one(
                "SELECT coalesce(email, name, 'user ' || user_id) AS who, role FROM sys.users WHERE user_id = %s AND enabled AND session_gen = %s",
                &[P::from(id), P::from(gen_)],
            )
            .await
            .ok()
            .flatten()?;
        let who = row.get("who").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let role = row.get("role").and_then(|v| v.as_str()).unwrap_or("");
        let p = Principal { subject: who, scopes: role_scopes(role), kind: "user" };
        let mut cache = self.cache.lock().unwrap();
        if cache.len() >= KEY_CACHE_MAX {
            cache.clear();
        }
        cache.insert(key, (Instant::now(), p.clone()));
        Some(p)
    }
}

fn deny(status: StatusCode, detail: &str) -> Response {
    (status, [(header::WWW_AUTHENTICATE, "Bearer")], axum::Json(json!({ "detail": detail }))).into_response()
}

/// Middleware: puts the request's Principal in its extensions, or answers 401 / 403.
pub async fn middleware(State(auth): State<Arc<Auth>>, mut req: Request, next: Next) -> Response {
    let path = req.uri().path().to_string();
    let public = auth.public_prefixes.iter().any(|p| path == *p || path.starts_with(&format!("{p}/")));
    if auth.mode == AuthMode::Off || PUBLIC_PATHS.contains(&path.as_str()) || req.method() == Method::OPTIONS || public {
        req.extensions_mut().insert(Principal::anonymous_all());
        return next.run(req).await;
    }
    let has_credentials = req.headers().contains_key(header::AUTHORIZATION) || req.headers().contains_key("x-api-key");
    if auth.mode == AuthMode::Public && !has_credentials && !PRIVATE_SERVICES.contains(&auth.service_key.as_str()) {
        req.extensions_mut().insert(Principal::anonymous_read());
        return next.run(req).await;
    }
    let Some(principal) = auth.authenticate(req.headers()).await else {
        return deny(StatusCode::UNAUTHORIZED, "Missing or invalid token");
    };
    let scope = format!("{}:read", auth.service_key);
    if !principal.allows(&scope) {
        return deny(StatusCode::FORBIDDEN, &format!("Token lacks scope '{scope}'"));
    }
    req.extensions_mut().insert(principal);
    next.run(req).await
}

/// The request's principal (handlers: `Extension(p): Extension<Principal>`).
pub type Caller = axum::Extension<Principal>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scopes() {
        let p = Principal { subject: "t".into(), scopes: HashSet::from(["geo:write".into()]), kind: "jwt" };
        assert!(p.allows("geo:read") && p.allows("geo:write") && !p.allows("dmg:read"));
        assert!(Principal::anonymous_read().allows("dmg:read") && !Principal::anonymous_read().allows("dmg:write"));
        assert_eq!(split_api_key("dix_ab12_s3cr3t"), Some(("ab12", "s3cr3t")));
        assert_eq!(split_api_key("dix_ab12"), None);
        let user = |role| Principal { subject: "u".into(), scopes: role_scopes(role), kind: "user" };
        assert!(user("administrator").allows("sys:admin") && user("administrator").allows("dmg:write"));
        let analyst = user("analyst");
        assert!(analyst.allows("rpt:write") && analyst.allows("ref:read") && analyst.allows("haz:read") && analyst.allows("dmg:read"));
        assert!(!analyst.allows("dmg:write") && !analyst.allows("sys:admin") && !analyst.allows("rpt:admin"));
        assert!(!analyst.allows("ref:write") && !analyst.allows("haz:write"));
        assert!(user("administrator").allows("rpt:admin"));
        assert!(user("nobody").scopes.is_empty());
    }
}
