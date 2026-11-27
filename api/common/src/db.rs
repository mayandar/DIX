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

#[derive(Debug)]
pub struct DbError(pub String);

impl std::fmt::Display for DbError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl StdError for DbError {}

impl From<tokio_postgres::Error> for DbError {
    fn from(e: tokio_postgres::Error) -> Self {
        match e.as_db_error() {
            Some(db) => DbError(db.message().to_string()),
            None => DbError(e.to_string()),
        }
    }
}
impl From<deadpool_postgres::PoolError> for DbError {
    fn from(e: deadpool_postgres::PoolError) -> Self {
        DbError(format!("database unavailable: {e}"))
    }
}
impl From<serde_json::Error> for DbError {
    fn from(e: serde_json::Error) -> Self {
        DbError(format!("row decoding: {e}"))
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
    IntArr(Vec<i64>),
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
                Type::JSON | Type::JSONB => v.to_sql(ty, out),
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
                    v.to_sql(&Type::TEXT_ARRAY, out)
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
                    v.to_sql(&Type::TEXT_ARRAY, out)
                }
                _ => Err(bad(ty, "a list of integers")),
            },
        }
    }

    fn accepts(_ty: &Type) -> bool {
        true
    }

    to_sql_checked!();
}

/// psycopg placeholders to PostgreSQL's: `%s` -> `$1, $2...`, `%%` -> `%` (a lone `%` stays).
pub fn placeholders(sql: &str) -> String {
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

fn as_json_rows(sql: &str) -> String {
    format!("WITH _r AS ({}) SELECT to_json(_r)::text FROM _r", placeholders(sql))
}

fn refs(params: &[P]) -> Vec<&(dyn ToSql + Sync)> {
    params.iter().map(|p| p as &(dyn ToSql + Sync)).collect()
}

/// Rows of a SELECT (or of DML ... RETURNING) as JSON objects, on any client or transaction.
pub async fn all_on<C: GenericClient>(c: &C, sql: &str, params: &[P]) -> DbResult<Vec<Row>> {
    let stmt = c.prepare_cached(&as_json_rows(sql)).await?;
    let rows = c.query(&stmt, &refs(params)).await?;
    rows.iter()
        .map(|r| {
            let text: &str = r.get(0);
            Ok(serde_json::from_str::<Row>(text)?)
        })
        .collect()
}

pub async fn one_on<C: GenericClient>(c: &C, sql: &str, params: &[P]) -> DbResult<Option<Row>> {
    Ok(all_on(c, sql, params).await?.into_iter().next())
}

/// A statement's affected row count.
pub async fn execute_on<C: GenericClient>(c: &C, sql: &str, params: &[P]) -> DbResult<u64> {
    let stmt = c.prepare_cached(&placeholders(sql)).await?;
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
        let mgr = Manager::from_config(cfg, NoTls, ManagerConfig { recycling_method: RecyclingMethod::Fast });
        let pool = Pool::builder(mgr).max_size(max_size.max(1)).build()?;
        Ok(Db { pool })
    }

    pub async fn client(&self) -> DbResult<deadpool_postgres::Client> {
        Ok(self.pool.get().await?)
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
    fn converts_psycopg_placeholders() {
        assert_eq!(placeholders("a = %s AND b LIKE 'x%%' OR c = %s"), "a = $1 AND b LIKE 'x%' OR c = $2");
        assert_eq!(placeholders("100 % 7"), "100 % 7");
    }
}
