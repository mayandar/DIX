// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: dix-common - what every dix API service shares: settings, the PostgreSQL pool and
// query helpers, built-in token auth, the MCP server, OGC API Features with CQL2-text filters,
// request validation and the service app factory.

pub mod app;
pub mod auth;
pub mod cql;
pub mod db;
pub mod i18n;
pub mod jsonx;
pub mod mcp;
pub mod ogc;
pub mod schema;
pub mod settings;
pub mod sql;
pub mod web;

pub use db::{Db, P, Row};
pub use web::{ApiError, ApiResult, Q};
