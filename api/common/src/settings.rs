// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Settings shared by every dix service, read like the Python CommonSettings: the
// process environment wins over a .env file in the working directory, keys are case-insensitive.
// The installation name "<DIX_INSTANCE>-dix" (default my-dix) names the database when DB_NAME is
// empty, the MCP servers (<instance>-dix-<service>) and the JWT issuer.

use std::collections::HashMap;
use std::str::FromStr;

#[derive(Clone, Debug)]
pub struct Settings {
    vars: HashMap<String, String>,
    pub dix_instance: String,
    pub database_url: Option<String>,
    pub db_host: String,
    pub db_port: u16,
    pub db_name: String,
    pub db_user: String,
    pub db_pass: String,
    pub db_pool_min: usize,
    pub db_pool_max: usize,
    pub default_reg_id: String,
    pub auth_mode: AuthMode,
    pub jwt_secret: String,
    pub jwt_issuer: String,
    pub mcp_max_chars: usize,
    pub mcp_cache_seconds: u64,
    pub cors_origins: String,
    pub host: String,
    pub log_level: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuthMode {
    Off,
    On,
    Public,
}

impl AuthMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            AuthMode::Off => "off",
            AuthMode::On => "on",
            AuthMode::Public => "public",
        }
    }
}

impl Settings {
    /// Reads .env (if present) and the environment.
    pub fn load() -> Self {
        let mut vars: HashMap<String, String> = HashMap::new();
        if let Ok(iter) = dotenvy::from_filename_iter(".env") {
            for (k, v) in iter.flatten() {
                vars.insert(k.to_uppercase(), v);
            }
        }
        for (k, v) in std::env::vars() {
            vars.insert(k.to_uppercase(), v);
        }
        Self::from_vars(vars)
    }

    pub fn from_vars(vars: HashMap<String, String>) -> Self {
        let get = |k: &str| vars.get(k).cloned().filter(|v| !v.is_empty());
        let dix_instance = get("DIX_INSTANCE").unwrap_or_else(|| "my".into());
        let install = format!("{dix_instance}-dix");
        let auth_mode = match get("AUTH_MODE").as_deref().map(str::to_lowercase).as_deref() {
            Some("on") => AuthMode::On,
            Some("public") => AuthMode::Public,
            _ => AuthMode::Off,
        };
        fn num<T: FromStr>(v: Option<String>, d: T) -> T {
            v.and_then(|s| s.trim().parse().ok()).unwrap_or(d)
        }
        Settings {
            database_url: get("DATABASE_URL"),
            db_host: get("DB_HOST").unwrap_or_else(|| "localhost".into()),
            db_port: num(get("DB_PORT"), 5432),
            db_name: get("DB_NAME").unwrap_or_else(|| install.clone()),
            db_user: get("DB_USER").unwrap_or_else(|| "postgres".into()),
            db_pass: get("DB_PASS").unwrap_or_else(|| "postgres".into()),
            db_pool_min: num(get("DB_POOL_MIN"), 1),
            db_pool_max: num(get("DB_POOL_MAX"), 10),
            default_reg_id: get("DEFAULT_REG_ID").unwrap_or_else(|| "COL".into()),
            auth_mode,
            jwt_secret: get("JWT_SECRET").unwrap_or_else(|| "change-me-in-.env".into()),
            jwt_issuer: get("JWT_ISSUER").unwrap_or_else(|| install.clone()),
            mcp_max_chars: num(get("MCP_MAX_CHARS"), 40_000),
            mcp_cache_seconds: num(get("MCP_CACHE_SECONDS"), 60),
            cors_origins: get("CORS_ORIGINS").unwrap_or_else(|| "*".into()),
            host: get("HOST").unwrap_or_else(|| "0.0.0.0".into()),
            log_level: get("LOG_LEVEL").unwrap_or_else(|| "info".into()),
            dix_instance,
            vars,
        }
    }

    /// "<instance>-dix", e.g. my-dix.
    pub fn install_name(&self) -> String {
        format!("{}-dix", self.dix_instance)
    }

    /// Any other setting (service ports, peer URLs, ...); empty counts as unset.
    pub fn get(&self, key: &str) -> Option<String> {
        self.vars.get(&key.to_uppercase()).cloned().filter(|v| !v.is_empty())
    }

    /// A setting as written, empty included (an empty value can mean "disabled").
    pub fn raw(&self, key: &str) -> Option<String> {
        self.vars.get(&key.to_uppercase()).cloned()
    }

    pub fn get_or<T: FromStr>(&self, key: &str, default: T) -> T {
        self.get(key).and_then(|v| v.trim().parse().ok()).unwrap_or(default)
    }

    pub fn cors_list(&self) -> Vec<String> {
        self.cors_origins.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect()
    }

    /// tokio-postgres config for DATABASE_URL or the DB_* fields.
    pub fn pg_config(&self) -> anyhow::Result<tokio_postgres::Config> {
        if let Some(url) = &self.database_url {
            return Ok(url.parse()?);
        }
        let mut c = tokio_postgres::Config::new();
        c.host(&self.db_host).port(self.db_port).dbname(&self.db_name).user(&self.db_user).password(&self.db_pass);
        Ok(c)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn instance_names_database_and_issuer() {
        let s = Settings::from_vars(HashMap::new());
        assert_eq!(s.db_name, "my-dix");
        assert_eq!(s.jwt_issuer, "my-dix");
        let s = Settings::from_vars(HashMap::from([("DIX_INSTANCE".into(), "osso".into())]));
        assert_eq!(s.install_name(), "osso-dix");
        assert_eq!(s.db_name, "osso-dix");
    }
}
