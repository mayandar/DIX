// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Users module of the dashboard (dix-dash /auth). A user registers with e-mail and
// password and is stored in sys.users (migrations 023, 024: Argon2id hash), disabled until an
// administrator enables it. No e-mail is sent: a forgotten password is reset through a one-use link
// (sys.user_tokens, one hour) that an administrator makes in Settings > Users and hands over, or that
// `dix-dash reset-link <e-mail>` prints on the server (for the last administrator). A DIX_ADMIN_EMAILS
// address registers as an enabled administrator while no enabled administrator exists (the first
// one); later it waits like any account. Repeated wrong passwords lock the account for a while.
// An enabled user gets a token naming them and their session generation ("user:<id>:<gen>"): the
// services read the role, enabled flag and generation on each request (dix-common auth), and a
// password change or reset raises the generation, so older tokens stop working. Administrators
// enable / disable users, set their role (administrator, analyst), make reset links and create /
// revoke the API keys of MCP clients (sys.api_keys).

use std::sync::{Arc, LazyLock};
use std::time::{SystemTime, UNIX_EPOCH};

use argon2::password_hash::SaltString;
use argon2::password_hash::rand_core::OsRng;
use argon2::{Argon2, PasswordHash, PasswordHasher, PasswordVerifier};
use axum::Router;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post};
use dix_common::auth::{API_KEY_PREFIX, Auth, Principal, ROLES, hash_secret, role_scopes, verify_jwt};
use dix_common::db::{Db, DbError, P, Row, execute_on, one_on};
use dix_common::settings::{AuthMode, Settings};
use serde_json::{Value, json};

/// wrong passwords in a row before the account locks, and for how long
const MAX_FAILED: i32 = 5;
const LOCK_MINUTES: i32 = 15;
const MIN_PASSWORD: usize = 10;
const MAX_PASSWORD: usize = 256;
/// reset links: valid one hour
pub const LINK_MINUTES: i32 = 60;

pub struct Users {
    auth: Auth,
    db: Db,
    /// the address users reach the dashboard at (DIX_PUBLIC_URL), for reset links: never taken
    /// from the request's Host header, which a caller chooses
    public_url: String,
    admin_emails: Vec<String>,
    jwt_secret: String,
    issuer: String,
    token_hours: u64,
}

type U = State<Arc<Users>>;
type Body = axum::Json<Value>;

fn detail(status: StatusCode, text: &str) -> Response {
    (status, axum::Json(json!({"detail": text}))).into_response()
}

fn db_error(e: impl std::fmt::Display) -> Response {
    tracing::error!("users: {e}");
    detail(StatusCode::INTERNAL_SERVER_ERROR, "Database error")
}

/// A random hex string (two v4 UUIDs: 244 random bits), for e-mailed links and key secrets.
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

/// The e-mail as stored (trimmed, lower case), when it looks like one.
fn clean_email(v: Option<&Value>) -> Option<String> {
    let e = v?.as_str()?.trim().to_lowercase();
    let (user, domain) = e.split_once('@')?;
    (e.len() <= 254 && !user.is_empty() && domain.contains('.') && !domain.starts_with('.') && !domain.ends_with('.') && !e.chars().any(|c| c.is_whitespace() || c == '<' || c == '>'))
        .then_some(e)
}

fn str_field<'a>(b: &'a Value, k: &str) -> &'a str {
    b.get(k).and_then(Value::as_str).unwrap_or("")
}

fn password_error(p: &str) -> Option<Response> {
    let n = p.chars().count();
    (!(MIN_PASSWORD..=MAX_PASSWORD).contains(&n))
        .then(|| detail(StatusCode::UNPROCESSABLE_ENTITY, &format!("The password needs {MIN_PASSWORD} to {MAX_PASSWORD} characters")))
}

/// Argon2id with a random salt, off the async threads (it is slow on purpose).
async fn hash_password(p: &str) -> String {
    let p = p.to_string();
    tokio::task::spawn_blocking(move || {
        Argon2::default().hash_password(p.as_bytes(), &SaltString::generate(&mut OsRng)).map(|h| h.to_string()).unwrap_or_default()
    })
    .await
    .unwrap_or_default()
}

/// A hash no password matches, checked when the account does not exist or has no password, so the
/// answer takes as long as for a real one (the timing tells nothing).
static DUMMY_HASH: LazyLock<String> =
    LazyLock::new(|| Argon2::default().hash_password(b"no account", &SaltString::generate(&mut OsRng)).map(|h| h.to_string()).unwrap_or_default());

async fn check_password(p: &str, phc: Option<&str>) -> bool {
    let (p, phc, real) = (p.to_string(), phc.unwrap_or(&DUMMY_HASH).to_string(), phc.is_some());
    tokio::task::spawn_blocking(move || PasswordHash::new(&phc).is_ok_and(|h| Argon2::default().verify_password(p.as_bytes(), &h).is_ok()) && real)
        .await
        .unwrap_or(false)
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    let a = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    (a.len() > 7 && a[..7].eq_ignore_ascii_case("bearer ")).then(|| a[7..].trim())
}

impl Users {
    pub fn new(s: &Settings, db: Db) -> anyhow::Result<Users> {
        let admin_emails = s.get("DIX_ADMIN_EMAILS").unwrap_or_default().split(',').map(|e| e.trim().to_lowercase()).filter(|e| !e.is_empty()).collect();
        let port = s.get_or("DASH_PORT", 9000u16);
        Ok(Users {
            auth: Auth::new("sys", s.auth_mode, &s.jwt_secret, &s.jwt_issuer, vec![], db.clone()),
            db,
            public_url: s.get("DIX_PUBLIC_URL").map(|u| u.trim_end_matches('/').to_string()).unwrap_or_else(|| format!("http://127.0.0.1:{port}")),
            admin_emails,
            jwt_secret: s.jwt_secret.clone(),
            issuer: s.jwt_issuer.clone(),
            token_hours: s.get_or("USER_TOKEN_HOURS", 12u64),
        })
    }

    /// The token of a signed-in user (HS256, as dix-token's): the services take its scopes from
    /// sys.users on each request, not from here.
    fn issue(&self, row: &Row) -> Option<String> {
        let id = row.get("user_id").and_then(Value::as_i64)?;
        let gen_ = row.get("session_gen").and_then(Value::as_i64)?;
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let mut scopes: Vec<String> = role_scopes(row.get("role").and_then(Value::as_str).unwrap_or("analyst")).into_iter().collect();
        scopes.sort();
        let claims = json!({
            "sub": format!("user:{id}:{gen_}"), "scope": scopes.join(" "), "iss": self.issuer,
            "iat": now, "exp": now + self.token_hours * 3600,
        });
        jsonwebtoken::encode(&jsonwebtoken::Header::default(), &claims, &jsonwebtoken::EncodingKey::from_secret(self.jwt_secret.as_bytes())).ok()
    }

    /// {"token": ...} for an enabled account, {"status": "pending"} while it waits for an administrator.
    fn signed_in(&self, row: &Row) -> Response {
        if row.get("enabled") != Some(&json!(true)) {
            return axum::Json(json!({"status": "pending"})).into_response();
        }
        match self.issue(row) {
            Some(token) => axum::Json(json!({"token": token})).into_response(),
            None => detail(StatusCode::INTERNAL_SERVER_ERROR, "Could not issue a token"),
        }
    }

    /// A one-use reset link for the account (valid LINK_MINUTES); earlier unused ones stop working.
    pub async fn reset_link(&self, user_id: i64) -> Result<String, DbError> {
        let token = random_hex();
        self.db.execute("DELETE FROM sys.user_tokens WHERE user_id = %s AND used_at IS NULL", &[P::from(user_id)]).await?;
        self.db
            .execute(
                "INSERT INTO sys.user_tokens (token_hash, user_id, purpose, expires_at) VALUES (%s, %s, 'reset', now() + %s * interval '1 minute')",
                &[P::from(hash_secret(&token)), P::from(user_id), P::from(LINK_MINUTES)],
            )
            .await?;
        // the token travels in the fragment: it never reaches a server's log
        Ok(format!("{}/#reset={token}", self.public_url))
    }

    /// `dix-dash reset-link <e-mail>` on the server: the link, or None for an unknown e-mail.
    pub async fn reset_link_for_email(&self, email: &str) -> anyhow::Result<Option<String>> {
        let email = clean_email(Some(&json!(email))).ok_or_else(|| anyhow::anyhow!("not an e-mail address: {email}"))?;
        let row = self.db.one("SELECT user_id FROM sys.users WHERE email = %s", &[P::from(email.as_str())]).await.map_err(|e| anyhow::anyhow!(e.0))?;
        match row.and_then(|r| r.get("user_id").and_then(Value::as_i64)) {
            Some(id) => Ok(Some(self.reset_link(id).await.map_err(|e| anyhow::anyhow!(e.0))?)),
            None => Ok(None),
        }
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

/// {"email", "password", "name"?}: the account waits for an administrator ({"status": "pending"});
/// the first administrator (a DIX_ADMIN_EMAILS address while no enabled administrator exists) is
/// enabled at once and signed in ({"token"}).
async fn register(State(u): U, axum::Json(b): Body) -> Response {
    let Some(email) = clean_email(b.get("email")) else {
        return detail(StatusCode::UNPROCESSABLE_ENTITY, "Write a valid e-mail address");
    };
    let password = str_field(&b, "password");
    if let Some(r) = password_error(password) {
        return r;
    }
    let name: String = str_field(&b, "name").trim().chars().take(200).collect();
    let hash = hash_password(password).await;
    let row = u
        .db
        .one(
            "INSERT INTO sys.users (email, name, password_hash, role, enabled)
             SELECT %s, %s, %s, CASE WHEN first_admin THEN 'administrator' ELSE 'analyst' END, first_admin
             FROM (SELECT %s::boolean AND NOT EXISTS (SELECT 1 FROM sys.users WHERE role = 'administrator' AND enabled) AS first_admin) f
             ON CONFLICT (email) DO NOTHING
             RETURNING user_id, role, enabled, session_gen",
            &[P::from(email.as_str()), P::from((!name.is_empty()).then_some(name)), P::from(hash), P::from(u.admin_emails.contains(&email))],
        )
        .await;
    match row {
        Ok(Some(r)) => (StatusCode::CREATED, u.signed_in(&r)).into_response(),
        Ok(None) => detail(StatusCode::CONFLICT, "This e-mail is already registered: sign in, or ask an administrator for a reset link"),
        Err(e) => db_error(e.0),
    }
}

/// {"email", "password"} -> {"token"} or {"status": "pending"}; 401 for a wrong pair (which one is
/// not said), 429 while locked after MAX_FAILED wrong passwords.
async fn login(State(u): U, axum::Json(b): Body) -> Response {
    let wrong = || detail(StatusCode::UNAUTHORIZED, "Wrong e-mail or password");
    let password = str_field(&b, "password");
    let Some(email) = clean_email(b.get("email")) else {
        return wrong();
    };
    let row = match u
        .db
        .one(
            "SELECT user_id, password_hash, role, enabled, session_gen, coalesce(locked_until > now(), false) AS locked FROM sys.users WHERE email = %s",
            &[P::from(email.as_str())],
        )
        .await
    {
        Ok(r) => r,
        Err(e) => return db_error(e.0),
    };
    let Some(row) = row else {
        check_password(password, None).await;
        return wrong();
    };
    if row.get("locked") == Some(&json!(true)) {
        return detail(StatusCode::TOO_MANY_REQUESTS, &format!("Too many wrong passwords: try again in {LOCK_MINUTES} minutes, or ask an administrator for a reset link"));
    }
    let id = row.get("user_id").and_then(Value::as_i64).unwrap_or(0);
    if !check_password(password, row.get("password_hash").and_then(Value::as_str)).await {
        let r = u
            .db
            .execute(
                "UPDATE sys.users SET
                     locked_until = CASE WHEN failed_logins + 1 >= %s THEN now() + %s * interval '1 minute' ELSE locked_until END,
                     failed_logins = CASE WHEN failed_logins + 1 >= %s THEN 0 ELSE failed_logins + 1 END
                 WHERE user_id = %s",
                &[P::from(MAX_FAILED), P::from(LOCK_MINUTES), P::from(MAX_FAILED), P::from(id)],
            )
            .await;
        if let Err(e) = r {
            return db_error(e.0);
        }
        return wrong();
    }
    if let Err(e) = u.db.execute("UPDATE sys.users SET failed_logins = 0, locked_until = NULL, last_login_at = now() WHERE user_id = %s", &[P::from(id)]).await {
        return db_error(e.0);
    }
    u.signed_in(&row)
}

/// Uses a reset link's token once: sets the password and raises the session generation (signing out
/// older tokens). The account's row, or None for an unknown, used or expired token.
async fn use_link(u: &Users, token: &str, password_hash: String) -> Result<Option<Row>, Response> {
    // two statements in one transaction (Db wraps a query: a data-modifying CTE is refused there)
    let run = async {
        let mut client = u.db.client().await?;
        let tx = client.transaction().await.map_err(DbError::from)?;
        let Some(t) = one_on(
            &tx,
            "UPDATE sys.user_tokens SET used_at = now()
             WHERE token_hash = %s AND purpose = 'reset' AND used_at IS NULL AND expires_at > now()
             RETURNING user_id",
            &[P::from(hash_secret(token))],
        )
        .await?
        else {
            return Ok(None);
        };
        let id = t.get("user_id").and_then(Value::as_i64).unwrap_or(0);
        let row = one_on(
            &tx,
            "UPDATE sys.users SET password_hash = %s, session_gen = session_gen + 1, failed_logins = 0, locked_until = NULL
             WHERE user_id = %s
             RETURNING user_id, role, enabled, session_gen",
            &[P::from(password_hash), P::from(id)],
        )
        .await?;
        // the other links of the account stop working too
        execute_on(&tx, "DELETE FROM sys.user_tokens WHERE user_id = %s AND used_at IS NULL", &[P::from(id)]).await?;
        tx.commit().await.map_err(DbError::from)?;
        Ok::<_, DbError>(row)
    };
    run.await.map_err(|e| db_error(e.0))
}

/// {"token", "password"} from a reset link -> {"token"} (signed in) or {"status": "pending"}.
async fn reset(State(u): U, axum::Json(b): Body) -> Response {
    let password = str_field(&b, "password");
    if let Some(r) = password_error(password) {
        return r;
    }
    let hash = hash_password(password).await;
    match use_link(&u, str_field(&b, "token"), hash).await {
        Ok(Some(row)) => u.signed_in(&row),
        Ok(None) => detail(StatusCode::BAD_REQUEST, "This link is invalid, expired or already used: ask an administrator for a new one"),
        Err(r) => r,
    }
}

/// {"current", "password"} for the signed-in user -> a new {"token"}: other sessions are signed out.
async fn change_password(State(u): U, headers: HeaderMap, axum::Json(b): Body) -> Response {
    let not_user = || detail(StatusCode::UNAUTHORIZED, "Sign in with your e-mail and password first");
    // a current user token ("user:<id>:<gen>"), not an API key or a dix-token JWT
    let id = bearer(&headers)
        .and_then(|t| verify_jwt(t, &u.jwt_secret, &u.issuer))
        .and_then(|p| p.subject.strip_prefix("user:").and_then(|s| s.split(':').next()).and_then(|s| s.parse::<i64>().ok()));
    let (Some(id), Some(_)) = (id, u.auth.authenticate(&headers).await) else {
        return not_user();
    };
    let password = str_field(&b, "password");
    if let Some(r) = password_error(password) {
        return r;
    }
    let current = match u.db.one("SELECT password_hash FROM sys.users WHERE user_id = %s", &[P::from(id)]).await {
        Ok(Some(r)) => r,
        Ok(None) => return not_user(),
        Err(e) => return db_error(e.0),
    };
    if !check_password(str_field(&b, "current"), current.get("password_hash").and_then(Value::as_str)).await {
        return detail(StatusCode::FORBIDDEN, "The current password is wrong");
    }
    let hash = hash_password(password).await;
    match u
        .db
        .one(
            "UPDATE sys.users SET password_hash = %s, session_gen = session_gen + 1 WHERE user_id = %s RETURNING user_id, role, enabled, session_gen",
            &[P::from(hash), P::from(id)],
        )
        .await
    {
        Ok(Some(row)) => u.signed_in(&row),
        Ok(None) => not_user(),
        Err(e) => db_error(e.0),
    }
}

/// Who the browser's token is, and whether the Users menu applies.
async fn me(State(u): U, headers: HeaderMap) -> Response {
    let p = u.auth.authenticate(&headers).await;
    let admin = u.auth.mode == AuthMode::Off || p.as_ref().is_some_and(|p| p.allows("sys:admin"));
    let mut scopes: Vec<String> = p.as_ref().map(|p| p.scopes.iter().cloned().collect()).unwrap_or_default();
    scopes.sort();
    // a signed-in user's name, for the menu (their subject is the e-mail)
    let name = match &p {
        Some(p) if p.kind == "user" => u
            .db
            .one("SELECT name FROM sys.users WHERE email = %s", &[P::from(p.subject.as_str())])
            .await
            .ok()
            .flatten()
            .and_then(|r| r.get("name").and_then(Value::as_str).map(str::to_string)),
        _ => None,
    };
    axum::Json(json!({
        "signed_in": p.is_some(), "subject": p.as_ref().map(|p| p.subject.clone()), "kind": p.as_ref().map(|p| p.kind),
        "name": name, "scopes": scopes, "admin": admin,
    }))
    .into_response()
}

const USER_COLUMNS: &str = "user_id, email, name, role, enabled, created_at, last_login_at, password_hash IS NOT NULL AS has_password";

async fn list_users(State(u): U, headers: HeaderMap) -> Response {
    if let Err(r) = u.admin(&headers).await {
        return r;
    }
    match u.db.all(&format!("SELECT {USER_COLUMNS} FROM sys.users ORDER BY enabled, created_at DESC"), &[]).await {
        Ok(rows) => axum::Json(json!(rows)).into_response(),
        Err(e) => db_error(e.0),
    }
}

/// {"enabled": bool, "role": "administrator" | "analyst"}, either or both. The last enabled
/// administrator stays one (nobody could manage users after).
async fn update_user(State(u): U, Path(id): Path<i64>, headers: HeaderMap, axum::Json(b): Body) -> Response {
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
        .one(&format!("UPDATE sys.users SET role = %s, enabled = %s WHERE user_id = %s RETURNING {USER_COLUMNS}"), &[P::from(role), P::from(enabled), P::from(id)])
        .await
    {
        Ok(row) => axum::Json(json!(row)).into_response(),
        Err(e) => db_error(e.0),
    }
}

/// A one-use reset link for the user, for the administrator to hand over (no e-mail is sent).
async fn user_reset_link(State(u): U, Path(id): Path<i64>, headers: HeaderMap) -> Response {
    if let Err(r) = u.admin(&headers).await {
        return r;
    }
    match u.db.one("SELECT user_id FROM sys.users WHERE user_id = %s", &[P::from(id)]).await {
        Ok(Some(_)) => {}
        Ok(None) => return detail(StatusCode::NOT_FOUND, "User not found"),
        Err(e) => return db_error(e.0),
    }
    match u.reset_link(id).await {
        Ok(link) => axum::Json(json!({"link": link, "minutes": LINK_MINUTES})).into_response(),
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
async fn create_key(State(u): U, headers: HeaderMap, axum::Json(b): Body) -> Response {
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
        .route("/auth/register", post(register))
        .route("/auth/login", post(login))
        .route("/auth/reset", post(reset))
        .route("/auth/password", post(change_password))
        .route("/auth/me", get(me))
        .route("/auth/users", get(list_users))
        .route("/auth/users/{id}", patch(update_user))
        .route("/auth/users/{id}/reset-link", post(user_reset_link))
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

    #[test]
    fn emails() {
        assert_eq!(clean_email(Some(&json!("  Ana@Example.ORG "))).as_deref(), Some("ana@example.org"));
        for e in ["", "ana", "@x.org", "ana@x", "ana@.org", "ana@x.", "a b@x.org", "<a>@x.org"] {
            assert!(clean_email(Some(&json!(e))).is_none(), "{e}");
        }
        assert!(clean_email(None).is_none());
    }

    #[tokio::test]
    async fn passwords() {
        assert!(password_error("short").is_some());
        assert!(password_error("long enough pass").is_none());
        let h = hash_password("long enough pass").await;
        assert!(h.starts_with("$argon2id$"));
        assert!(check_password("long enough pass", Some(&h)).await);
        assert!(!check_password("wrong password!", Some(&h)).await);
        // no account: the dummy hash is checked and never matches
        assert!(!check_password("no account", None).await);
    }
}
