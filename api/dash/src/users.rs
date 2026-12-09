// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Users module of the dashboard (dix-dash /auth). A user signs in with a Google or
// Microsoft account (OAuth 2.0 authorization code flow; the account is read from the provider's
// userinfo endpoint) and is stored in sys.users (migration 023), disabled until an administrator
// enables it; DIX_ADMIN_EMAILS (verified Google e-mails) start enabled as administrators. An enabled
// user gets a token naming them ("user:<id>"): the services read the role and enabled flag on each
// request (dix-common auth). Administrators enable / disable users, set their role (administrator,
// analyst) and create / revoke the API keys of MCP clients (sys.api_keys).

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::Context;
use axum::Router;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch};
use dix_common::auth::{API_KEY_PREFIX, Auth, Principal, ROLES, hash_secret, role_scopes};
use dix_common::db::{Db, P};
use dix_common::settings::{AuthMode, Settings};
use serde_json::{Value, json};

const STATE_COOKIE: &str = "dix_oauth";

struct Provider {
    key: &'static str,
    authorize: String,
    token: String,
    userinfo: &'static str,
    client_id: String,
    client_secret: String,
}

pub struct Users {
    auth: Auth,
    db: Db,
    http: reqwest::Client,
    providers: Vec<Provider>,
    /// the address users reach the dashboard at (DIX_PUBLIC_URL): the providers send them back to
    /// <it>/auth/callback/<provider>, which must be registered with the provider as it is
    public_url: Option<String>,
    admin_emails: Vec<String>,
    jwt_secret: String,
    issuer: String,
    token_hours: u64,
}

type U = State<Arc<Users>>;

fn detail(status: StatusCode, text: &str) -> Response {
    (status, axum::Json(json!({"detail": text}))).into_response()
}

fn db_error(e: impl std::fmt::Display) -> Response {
    tracing::error!("users: {e}");
    detail(StatusCode::INTERNAL_SERVER_ERROR, "Database error")
}

/// A random hex string (two v4 UUIDs: 244 random bits), for OAuth states and key secrets.
fn random_hex() -> String {
    format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple())
}

/// "geo:read", "rpt:write", "dmg:*", "*:read" or "*".
fn valid_scope(s: &str) -> bool {
    s == "*"
        || s.split_once(':').is_some_and(|(svc, action)| {
            (svc == "*" || (!svc.is_empty() && svc.chars().all(|c| c.is_ascii_lowercase()))) && matches!(action, "read" | "write" | "*")
        })
}

impl Users {
    pub fn new(s: &Settings, db: Db, http: reqwest::Client) -> Users {
        let mut providers = vec![];
        if let (Some(id), Some(secret)) = (s.get("GOOGLE_CLIENT_ID"), s.get("GOOGLE_CLIENT_SECRET")) {
            providers.push(Provider {
                key: "google",
                authorize: "https://accounts.google.com/o/oauth2/v2/auth".into(),
                token: "https://oauth2.googleapis.com/token".into(),
                userinfo: "https://openidconnect.googleapis.com/v1/userinfo",
                client_id: id,
                client_secret: secret,
            });
        }
        if let (Some(id), Some(secret)) = (s.get("MICROSOFT_CLIENT_ID"), s.get("MICROSOFT_CLIENT_SECRET")) {
            let base = format!("https://login.microsoftonline.com/{}/oauth2/v2.0", s.get("MICROSOFT_TENANT").unwrap_or_else(|| "common".into()));
            providers.push(Provider {
                key: "microsoft",
                authorize: format!("{base}/authorize"),
                token: format!("{base}/token"),
                userinfo: "https://graph.microsoft.com/oidc/userinfo",
                client_id: id,
                client_secret: secret,
            });
        }
        let admin_emails = s.get("DIX_ADMIN_EMAILS").unwrap_or_default().split(',').map(|e| e.trim().to_lowercase()).filter(|e| !e.is_empty()).collect();
        Users {
            auth: Auth::new("sys", s.auth_mode, &s.jwt_secret, &s.jwt_issuer, vec![], db.clone()),
            db,
            http,
            providers,
            public_url: s.get("DIX_PUBLIC_URL").map(|u| u.trim_end_matches('/').to_string()),
            admin_emails,
            jwt_secret: s.jwt_secret.clone(),
            issuer: s.jwt_issuer.clone(),
            token_hours: s.get_or("USER_TOKEN_HOURS", 12u64),
        }
    }

    fn provider(&self, key: &str) -> Option<&Provider> {
        self.providers.iter().find(|p| p.key == key)
    }

    fn base_url(&self, headers: &HeaderMap) -> String {
        if let Some(u) = &self.public_url {
            return u.clone();
        }
        let h = |k: &str| headers.get(k).and_then(|v| v.to_str().ok());
        format!("{}://{}", h("x-forwarded-proto").unwrap_or("http"), h("x-forwarded-host").or(h("host")).unwrap_or("localhost"))
    }

    /// The token of a signed-in user (HS256, as dix-token's): the services take its scopes from
    /// sys.users on each request, not from here.
    fn issue(&self, user_id: i64, role: &str) -> String {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let mut scopes: Vec<String> = role_scopes(role).into_iter().collect();
        scopes.sort();
        let claims = json!({
            "sub": format!("user:{user_id}"), "scope": scopes.join(" "), "iss": self.issuer,
            "iat": now, "exp": now + self.token_hours * 3600,
        });
        jsonwebtoken::encode(&jsonwebtoken::Header::default(), &claims, &jsonwebtoken::EncodingKey::from_secret(self.jwt_secret.as_bytes()))
            .unwrap_or_default()
    }

    /// The code for the account, the account into sys.users: its token when enabled, None when it
    /// waits for an administrator.
    async fn sign_in(&self, p: &Provider, code: &str, redirect_uri: &str) -> anyhow::Result<Option<String>> {
        let form = [
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", redirect_uri),
            ("client_id", p.client_id.as_str()),
            ("client_secret", p.client_secret.as_str()),
        ];
        let tok: Value = self.http.post(&p.token).form(&form).send().await?.error_for_status()?.json().await?;
        let access = tok.get("access_token").and_then(Value::as_str).context("no access_token")?;
        let info: Value = self.http.get(p.userinfo).bearer_auth(access).send().await?.error_for_status()?.json().await?;
        let subject = info.get("sub").and_then(Value::as_str).context("no sub")?;
        let email = info.get("email").and_then(Value::as_str).map(str::to_lowercase);
        let name = info.get("name").and_then(Value::as_str);
        // only an address the provider vouches for makes an administrator (Microsoft's userinfo
        // does not say, and any Entra tenant can set any e-mail on its accounts)
        let verified = info.get("email_verified").and_then(Value::as_bool).unwrap_or(false);
        let admin = verified && email.as_ref().is_some_and(|e| self.admin_emails.contains(e));
        let opt = |v: Option<&str>| v.map(P::from).unwrap_or(P::Null);
        let row = self
            .db
            .one(
                "INSERT INTO sys.users (provider, subject, email, name, role, enabled, last_login_at)
                 VALUES (%s, %s, %s, %s, %s, %s, now())
                 ON CONFLICT (provider, subject) DO UPDATE SET email = EXCLUDED.email, name = EXCLUDED.name,
                     last_login_at = now(),
                     role = CASE WHEN EXCLUDED.enabled THEN 'administrator' ELSE sys.users.role END,
                     enabled = sys.users.enabled OR EXCLUDED.enabled
                 RETURNING user_id, role, enabled",
                &[
                    P::from(p.key),
                    P::from(subject),
                    opt(email.as_deref()),
                    opt(name),
                    P::from(if admin { "administrator" } else { "analyst" }),
                    P::from(admin),
                ],
            )
            .await
            .map_err(|e| anyhow::anyhow!("{e:?}"))?
            .context("no user row")?;
        let id = row.get("user_id").and_then(Value::as_i64).context("no user_id")?;
        let enabled = row.get("enabled").and_then(Value::as_bool).unwrap_or(false);
        let role = row.get("role").and_then(Value::as_str).unwrap_or("analyst");
        Ok(enabled.then(|| self.issue(id, role)))
    }

    /// The caller, when an administrator (AUTH_MODE=off: everyone, as on the services).
    async fn admin(&self, headers: &HeaderMap) -> Result<Principal, Response> {
        if self.auth.mode == AuthMode::Off {
            return Ok(Principal::anonymous_all());
        }
        match self.auth.authenticate(headers).await {
            None => Err(detail(StatusCode::UNAUTHORIZED, "Missing or invalid token")),
            Some(p) if p.allows("sys:admin") => Ok(p),
            Some(_) => Err(detail(StatusCode::FORBIDDEN, "Token lacks scope 'sys:admin'")),
        }
    }
}

/// Which sign-in buttons to show.
async fn providers(State(u): U) -> Response {
    axum::Json(json!({"providers": u.providers.iter().map(|p| p.key).collect::<Vec<_>>()})).into_response()
}

async fn login(State(u): U, Path(key): Path<String>, headers: HeaderMap) -> Response {
    let Some(p) = u.provider(&key) else {
        return detail(StatusCode::NOT_FOUND, "Sign-in provider not configured");
    };
    let base = u.base_url(&headers);
    let state = random_hex();
    let query = form_urlencoded::Serializer::new(String::new())
        .append_pair("client_id", &p.client_id)
        .append_pair("response_type", "code")
        .append_pair("redirect_uri", &format!("{base}/auth/callback/{key}"))
        .append_pair("scope", "openid email profile")
        .append_pair("state", &state)
        .append_pair("prompt", "select_account")
        .finish();
    // the state comes back in the URL and must match this cookie (a forged callback has neither)
    let secure = if base.starts_with("https://") { "; Secure" } else { "" };
    let cookie = format!("{STATE_COOKIE}={key}.{state}; Path=/auth; HttpOnly; SameSite=Lax; Max-Age=600{secure}");
    (StatusCode::FOUND, [(header::LOCATION, format!("{}?{query}", p.authorize)), (header::SET_COOKIE, cookie)]).into_response()
}

/// Back to the page: "#token=..." signs the browser in (the fragment never reaches a server's log),
/// "#login=pending" (waiting for an administrator) or "#login=error".
async fn callback(State(u): U, Path(key): Path<String>, Query(q): Query<HashMap<String, String>>, headers: HeaderMap) -> Response {
    let back = |fragment: String| {
        (StatusCode::FOUND, [(header::LOCATION, format!("/#{fragment}")), (header::SET_COOKIE, format!("{STATE_COOKIE}=; Path=/auth; Max-Age=0"))])
            .into_response()
    };
    let cookie = headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .find_map(|c| c.trim().strip_prefix(&format!("{STATE_COOKIE}=")).map(str::to_string));
    let (Some(p), Some(code), Some(state)) = (u.provider(&key), q.get("code"), q.get("state")) else {
        return back("login=error".into());
    };
    if cookie.as_deref() != Some(format!("{key}.{state}").as_str()) {
        return back("login=error".into());
    }
    let redirect_uri = format!("{}/auth/callback/{key}", u.base_url(&headers));
    match u.sign_in(p, code, &redirect_uri).await {
        Ok(Some(token)) => back(format!("token={token}")),
        Ok(None) => back("login=pending".into()),
        Err(e) => {
            tracing::warn!("sign-in with {key} failed: {e}");
            back("login=error".into())
        }
    }
}

/// Who the browser's token is, and whether the Users menu applies.
async fn me(State(u): U, headers: HeaderMap) -> Response {
    let p = u.auth.authenticate(&headers).await;
    let admin = u.auth.mode == AuthMode::Off || p.as_ref().is_some_and(|p| p.allows("sys:admin"));
    let mut scopes: Vec<String> = p.as_ref().map(|p| p.scopes.iter().cloned().collect()).unwrap_or_default();
    scopes.sort();
    axum::Json(json!({
        "signed_in": p.is_some(), "subject": p.as_ref().map(|p| p.subject.clone()), "kind": p.as_ref().map(|p| p.kind),
        "scopes": scopes, "admin": admin,
    }))
    .into_response()
}

async fn list_users(State(u): U, headers: HeaderMap) -> Response {
    if let Err(r) = u.admin(&headers).await {
        return r;
    }
    match u
        .db
        .all("SELECT user_id, provider, email, name, role, enabled, created_at, last_login_at FROM sys.users ORDER BY enabled, created_at DESC", &[])
        .await
    {
        Ok(rows) => axum::Json(json!(rows)).into_response(),
        Err(e) => db_error(e.0),
    }
}

/// {"enabled": bool, "role": "administrator" | "analyst"}, either or both. The last enabled
/// administrator stays one (nobody could manage users after).
async fn update_user(State(u): U, Path(id): Path<i64>, headers: HeaderMap, axum::Json(b): axum::Json<Value>) -> Response {
    if let Err(r) = u.admin(&headers).await {
        return r;
    }
    let current = match u.db.one("SELECT role, enabled FROM sys.users WHERE user_id = %s", &[P::from(id)]).await {
        Ok(Some(r)) => r,
        Ok(None) => return detail(StatusCode::NOT_FOUND, "User not found"),
        Err(e) => return db_error(e.0),
    };
    let was_admin = current.get("role").and_then(Value::as_str) == Some("administrator") && current.get("enabled") == Some(&json!(true));
    let role = match b.get("role") {
        None | Some(Value::Null) => current.get("role").and_then(Value::as_str).unwrap_or("analyst").to_string(),
        Some(Value::String(r)) if ROLES.contains(&r.as_str()) => r.clone(),
        Some(_) => return detail(StatusCode::UNPROCESSABLE_ENTITY, "role must be administrator or analyst"),
    };
    let enabled = match b.get("enabled") {
        None | Some(Value::Null) => current.get("enabled").and_then(Value::as_bool).unwrap_or(false),
        Some(Value::Bool(e)) => *e,
        Some(_) => return detail(StatusCode::UNPROCESSABLE_ENTITY, "enabled must be true or false"),
    };
    if was_admin && !(enabled && role == "administrator") {
        let admins = u.db.scalar("SELECT count(*) FROM sys.users WHERE role = 'administrator' AND enabled", &[]).await;
        if admins.ok().and_then(|v| v.as_i64()).unwrap_or(0) <= 1 {
            return detail(StatusCode::CONFLICT, "This is the last enabled administrator");
        }
    }
    match u
        .db
        .one(
            "UPDATE sys.users SET role = %s, enabled = %s WHERE user_id = %s
             RETURNING user_id, provider, email, name, role, enabled, created_at, last_login_at",
            &[P::from(role), P::from(enabled), P::from(id)],
        )
        .await
    {
        Ok(row) => axum::Json(json!(row)).into_response(),
        Err(e) => db_error(e.0),
    }
}

async fn list_keys(State(u): U, headers: HeaderMap) -> Response {
    if let Err(r) = u.admin(&headers).await {
        return r;
    }
    match u
        .db
        .all(
            "SELECT key_id, name, scopes, created_at, expires_at, revoked_at, last_used_at, created_by FROM sys.api_keys
             ORDER BY revoked_at IS NOT NULL, created_at DESC",
            &[],
        )
        .await
    {
        Ok(rows) => axum::Json(json!(rows)).into_response(),
        Err(e) => db_error(e.0),
    }
}

/// {"name": "...", "scopes": ["*:read"], "days": 90}: the key is shown once (only its hash is kept).
async fn create_key(State(u): U, headers: HeaderMap, axum::Json(b): axum::Json<Value>) -> Response {
    let caller = match u.admin(&headers).await {
        Ok(p) => p,
        Err(r) => return r,
    };
    let name = b.get("name").and_then(Value::as_str).map(str::trim).unwrap_or("");
    let scopes: Vec<String> = b.get("scopes").and_then(Value::as_array).map(|a| a.iter().filter_map(|s| s.as_str().map(|s| s.trim().to_string())).collect()).unwrap_or_default();
    let days = b.get("days").and_then(Value::as_i64).unwrap_or(0);
    if name.is_empty() || scopes.is_empty() || !scopes.iter().all(|s| valid_scope(s)) || days < 0 {
        return detail(StatusCode::UNPROCESSABLE_ENTITY, "A key needs a name, scopes such as dmg:read or *:read, and days >= 0 (0: no expiry)");
    }
    let key_id = uuid::Uuid::new_v4().simple().to_string()[..8].to_string();
    let secret = random_hex();
    let r = u
        .db
        .execute(
            "INSERT INTO sys.api_keys (key_id, name, secret_hash, scopes, expires_at, created_by)
             VALUES (%s, %s, %s, %s, CASE WHEN %s > 0 THEN now() + %s * interval '1 day' END, %s)",
            &[P::from(key_id.as_str()), P::from(name), P::from(hash_secret(&secret)), P::from(scopes), P::from(days), P::from(days), P::from(caller.subject)],
        )
        .await;
    match r {
        Ok(_) => axum::Json(json!({"key_id": key_id, "key": format!("{API_KEY_PREFIX}{key_id}_{secret}")})).into_response(),
        Err(e) => db_error(e.0),
    }
}

/// Revoked keys stop working within a minute (the services keep a valid key for 60 s).
async fn revoke_key(State(u): U, Path(key_id): Path<String>, headers: HeaderMap) -> Response {
    if let Err(r) = u.admin(&headers).await {
        return r;
    }
    match u.db.execute("UPDATE sys.api_keys SET revoked_at = now() WHERE key_id = %s AND revoked_at IS NULL", &[P::from(key_id.as_str())]).await {
        Ok(0) => detail(StatusCode::NOT_FOUND, "Key not found or already revoked"),
        Ok(_) => axum::Json(json!({"revoked": key_id})).into_response(),
        Err(e) => db_error(e.0),
    }
}

pub fn routes(users: Arc<Users>) -> Router {
    Router::new()
        .route("/auth/providers", get(providers))
        .route("/auth/login/{provider}", get(login))
        .route("/auth/callback/{provider}", get(callback))
        .route("/auth/me", get(me))
        .route("/auth/users", get(list_users))
        .route("/auth/users/{id}", patch(update_user))
        .route("/auth/keys", get(list_keys).post(create_key))
        .route("/auth/keys/{key_id}", delete(revoke_key))
        .with_state(users)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_scopes() {
        for s in ["*", "*:read", "dmg:read", "rpt:write", "geo:*"] {
            assert!(valid_scope(s), "{s}");
        }
        for s in ["", "dmg", "dmg:delete", ":read", "DMG:read", "dmg:read write"] {
            assert!(!valid_scope(s), "{s}");
        }
        assert_eq!(random_hex().len(), 64);
    }
}
