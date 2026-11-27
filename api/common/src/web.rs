// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: HTTP errors and request validation with the answers clients of the Python services
// know: errors are {"detail": "..."} with the status code, and invalid parameters are 422 with
// FastAPI's list of problems ({"type", "loc", "msg", "input", "ctx"}), all reported at once.

use axum::Json;
use axum::extract::FromRequestParts;
use axum::http::StatusCode;
use axum::http::request::Parts;
use axum::response::{IntoResponse, Response};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::db::DbError;

#[derive(Debug)]
pub struct ApiError {
    pub status: StatusCode,
    pub detail: Value,
}

pub type ApiResult<T = Value> = Result<T, ApiError>;

impl ApiError {
    pub fn new(status: StatusCode, detail: impl Into<String>) -> Self {
        ApiError { status, detail: Value::String(detail.into()) }
    }
    /// An error whose detail is an object, e.g. {"error": ..., "geo_ids": [...]}.
    pub fn with(status: StatusCode, detail: Value) -> Self {
        ApiError { status, detail }
    }
    pub fn bad_request(detail: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, detail)
    }
    pub fn not_found(detail: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, detail)
    }
    pub fn forbidden(detail: impl Into<String>) -> Self {
        Self::new(StatusCode::FORBIDDEN, detail)
    }
    pub fn conflict(detail: impl Into<String>) -> Self {
        Self::new(StatusCode::CONFLICT, detail)
    }
    pub fn unavailable(detail: impl Into<String>) -> Self {
        Self::new(StatusCode::SERVICE_UNAVAILABLE, detail)
    }
    pub fn unprocessable(errors: Vec<Value>) -> Self {
        ApiError { status: StatusCode::UNPROCESSABLE_ENTITY, detail: Value::Array(errors) }
    }
    pub fn internal() -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error")
    }
}

impl From<DbError> for ApiError {
    fn from(e: DbError) -> Self {
        tracing::error!("database error: {e}");
        ApiError::internal()
    }
}

impl From<anyhow::Error> for ApiError {
    fn from(e: anyhow::Error) -> Self {
        tracing::error!("error: {e:#}");
        ApiError::internal()
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        if self.status == StatusCode::INTERNAL_SERVER_ERROR {
            return (self.status, "Internal Server Error").into_response();
        }
        (self.status, Json(json!({ "detail": self.detail }))).into_response()
    }
}

/// A database error caused by the input (e.g. invalid GeoJSON) answered as 400 with its first line.
pub fn invalid_input(prefix: &str, e: DbError) -> ApiError {
    let first = e.0.lines().next().unwrap_or_default().to_string();
    ApiError::bad_request(format!("{prefix}: {first}"))
}

fn problem(kind: &str, loc: &[&str], msg: String, input: Value, ctx: Option<Value>) -> Value {
    let mut v = json!({ "type": kind, "loc": loc, "msg": msg, "input": input });
    if let Some(c) = ctx {
        v["ctx"] = c;
    }
    v
}

fn num_text(v: f64) -> String {
    if v.fract() == 0.0 { format!("{}", v as i64) } else { v.to_string() }
}

/// Query string parameters, validated like FastAPI's Query(...) declarations:
/// read them all, then `finish()` to answer 422 with every problem found.
pub struct Q {
    pairs: Vec<(String, String)>,
    errors: Vec<Value>,
}

impl<S: Send + Sync> FromRequestParts<S> for Q {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, Self::Rejection> {
        Ok(Q::parse(parts.uri.query().unwrap_or("")))
    }
}

impl Q {
    pub fn parse(query: &str) -> Q {
        Q { pairs: form_urlencoded::parse(query.as_bytes()).into_owned().collect(), errors: vec![] }
    }

    /// The parameter's value (the last one when repeated, as Starlette does).
    pub fn raw(&self, key: &str) -> Option<&str> {
        self.pairs.iter().rev().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
    }

    /// Every value of a repeated parameter.
    pub fn all(&self, key: &str) -> Vec<String> {
        self.pairs.iter().filter(|(k, _)| k == key).map(|(_, v)| v.clone()).collect()
    }

    pub fn pairs(&self) -> &[(String, String)] {
        &self.pairs
    }

    fn missing(&mut self, key: &str) {
        self.errors.push(problem("missing", &["query", key], "Field required".into(), Value::Null, None));
    }

    pub fn opt_str(&mut self, key: &str) -> Option<String> {
        self.raw(key).map(str::to_string)
    }

    pub fn str_req(&mut self, key: &str, min_length: usize) -> String {
        match self.raw(key).map(str::to_string) {
            None => {
                self.missing(key);
                String::new()
            }
            Some(v) if v.chars().count() < min_length => {
                let s = if min_length == 1 { "" } else { "s" };
                self.errors.push(problem(
                    "string_too_short",
                    &["query", key],
                    format!("String should have at least {min_length} character{s}"),
                    Value::String(v.clone()),
                    Some(json!({ "min_length": min_length })),
                ));
                v
            }
            Some(v) => v,
        }
    }

    pub fn str_or(&mut self, key: &str, default: &str) -> String {
        self.raw(key).unwrap_or(default).to_string()
    }

    fn bounds(&mut self, key: &str, raw: &str, v: f64, ge: Option<f64>, le: Option<f64>, gt: Option<f64>) {
        if let Some(g) = ge
            && v < g
        {
            self.errors.push(problem(
                "greater_than_equal",
                &["query", key],
                format!("Input should be greater than or equal to {}", num_text(g)),
                Value::String(raw.into()),
                Some(json!({ "ge": g })),
            ));
        }
        if let Some(g) = gt
            && v <= g
        {
            self.errors.push(problem(
                "greater_than",
                &["query", key],
                format!("Input should be greater than {}", num_text(g)),
                Value::String(raw.into()),
                Some(json!({ "gt": g })),
            ));
        }
        if let Some(l) = le
            && v > l
        {
            self.errors.push(problem(
                "less_than_equal",
                &["query", key],
                format!("Input should be less than or equal to {}", num_text(l)),
                Value::String(raw.into()),
                Some(json!({ "le": l })),
            ));
        }
    }

    pub fn opt_int_in(&mut self, key: &str, ge: Option<i64>, le: Option<i64>) -> Option<i64> {
        let raw = self.raw(key)?.to_string();
        match raw.trim().parse::<i64>() {
            Ok(v) => {
                self.bounds(key, &raw, v as f64, ge.map(|x| x as f64), le.map(|x| x as f64), None);
                Some(v)
            }
            Err(_) => {
                self.errors.push(problem(
                    "int_parsing",
                    &["query", key],
                    "Input should be a valid integer, unable to parse string as an integer".into(),
                    Value::String(raw),
                    None,
                ));
                None
            }
        }
    }

    pub fn opt_int(&mut self, key: &str) -> Option<i64> {
        self.opt_int_in(key, None, None)
    }

    pub fn int(&mut self, key: &str, default: i64, ge: Option<i64>, le: Option<i64>) -> i64 {
        self.opt_int_in(key, ge, le).unwrap_or(default)
    }

    pub fn int_req(&mut self, key: &str, ge: Option<i64>, le: Option<i64>) -> i64 {
        if self.raw(key).is_none() {
            self.missing(key);
            return 0;
        }
        self.opt_int_in(key, ge, le).unwrap_or(0)
    }

    pub fn opt_float_in(&mut self, key: &str, ge: Option<f64>, le: Option<f64>, gt: Option<f64>) -> Option<f64> {
        let raw = self.raw(key)?.to_string();
        match raw.trim().parse::<f64>() {
            Ok(v) if v.is_finite() => {
                self.bounds(key, &raw, v, ge, le, gt);
                Some(v)
            }
            _ => {
                self.errors.push(problem(
                    "float_parsing",
                    &["query", key],
                    "Input should be a valid number, unable to parse string as a number".into(),
                    Value::String(raw),
                    None,
                ));
                None
            }
        }
    }

    pub fn opt_float(&mut self, key: &str) -> Option<f64> {
        self.opt_float_in(key, None, None, None)
    }

    pub fn float(&mut self, key: &str, default: f64, ge: Option<f64>, le: Option<f64>) -> f64 {
        self.opt_float_in(key, ge, le, None).unwrap_or(default)
    }

    pub fn float_req(&mut self, key: &str) -> f64 {
        if self.raw(key).is_none() {
            self.missing(key);
            return 0.0;
        }
        self.opt_float(key).unwrap_or(0.0)
    }

    pub fn opt_bool(&mut self, key: &str) -> Option<bool> {
        let raw = self.raw(key)?.to_string();
        match raw.trim().to_lowercase().as_str() {
            "1" | "true" | "t" | "yes" | "y" | "on" => Some(true),
            "0" | "false" | "f" | "no" | "n" | "off" => Some(false),
            _ => {
                self.errors.push(problem(
                    "bool_parsing",
                    &["query", key],
                    "Input should be a valid boolean, unable to interpret input".into(),
                    Value::String(raw),
                    None,
                ));
                None
            }
        }
    }

    pub fn bool(&mut self, key: &str, default: bool) -> bool {
        self.opt_bool(key).unwrap_or(default)
    }

    /// One of a fixed set of values (a Literal[...] parameter).
    pub fn choice(&mut self, key: &str, default: &str, allowed: &[&str]) -> String {
        let v = self.str_or(key, default);
        if !allowed.contains(&v.as_str()) {
            let expected = match allowed.len() {
                1 => format!("'{}'", allowed[0]),
                n => format!(
                    "{} or '{}'",
                    allowed[..n - 1].iter().map(|a| format!("'{a}'")).collect::<Vec<_>>().join(", "),
                    allowed[n - 1]
                ),
            };
            self.errors.push(problem(
                "literal_error",
                &["query", key],
                format!("Input should be {expected}"),
                Value::String(v.clone()),
                Some(json!({ "expected": expected })),
            ));
        }
        v
    }

    /// Add a problem found by the handler itself (it is reported with the others).
    pub fn push_error(&mut self, error: Value) {
        self.errors.push(error);
    }

    pub fn finish(&mut self) -> ApiResult<()> {
        if self.errors.is_empty() { Ok(()) } else { Err(ApiError::unprocessable(std::mem::take(&mut self.errors))) }
    }
}

/// An integer path parameter, or FastAPI's 422.
pub fn path_int(name: &str, raw: &str) -> ApiResult<i64> {
    raw.trim().parse::<i64>().map_err(|_| {
        ApiError::unprocessable(vec![problem(
            "int_parsing",
            &["path", name],
            "Input should be a valid integer, unable to parse string as an integer".into(),
            Value::String(raw.into()),
            None,
        )])
    })
}

/// A JSON body decoded into T, or 422 like FastAPI (invalid JSON or fields that do not fit).
pub fn body<T: DeserializeOwned>(bytes: &[u8]) -> ApiResult<T> {
    let value: Value = serde_json::from_slice(bytes).map_err(|e| {
        ApiError::unprocessable(vec![problem(
            "json_invalid",
            &["body", &e.column().to_string()],
            "JSON decode error".into(),
            json!({}),
            Some(json!({ "error": e.to_string() })),
        )])
    })?;
    if value.is_null() {
        return Err(ApiError::unprocessable(vec![problem(
            "missing",
            &["body"],
            "Field required".into(),
            Value::Null,
            None,
        )]));
    }
    serde_json::from_value(value.clone()).map_err(|e| {
        ApiError::unprocessable(vec![problem("value_error", &["body"], e.to_string(), value, None)])
    })
}

/// A JSON answer of any serializable value.
pub fn ok<T: serde::Serialize>(v: T) -> ApiResult<Response> {
    Ok(Json(v).into_response())
}
