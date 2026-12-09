// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: PostgreSQL access for dix services - one deadpool connection pool per process and
// small fetch/execute helpers. SQL stays hand-written (no ORM) and keeps psycopg's `%s`
// placeholders, so queries move between the Python and Rust code unchanged: `%s` becomes `$n`
// and `%%` a literal `%`. Rows come back as JSON objects built by PostgreSQL itself (to_json), with
// the columns in SELECT order. Parameters are `P` values that adapt to whatever type the server
// infers for each placeholder, as psycopg's untyped strings do. Every table is schema-qualified.

use std::error::Error as StdError;

use bytes::BytesMut;
use deadpool_postgres::{GenericClient, Manager, ManagerConfig, Pool, RecyclingMethod};
use postgres_types::{IsNull, ToSql, Type, to_sql_checked};
use serde_json::{Map, Value};
use tokio_postgres::NoTls;

use crate::settings::Settings;

pub type Row = Map<String, Value>;
pub type DbResult<T> = Result<T, DbError>;

/// A database error: message, SQLSTATE code and table (when PostgreSQL names them).
#[derive(Debug)]
pub struct DbError(pub String, pub Option<String>, pub Option<String>);

impl DbError {
    pub fn msg(m: impl Into<String>) -> Self {
        DbError(m.into(), None, None)
    }
    /// SQLSTATE 23503 (a row still referenced by another table).
    pub fn is_foreign_key_violation(&self) -> bool {
        self.1.as_deref() == Some("23503")
    }
    pub fn table(&self) -> Option<&str> {
        self.2.as_deref()
    }
}

impl std::fmt::Display for DbError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl StdError for DbError {}

impl From<tokio_postgres::Error> for DbError {
    fn from(e: tokio_postgres::Error) -> Self {
        match e.as_db_error() {
            Some(db) => DbError(db.message().to_string(), Some(db.code().code().to_string()), db.table().map(str::to_string)),
            None => DbError::msg(e.to_string()),
        }
    }
}
impl From<deadpool_postgres::PoolError> for DbError {
    fn from(e: deadpool_postgres::PoolError) -> Self {
        DbError::msg(format!("database unavailable: {e}"))
    }
}
impl From<serde_json::Error> for DbError {
    fn from(e: serde_json::Error) -> Self {
        DbError::msg(format!("row decoding: {e}"))
    }
}

/// A query parameter. Its wire form follows the type PostgreSQL infers for the placeholder.
#[derive(Clone, Debug)]
pub enum P {
    Null,
    Bool(bool),
    Int(i64),
    Float(f64),
    Text(String),
    TextArr(Vec<String>),
    /// a list of strings with NULL elements (Python lists holding None)
    OptTextArr(Vec<Option<String>>),
    IntArr(Vec<i64>),
    FloatArr(Vec<f64>),
    Json(Value),
}

impl From<&str> for P {
    fn from(v: &str) -> Self {
        P::Text(v.to_string())
    }
}
impl From<String> for P {
    fn from(v: String) -> Self {
        P::Text(v)
    }
}
impl From<&String> for P {
    fn from(v: &String) -> Self {
        P::Text(v.clone())
    }
}
impl From<i64> for P {
    fn from(v: i64) -> Self {
        P::Int(v)
    }
}
impl From<i32> for P {
    fn from(v: i32) -> Self {
        P::Int(v as i64)
    }
}
impl From<usize> for P {
    fn from(v: usize) -> Self {
        P::Int(v as i64)
    }
}
impl From<f64> for P {
    fn from(v: f64) -> Self {
        P::Float(v)
    }
}
impl From<bool> for P {
    fn from(v: bool) -> Self {
        P::Bool(v)
    }
}
impl From<Vec<String>> for P {
    fn from(v: Vec<String>) -> Self {
        P::TextArr(v)
    }
}
impl From<Vec<i64>> for P {
    fn from(v: Vec<i64>) -> Self {
        P::IntArr(v)
    }
}
impl From<Vec<f64>> for P {
    fn from(v: Vec<f64>) -> Self {
        P::FloatArr(v)
    }
}
impl From<Value> for P {
    fn from(v: Value) -> Self {
        P::Json(v)
    }
}
impl<T: Into<P>> From<Option<T>> for P {
    fn from(v: Option<T>) -> Self {
        v.map(Into::into).unwrap_or(P::Null)
    }
}

/// Builds a `Vec<P>`: `params![reg_id, level, limit]`.
#[macro_export]
macro_rules! params {
    () => { Vec::<$crate::db::P>::new() };
    ($($x:expr),+ $(,)?) => { vec![$($crate::db::P::from($x)),+] };
}

type BoxErr = Box<dyn StdError + Sync + Send>;

fn bad(ty: &Type, what: &str) -> BoxErr {
    format!("cannot send {what} as {ty}").into()
}

fn is_textual(ty: &Type) -> bool {
    matches!(*ty, Type::TEXT | Type::VARCHAR | Type::BPCHAR | Type::NAME | Type::UNKNOWN)
        || ty.name() == "citext"
}

fn text_to(ty: &Type, s: &str, out: &mut BytesMut) -> Result<IsNull, BoxErr> {
    let t = s.trim();
    match *ty {
        _ if is_textual(ty) => s.to_sql(&Type::TEXT, out),
        Type::INT2 => t.parse::<i16>()?.to_sql(ty, out),
        Type::INT4 => t.parse::<i32>()?.to_sql(ty, out),
        Type::INT8 => t.parse::<i64>()?.to_sql(ty, out),
        Type::FLOAT4 => t.parse::<f32>()?.to_sql(ty, out),
        Type::FLOAT8 => t.parse::<f64>()?.to_sql(ty, out),
        Type::NUMERIC => t.parse::<rust_decimal::Decimal>()?.to_sql(ty, out),
        Type::BOOL => matches!(t.to_lowercase().as_str(), "t" | "true" | "1" | "yes" | "on").to_sql(ty, out),
        Type::DATE => chrono::NaiveDate::parse_from_str(t, "%Y-%m-%d")?.to_sql(ty, out),
        Type::TIMESTAMP => parse_naive_dt(t)?.to_sql(ty, out),
        Type::TIMESTAMPTZ => match chrono::DateTime::parse_from_rfc3339(t) {
            Ok(d) => d.with_timezone(&chrono::Utc).to_sql(ty, out),
            Err(_) => parse_naive_dt(t)?.and_utc().to_sql(ty, out),
        },
        Type::JSON | Type::JSONB => serde_json::from_str::<Value>(s)?.to_sql(ty, out),
        Type::UUID => {
            let hex: String = t.chars().filter(|c| *c != '-').collect();
            if hex.len() != 32 {
                return Err(format!("invalid input syntax for type uuid: \"{t}\"").into());
            }
            for i in 0..16 {
                out.extend_from_slice(&[u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).map_err(|_| format!("invalid input syntax for type uuid: \"{t}\""))?]);
            }
            Ok(IsNull::No)
        }
        // an enum value (dmg.rec_status...) goes as its label
        _ if matches!(ty.kind(), postgres_types::Kind::Enum(_)) => {
            out.extend_from_slice(s.as_bytes());
            Ok(IsNull::No)
        }
        _ => Err(bad(ty, "text")),
    }
}

fn parse_naive_dt(t: &str) -> Result<chrono::NaiveDateTime, BoxErr> {
    for f in ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%d %H:%M:%S%.f", "%Y-%m-%dT%H:%M", "%Y-%m-%d %H:%M"] {
        if let Ok(d) = chrono::NaiveDateTime::parse_from_str(t, f) {
            return Ok(d);
        }
    }
    Ok(chrono::NaiveDate::parse_from_str(t, "%Y-%m-%d")?.and_hms_opt(0, 0, 0).unwrap())
}

impl ToSql for P {
    fn to_sql(&self, ty: &Type, out: &mut BytesMut) -> Result<IsNull, BoxErr> {
        match self {
            P::Null => Ok(IsNull::Yes),
            P::Bool(b) => match *ty {
                Type::BOOL => b.to_sql(ty, out),
                _ if is_textual(ty) => (if *b { "true" } else { "false" }).to_sql(&Type::TEXT, out),
                Type::INT2 | Type::INT4 | Type::INT8 => P::Int(*b as i64).to_sql(ty, out),
                _ => Err(bad(ty, "a boolean")),
            },
            P::Int(v) => match *ty {
                Type::INT2 => i16::try_from(*v)?.to_sql(ty, out),
                Type::INT4 => i32::try_from(*v)?.to_sql(ty, out),
                Type::INT8 => v.to_sql(ty, out),
                Type::OID => u32::try_from(*v)?.to_sql(ty, out),
                Type::FLOAT4 => (*v as f32).to_sql(ty, out),
                Type::FLOAT8 => (*v as f64).to_sql(ty, out),
                Type::NUMERIC => rust_decimal::Decimal::from(*v).to_sql(ty, out),
                Type::BOOL => (*v != 0).to_sql(ty, out),
                Type::JSON | Type::JSONB => Value::from(*v).to_sql(ty, out),
                _ if is_textual(ty) => v.to_string().to_sql(&Type::TEXT, out),
                _ => Err(bad(ty, "an integer")),
            },
            P::Float(v) => match *ty {
                Type::FLOAT8 => v.to_sql(ty, out),
                Type::FLOAT4 => (*v as f32).to_sql(ty, out),
                Type::NUMERIC => rust_decimal::Decimal::try_from(*v)?.to_sql(ty, out),
                Type::INT2 | Type::INT4 | Type::INT8 if v.fract() == 0.0 => P::Int(*v as i64).to_sql(ty, out),
                Type::JSON | Type::JSONB => Value::from(*v).to_sql(ty, out),
                _ if is_textual(ty) => v.to_string().to_sql(&Type::TEXT, out),
                _ => Err(bad(ty, "a number")),
            },
            P::Text(s) => text_to(ty, s, out),
            P::Json(v) => match *ty {
                // psycopg's Jsonb: PostgreSQL normalizes the value as jsonb before a json column stores it
                Type::JSON => {
                    out.extend_from_slice(jsonb_text(v).as_bytes());
                    Ok(IsNull::No)
                }
                Type::JSONB => v.to_sql(ty, out),
                _ if is_textual(ty) => match v {
                    Value::Null => Ok(IsNull::Yes),
                    Value::String(s) => s.as_str().to_sql(&Type::TEXT, out),
                    v => v.to_string().to_sql(&Type::TEXT, out),
                },
                _ => match v {
                    Value::String(s) => text_to(ty, s, out),
                    Value::Number(n) if n.is_i64() => P::Int(n.as_i64().unwrap()).to_sql(ty, out),
                    Value::Number(n) => P::Float(n.as_f64().unwrap_or(0.0)).to_sql(ty, out),
                    Value::Bool(b) => P::Bool(*b).to_sql(ty, out),
                    Value::Null => Ok(IsNull::Yes),
                    _ => Err(bad(ty, "JSON")),
                },
            },
            P::TextArr(items) => match *ty {
                Type::TEXT_ARRAY | Type::VARCHAR_ARRAY | Type::BPCHAR_ARRAY | Type::NAME_ARRAY => {
                    let v: Vec<&str> = items.iter().map(String::as_str).collect();
                    v.to_sql(ty, out)
                }
                Type::INT2_ARRAY | Type::INT4_ARRAY => {
                    let v: Result<Vec<i32>, _> = items.iter().map(|s| s.trim().parse::<i32>()).collect();
                    v?.to_sql(&Type::INT4_ARRAY, out)
                }
                Type::INT8_ARRAY => {
                    let v: Result<Vec<i64>, _> = items.iter().map(|s| s.trim().parse::<i64>()).collect();
                    v?.to_sql(ty, out)
                }
                _ => Err(bad(ty, "a list of strings")),
            },
            P::OptTextArr(items) => match *ty {
                Type::TEXT_ARRAY | Type::VARCHAR_ARRAY | Type::BPCHAR_ARRAY | Type::NAME_ARRAY => {
                    let v: Vec<Option<&str>> = items.iter().map(|x| x.as_deref()).collect();
                    v.to_sql(ty, out)
                }
                _ => Err(bad(ty, "a list of strings")),
            },
            P::IntArr(items) => match *ty {
                Type::INT8_ARRAY => items.to_sql(ty, out),
                Type::INT4_ARRAY | Type::INT2_ARRAY => {
                    let v: Result<Vec<i32>, _> = items.iter().map(|x| i32::try_from(*x)).collect();
                    v?.to_sql(&Type::INT4_ARRAY, out)
                }
                Type::NUMERIC_ARRAY => {
                    let v: Vec<rust_decimal::Decimal> = items.iter().map(|x| (*x).into()).collect();
                    v.to_sql(ty, out)
                }
                Type::TEXT_ARRAY | Type::VARCHAR_ARRAY | Type::BPCHAR_ARRAY => {
                    let v: Vec<String> = items.iter().map(|x| x.to_string()).collect();
                    v.to_sql(ty, out)
                }
                _ => Err(bad(ty, "a list of integers")),
            },
            P::FloatArr(items) => match *ty {
                Type::FLOAT8_ARRAY => items.to_sql(ty, out),
                Type::FLOAT4_ARRAY => items.iter().map(|x| *x as f32).collect::<Vec<f32>>().to_sql(ty, out),
                Type::NUMERIC_ARRAY => {
                    let v: Result<Vec<rust_decimal::Decimal>, _> = items.iter().map(|x| rust_decimal::Decimal::try_from(*x)).collect();
                    v?.to_sql(ty, out)
                }
                _ => Err(bad(ty, "a list of numbers")),
            },
        }
    }

    fn accepts(_ty: &Type) -> bool {
        true
    }

    to_sql_checked!();
}

/// The text PostgreSQL writes for a jsonb value: object keys by length then bytes (the last of
/// repeated keys kept), ", " and ": " separators.
pub fn jsonb_text(v: &Value) -> String {
    match v {
        Value::Object(m) => {
            let mut keys: Vec<&String> = m.keys().collect();
            keys.sort_by(|a, b| a.len().cmp(&b.len()).then(a.as_bytes().cmp(b.as_bytes())));
            let items: Vec<String> = keys.iter().map(|k| format!("{}: {}", serde_json::to_string(k).unwrap_or_default(), jsonb_text(&m[*k]))).collect();
            format!("{{{}}}", items.join(", "))
        }
        Value::Array(a) => format!("[{}]", a.iter().map(jsonb_text).collect::<Vec<_>>().join(", ")),
        other => serde_json::to_string(other).unwrap_or_default(),
    }
}

/// psycopg placeholders to PostgreSQL's: `%s` -> `$1, $2...`, `%%` -> `%` (a lone `%` stays).
pub fn placeholders(sql: &str) -> String {
    typed(sql, &[])
}

/// The cast psycopg's own type gives a parameter: Python ints go as int2 / int4 / int8 by size,
/// floats as float8, booleans as bool; strings, lists and None go untyped (PostgreSQL infers them).
fn psycopg_cast(p: Option<&P>) -> &'static str {
    match p {
        Some(P::Int(v)) if i16::try_from(*v).is_ok() => "::int2",
        Some(P::Int(v)) if i32::try_from(*v).is_ok() => "::int4",
        Some(P::Int(_)) => "::int8",
        Some(P::Float(_)) => "::float8",
        Some(P::Bool(_)) => "::bool",
        _ => "",
    }
}

/// placeholders() with each `$n` typed as psycopg would send its parameter.
pub fn typed(sql: &str, params: &[P]) -> String {
    let mut out = String::with_capacity(sql.len() + 16);
    let mut chars = sql.chars().peekable();
    let mut n = 0;
    while let Some(c) = chars.next() {
        if c == '%' {
            match chars.peek() {
                Some('s') => {
                    chars.next();
                    n += 1;
                    out.push('$');
                    out.push_str(&n.to_string());
                    out.push_str(psycopg_cast(params.get(n - 1)));
                    continue;
                }
                Some('%') => {
                    chars.next();
                    out.push('%');
                    continue;
                }
                _ => {}
            }
        }
        out.push(c);
    }
    out
}

/// psycopg's named placeholders: every `%(name)s` becomes a `%s` with its value, occurrence by
/// occurrence (as psycopg sends them, so PostgreSQL infers each one's type on its own).
/// `let (sql, p) = named(SQL, &[("ref", P::from(ref_id)), ("year", P::Int(year))]);`
pub fn named(sql: &str, values: &[(&str, P)]) -> (String, Vec<P>) {
    let mut out = String::with_capacity(sql.len());
    let mut params = vec![];
    let mut rest = sql;
    while let Some(i) = rest.find('%') {
        out.push_str(&rest[..i]);
        let tail = &rest[i..];
        if tail.starts_with("%%") {
            out.push_str("%%");
            rest = &tail[2..];
        } else if tail.starts_with("%(")
            && let Some(end) = tail.find(")s")
        {
            let name = &tail[2..end];
            let v = values.iter().find(|(k, _)| *k == name).map(|(_, v)| v.clone()).unwrap_or_else(|| panic!("no value for %({name})s"));
            out.push_str("%s");
            params.push(v);
            rest = &tail[end + 2..];
        } else {
            out.push('%');
            rest = &tail[1..];
        }
    }
    out.push_str(rest);
    (out, params)
}

fn as_json_rows(sql: &str, params: &[P]) -> String {
    format!("WITH _r AS ({}) SELECT to_json(_r)::text FROM _r", typed(sql, params))
}

fn refs(params: &[P]) -> Vec<&(dyn ToSql + Sync)> {
    params.iter().map(|p| p as &(dyn ToSql + Sync)).collect()
}

/// PostgreSQL writes timestamps with the trailing zeros of the microseconds trimmed (.12553);
/// Python's isoformat keeps six digits (.125530): the same text as the Python services.
fn pad_micros(s: &str) -> Option<String> {
    let dot = s.find('.')?;
    if s.as_bytes().get(10) != Some(&b'T') || dot < 19 {
        return None;
    }
    let digits = s[dot + 1..].chars().take_while(|c| c.is_ascii_digit()).count();
    (digits < 6 && digits > 0).then(|| format!("{}{}{}", &s[..dot + 1 + digits], "0".repeat(6 - digits), &s[dot + 1 + digits..]))
}

fn as_floats(v: &mut Value) {
    match v {
        Value::Number(n) if !n.is_f64() => {
            if let Some(f) = n.as_f64().and_then(serde_json::Number::from_f64) {
                *n = f;
            }
        }
        Value::Array(a) => a.iter_mut().for_each(as_floats),
        _ => {}
    }
}

/// Rows of a SELECT (or of DML ... RETURNING) as JSON objects, on any client or transaction.
pub async fn all_on<C: GenericClient>(c: &C, sql: &str, params: &[P]) -> DbResult<Vec<Row>> {
    // the statement's own column types: which columns hold timestamps
    let inner = c.prepare_cached(&typed(sql, params)).await?;
    let stamps: Vec<String> = inner
        .columns()
        .iter()
        .filter(|col| matches!(*col.type_(), Type::TIMESTAMP | Type::TIMESTAMPTZ))
        .map(|col| col.name().to_string())
        .collect();
    // float columns stay floats (Python writes 5.0; PostgreSQL's JSON writes 5)
    let floats: Vec<String> = inner
        .columns()
        .iter()
        .filter(|col| matches!(*col.type_(), Type::FLOAT4 | Type::FLOAT8 | Type::FLOAT4_ARRAY | Type::FLOAT8_ARRAY))
        .map(|col| col.name().to_string())
        .collect();
    let stmt = c.prepare_cached(&as_json_rows(sql, params)).await?;
    let rows = c.query(&stmt, &refs(params)).await?;
    rows.iter()
        .map(|r| {
            let text: &str = r.get(0);
            let mut row = serde_json::from_str::<Row>(text)?;
            for name in &floats {
                if let Some(v) = row.get_mut(name) {
                    as_floats(v);
                }
            }
            for name in &stamps {
                if let Some(Value::String(v)) = row.get_mut(name)
                    && let Some(padded) = pad_micros(v)
                {
                    *v = padded;
                }
            }
            Ok(row)
        })
        .collect()
}

pub async fn one_on<C: GenericClient>(c: &C, sql: &str, params: &[P]) -> DbResult<Option<Row>> {
    Ok(all_on(c, sql, params).await?.into_iter().next())
}

/// A statement's affected row count.
pub async fn execute_on<C: GenericClient>(c: &C, sql: &str, params: &[P]) -> DbResult<u64> {
    let stmt = c.prepare_cached(&typed(sql, params)).await?;
    Ok(c.execute(&stmt, &refs(params)).await?)
}

#[derive(Clone)]
pub struct Db {
    pool: Pool,
}

impl Db {
    pub fn connect(settings: &Settings, app_name: &str, max_size: usize) -> anyhow::Result<Db> {
        let mut cfg = settings.pg_config()?;
        cfg.application_name(app_name);
        // a query running longer is cancelled (DB_STATEMENT_TIMEOUT seconds, 0 = no limit): a few stuck
        // queries must not hold every connection; maintenance that needs longer lifts it (`unlimited`)
        let timeout = settings.get_or("DB_STATEMENT_TIMEOUT", 300u64);
        cfg.options(&format!("-c statement_timeout={}", timeout * 1000));
        let mgr = Manager::from_config(cfg, NoTls, ManagerConfig { recycling_method: RecyclingMethod::Fast });
        // a request waits at most 30 s for a free connection, then fails instead of hanging
        let pool = Pool::builder(mgr)
            .max_size(max_size.max(1))
            .runtime(deadpool_postgres::Runtime::Tokio1)
            .wait_timeout(Some(std::time::Duration::from_secs(30)))
            .build()?;
        Ok(Db { pool })
    }

    pub async fn client(&self) -> DbResult<deadpool_postgres::Client> {
        Ok(self.pool.get().await?)
    }

    /// One statement without the statement timeout (long maintenance, e.g. a materialized view refresh).
    pub async fn execute_unlimited(&self, sql: &str, params: &[P]) -> DbResult<u64> {
        let client = self.client().await?;
        client.batch_execute("SET statement_timeout = 0").await?;
        let out = execute_on(&client, sql, params).await;
        // the connection goes back to the pool: give it its limit again
        client.batch_execute("RESET statement_timeout").await?;
        out
    }

    pub async fn all(&self, sql: &str, params: &[P]) -> DbResult<Vec<Row>> {
        all_on(&self.client().await?, sql, params).await
    }

    pub async fn one(&self, sql: &str, params: &[P]) -> DbResult<Option<Row>> {
        one_on(&self.client().await?, sql, params).await
    }

    pub async fn execute(&self, sql: &str, params: &[P]) -> DbResult<u64> {
        execute_on(&self.client().await?, sql, params).await
    }

    /// The first column of the first row, as JSON (Null when there is no row).
    pub async fn scalar(&self, sql: &str, params: &[P]) -> DbResult<Value> {
        Ok(self.one(sql, params).await?.and_then(|r| r.into_iter().next().map(|(_, v)| v)).unwrap_or(Value::Null))
    }

    pub async fn ping(&self) -> bool {
        matches!(self.scalar("SELECT 1 AS ok", &[]).await, Ok(Value::Number(n)) if n.as_i64() == Some(1))
    }
}

#[cfg(test)]
mod tests {
    use super::placeholders;

    #[test]
    fn typed_like_psycopg() {
        use super::P;
        let sql = "a = %s AND b = %s AND c = %s AND d = %s AND e = %s";
        let p = [P::Int(5), P::Int(70000), P::Float(1.5), P::Text("x".into()), P::Int(1 << 40)];
        assert_eq!(super::typed(sql, &p), "a = $1::int2 AND b = $2::int4 AND c = $3::float8 AND d = $4 AND e = $5::int8");
    }

    #[test]
    fn named_params() {
        let (sql, p) = super::named("a = %(x)s AND b LIKE 'q%%' AND c = %(x)s OR d = %s", &[("x", super::P::Int(1))]);
        assert_eq!(sql, "a = %s AND b LIKE 'q%%' AND c = %s OR d = %s");
        assert_eq!(p.len(), 2);
    }

    #[test]
    fn pads_microseconds() {
        assert_eq!(super::pad_micros("2026-11-25T19:52:42.12553-05:00").unwrap(), "2026-11-25T19:52:42.125530-05:00");
        assert_eq!(super::pad_micros("2026-11-25T19:52:42.1"), Some("2026-11-25T19:52:42.100000".into()));
        assert!(super::pad_micros("2026-11-25T19:52:42-05:00").is_none());
        assert!(super::pad_micros("2026-11-25T19:52:42.125530").is_none());
    }

    #[test]
    fn converts_psycopg_placeholders() {
        assert_eq!(placeholders("a = %s AND b LIKE 'x%%' OR c = %s"), "a = $1 AND b LIKE 'x%' OR c = $2");
        assert_eq!(placeholders("100 % 7"), "100 % 7");
    }
}
