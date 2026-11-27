// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Translated catalogue names (migration 017): a per-language id -> name lookup, cached
// for a few minutes, that services use to answer ?lang=xx with the stored name as the fallback.
// English (or no lang) is the stored name itself.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{Map, Value};

use crate::db::{Db, DbResult, P};

pub const DEFAULT_LANG: &str = "en";
const CACHE: Duration = Duration::from_secs(300);

/// 'es', 'ES', 'es-CO' -> the language to look up; None for English, missing or malformed.
pub fn normalize_lang(lang: Option<&str>) -> Option<String> {
    let l = lang?.trim();
    if l.is_empty() {
        return None;
    }
    let l = if l.chars().count() > 2 {
        let head: String = l.chars().take(2).collect::<String>().to_lowercase();
        format!("{head}{}", l.chars().skip(2).collect::<String>())
    } else {
        l.to_lowercase()
    };
    // ^[a-z]{2,3}(-[A-Za-z0-9]+)?$
    let (base, region) = match l.split_once('-') {
        Some((b, r)) => (b, Some(r)),
        None => (l.as_str(), None),
    };
    let base_ok = (2..=3).contains(&base.len()) && base.chars().all(|c| c.is_ascii_lowercase());
    let region_ok = region.is_none_or(|r| !r.is_empty() && r.chars().all(|c| c.is_ascii_alphanumeric()));
    if !base_ok || !region_ok || base == DEFAULT_LANG {
        return None;
    }
    Some(l)
}

/// id -> translated name for one catalogue. `sql` selects (id, name) with one %s for the language.
pub struct Names {
    sql: &'static str,
    cache: Mutex<HashMap<String, (Instant, HashMap<String, String>)>>,
}

impl Names {
    pub fn new(sql: &'static str) -> Names {
        Names { sql, cache: Mutex::new(HashMap::new()) }
    }

    pub async fn get(&self, db: &Db, lang: Option<&str>) -> DbResult<HashMap<String, String>> {
        let Some(lang) = normalize_lang(lang) else { return Ok(HashMap::new()) };
        if let Some((at, names)) = self.cache.lock().unwrap().get(&lang)
            && at.elapsed() < CACHE
        {
            return Ok(names.clone());
        }
        let mut names = self.load(db, &lang).await?;
        if names.is_empty()
            && let Some((base, _)) = lang.split_once('-')
        {
            names = self.load(db, base).await?; // es-CO falls back to es
        }
        self.cache.lock().unwrap().insert(lang, (Instant::now(), names.clone()));
        Ok(names)
    }

    async fn load(&self, db: &Db, lang: &str) -> DbResult<HashMap<String, String>> {
        Ok(db
            .all(self.sql, &[P::from(lang)])
            .await?
            .into_iter()
            .filter_map(|r| Some((r.get("id")?.as_str()?.to_string(), r.get("name")?.as_str()?.to_string())))
            .collect())
    }

    pub fn clear(&self) {
        self.cache.lock().unwrap().clear();
    }
}

/// Calls f on every object inside a value (lists, nested objects).
pub fn walk(v: &mut Value, f: &mut dyn FnMut(&mut Map<String, Value>)) {
    match v {
        Value::Object(m) => {
            f(m);
            for x in m.values_mut() {
                if x.is_object() || x.is_array() {
                    walk(x, f);
                }
            }
        }
        Value::Array(a) => {
            for x in a {
                walk(x, f);
            }
        }
        _ => {}
    }
}

/// Python i18n.apply: in a list of rows, row[name_key] = the translation of row[id_key] (when there is one).
pub fn apply(rows: &mut [crate::db::Row], names: &HashMap<String, String>, id_key: &str, name_key: &str) {
    for r in rows {
        if let Some(n) = r.get(id_key).and_then(Value::as_str).and_then(|id| names.get(id)).filter(|n| !n.is_empty()) {
            r.insert(name_key.to_string(), Value::String(n.clone()));
        }
    }
}

/// Every object of `v` holding both keys gets the translation of its id as its name
/// (translate_refs and similar walks over a whole response).
pub fn walk_names(v: &mut Value, names: &HashMap<String, String>, id_key: &str, name_key: &str) {
    if names.is_empty() {
        return;
    }
    walk(v, &mut |m| {
        if !m.contains_key(name_key) {
            return;
        }
        if let Some(n) = m.get(id_key).and_then(Value::as_str).and_then(|id| names.get(id)).filter(|n| !n.is_empty()) {
            m.insert(name_key.to_string(), Value::String(n.clone()));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::normalize_lang;

    #[test]
    fn langs() {
        assert_eq!(normalize_lang(Some("ES")).as_deref(), Some("es"));
        assert_eq!(normalize_lang(Some("es-CO")).as_deref(), Some("es-CO"));
        assert_eq!(normalize_lang(Some("en")), None);
        assert_eq!(normalize_lang(Some("e1")), None);
    }
}
