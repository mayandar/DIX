// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Reference SQL (schema ref; geography read from geo). Lists datasets, reads values by
// place and year, resolves DIX_4's "best fit" lookup and aggregates values along the admin hierarchy
// using each reference's aggre_function / disagg_function; writes references and their values (CSV
// import merges by place and years). Sub-yearly values (pentads...) live in ref.ref_series: written by
// the Python loaders, read per place here.

use std::collections::{BTreeSet, HashSet};

use dix_common::db::{Db, DbError, DbResult, P, Row, execute_on, named, one_on};
use dix_common::i18n::{self, Names};
use dix_common::params;
use dix_common::sql::{ancestor_ids, regions_of};
use serde_json::{Map, Value, json};
use unicode_normalization::UnicodeNormalization;

pub fn agg_sql(f: &str) -> Option<&'static str> {
    Some(match f {
        "sum" => "sum(value)",
        "average" | "avg" => "avg(value)",
        "min" => "min(value)",
        "max" => "max(value)",
        "first" => "(array_agg(value ORDER BY geogra_id))[1]",
        "last" => "(array_agg(value ORDER BY geogra_id DESC))[1]",
        _ => return None,
    })
}
/// ref.ref_series periods are sub-yearly (pentads, dekads, months...); none lasts this many days.
const MAX_PERIOD_DAYS: i64 = 400;
/// Disaggregation that copies a parent's value to every child (rates, prices, indices).
const COPY_DOWN: &[&str] = &["equal", "copy", "same"];

// Closed vocabularies (DIX_4 reports.py); "none" is stored as NULL.
pub const REFTYPES: &[&str] = &["economic", "geographic", "vulnerability", "exposure"];
pub const METRICS: &[&str] = &["number", "rate", "percentage", "monetary"];
pub const AGGRE_FUNCTIONS: &[&str] = &["none", "sum", "average", "min", "max", "first", "last"];
pub const DISAGG_FUNCTIONS: &[&str] = &["none", "equal"];

/// Admin level from DIX's lay_id convention: <REG>_country = 0, <REG>_levN = N.
const LEVEL_EXPR: &str = "CASE
    WHEN l.lay_id = l.reg_id || '_country' THEN 0
    WHEN l.lay_id ~ ('^' || l.reg_id || '_lev[0-9]+$') THEN substring(l.lay_id FROM '_lev([0-9]+)$')::int
    END";

const REF_COLUMNS: &str = "r.ref_id, r.name, r.description, r.reftype, r.metric, r.citation, r.status,
    r.aggre_function, r.disagg_function, r.update_frequency, r.parent_id, r.ext_reference, r.options,
    COALESCE((SELECT array_agg(rr.region_id ORDER BY rr.region_id) FROM ref.ref_regions rr WHERE rr.ref_id = r.ref_id), '{}') AS regions";

const REGION_FILTER: &str = "(NOT EXISTS (SELECT 1 FROM ref.ref_regions rr WHERE rr.ref_id = r.ref_id)
    OR EXISTS (SELECT 1 FROM ref.ref_regions rr WHERE rr.ref_id = r.ref_id AND rr.region_id = %s))";

const ITEMS_FROM: &str = "FROM ref.ref_items i
    JOIN geo.layer_data ld ON ld.guuid = i.geogra_id
    JOIN geo.layers l ON l.lay_id = ld.lay_id";

/// Translated names (migration 017): ref.translation, ?lang=xx, the stored name as fallback.
pub static REF_NAMES: std::sync::LazyLock<Names> =
    std::sync::LazyLock::new(|| Names::new("SELECT ref_id AS id, name FROM ref.translation WHERE lang = %s"));

/// Reference names in `lang` wherever a response carries them ({ref_id, name}, nested too).
pub async fn translate_refs(db: &Db, mut v: Value, lang: Option<&str>) -> DbResult<Value> {
    let names = REF_NAMES.get(db, lang).await?;
    i18n::walk_names(&mut v, &names, "ref_id", "name");
    Ok(v)
}

fn s(r: &Row, k: &str) -> Option<String> {
    r.get(k).and_then(Value::as_str).map(str::to_string)
}

fn lower(v: Option<&Value>) -> String {
    v.and_then(Value::as_str).unwrap_or("").to_lowercase()
}

pub async fn list_references(db: &Db, reg_id: &str, reftype: Option<&str>) -> DbResult<Vec<Row>> {
    // one region or several ('COL,ECU'): references of any of them, or of every region
    let filter = REGION_FILTER.replace("rr.region_id = %s", "rr.region_id = ANY(%s)");
    let mut sql = format!("SELECT {REF_COLUMNS} FROM ref.reference r WHERE {filter}");
    let mut p = params![regions_of(reg_id)];
    if let Some(t) = reftype.filter(|t| !t.is_empty()) {
        sql += " AND r.reftype = %s";
        p.push(P::from(t));
    }
    db.all(&(sql + " ORDER BY r.name"), &p).await
}

/// References holding values in the region's admin units, with their coverage there (years, admin
/// levels, value count) - the dashboard's second variable. See the Python docstring for the rules:
/// geo_ids match values at, below (rolled up) or above (copied down) the places; year_from / year_to
/// clip the coverage; geographic references with no value in the period show their nearest year.
pub async fn region_references(db: &Db, reg_id: &str, geo_ids: Option<Vec<String>>, year_from: Option<i64>, year_to: Option<i64>) -> DbResult<Value> {
    let country = db
        .one("SELECT ld.guuid FROM geo.layer_data ld WHERE ld.lay_id = %s || '_country' ORDER BY ld.guuid LIMIT 1", &params![reg_id])
        .await?;
    let mut wh = vec!["l.reg_id = %(reg)s".to_string(), "l.laytype_id = 'admin'".into(), "i.value IS NOT NULL".into()];
    let mut vals: Vec<(&str, P)> = vec![("reg", P::from(reg_id)), ("y0", P::from(year_from)), ("y1", P::from(year_to))];
    let mut period = vec!["TRUE"];
    if year_from.is_some() {
        period.push("COALESCE(i.year_end, i.year_ini) >= %(y0)s");
    }
    if year_to.is_some() {
        period.push("i.year_ini <= %(y1)s");
    }
    let in_period = period.join(" AND ");
    if let Some(gs) = &geo_ids {
        let ids: Vec<String> = gs.iter().filter(|g| !g.is_empty() && g.chars().count() % 5 == 0).cloned().collect();
        let below: Vec<String> = ids.iter().map(|g| format!("{g}_%")).collect();
        let above: BTreeSet<String> = ids.iter().flat_map(|g| ancestor_ids(g)).collect();
        let mut copy: Vec<String> = COPY_DOWN.iter().map(|s| s.to_string()).collect();
        copy.sort();
        vals.push(("at", P::TextArr(ids)));
        vals.push(("below", P::TextArr(below)));
        vals.push(("above", P::TextArr(above.into_iter().collect())));
        vals.push(("copy", P::TextArr(copy)));
        wh.push(
            "(i.geogra_id = ANY(%(at)s)
                OR (i.geogra_id LIKE ANY(%(below)s) AND lower(COALESCE(r.aggre_function, 'none')) <> 'none')
                OR (i.geogra_id = ANY(%(above)s) AND lower(COALESCE(r.disagg_function, '')) = ANY(%(copy)s)))"
                .into(),
        );
    }
    let level = "length(i.geogra_id) / 5 - 1";
    let sql = format!(
        "WITH cov AS (
                SELECT i.ref_id,
                       count(*) FILTER (WHERE {in_period}) AS items_p,
                       min(i.year_ini) FILTER (WHERE {in_period}) AS min_p,
                       max(COALESCE(i.year_end, i.year_ini)) FILTER (WHERE {in_period}) AS max_p,
                       array_agg(DISTINCT {level} ORDER BY {level}) FILTER (WHERE {in_period}) AS levels_p,
                       count(*) AS items_all,
                       array_agg(DISTINCT {level} ORDER BY {level}) AS levels_all,
                       max(COALESCE(i.year_end, i.year_ini)) FILTER (WHERE COALESCE(i.year_end, i.year_ini) < %(y0)s::int) AS before_p,
                       min(i.year_ini) FILTER (WHERE i.year_ini > %(y1)s::int) AS after_p
                {ITEMS_FROM}
                JOIN ref.reference r ON r.ref_id = i.ref_id
                WHERE {}
                GROUP BY i.ref_id),
            near AS (
                SELECT cov.*, CASE WHEN before_p IS NULL THEN after_p WHEN after_p IS NULL THEN before_p
                                   WHEN %(y0)s::int - before_p <= after_p - %(y1)s::int THEN before_p
                                   ELSE after_p END AS nearest
                FROM cov)
            SELECT r.ref_id, r.name, r.description, r.reftype, r.metric, r.aggre_function, r.disagg_function, r.citation,
                   r.parent_id, near.items_p > 0 AS in_period,
                   CASE WHEN near.items_p > 0 THEN near.items_p ELSE near.items_all END AS items,
                   CASE WHEN near.items_p > 0 THEN GREATEST(near.min_p, %(y0)s::int) ELSE near.nearest END AS min_year,
                   CASE WHEN near.items_p > 0 THEN LEAST(near.max_p, %(y1)s::int) ELSE near.nearest END AS max_year,
                   CASE WHEN near.items_p > 0 THEN near.levels_p ELSE near.levels_all END AS levels
            FROM ref.reference r JOIN near ON near.ref_id = r.ref_id
            WHERE (near.items_p > 0 OR (r.reftype = 'geographic' AND near.nearest IS NOT NULL))
              AND {}
            ORDER BY r.reftype NULLS LAST, r.name",
        wh.join(" AND "),
        REGION_FILTER.replace("%s", "%(reg)s")
    );
    let (sql, p) = named(&sql, &vals);
    let mut rows: Vec<Value> = db.all(&sql, &p).await?.into_iter().map(Value::Object).collect();
    let country_id = country.as_ref().and_then(|c| s(c, "guuid"));
    if let Some(cid) = &country_id {
        rows.extend(region_series_references(db, reg_id, cid, geo_ids.as_deref(), year_from, year_to).await?);
    }
    Ok(json!({"reg_id": reg_id, "country_geo_id": country_id, "geo_ids": geo_ids, "year_from": year_from,
              "year_to": year_to, "references": rows}))
}

fn year_of(v: Option<&Value>) -> Option<i64> {
    v.and_then(Value::as_str).and_then(|d| d.get(..4)).and_then(|y| y.parse().ok())
}

/// References with values per period (ref.ref_series) in the region, listed as region_references
/// lists them plus `series: true`, `date_from` / `date_to` and options.time_aggregation.
async fn region_series_references(
    db: &Db,
    reg_id: &str,
    country_geo_id: &str,
    geo_ids: Option<&[String]>,
    year_from: Option<i64>,
    year_to: Option<i64>,
) -> DbResult<Vec<Value>> {
    let mut out = vec![];
    let (sql, p) = named(
        &format!(
            "SELECT r.ref_id, r.name, r.description, r.reftype, r.metric, r.aggre_function, r.disagg_function, r.citation,
                   r.parent_id, r.options->>'time_aggregation' AS time_aggregation
            FROM ref.reference r
            WHERE EXISTS (SELECT 1 FROM ref.ref_series s WHERE s.ref_id = r.ref_id)
              AND {}",
            REGION_FILTER.replace("%s", "%(reg)s")
        ),
        &[("reg", P::from(reg_id))],
    );
    let refs = db.all(&sql, &p).await?;
    let ids: Vec<String> = geo_ids
        .unwrap_or(&[])
        .iter()
        .filter(|g| !g.is_empty() && g.chars().count() % 5 == 0 && g.starts_with(country_geo_id))
        .cloned()
        .collect();
    if geo_ids.is_some() && ids.is_empty() {
        return Ok(out);
    }
    for r in refs {
        let places = if ids.is_empty() { vec![country_geo_id.to_string()] } else { ids.clone() };
        let rolls = !matches!(lower(r.get("aggre_function")).as_str(), "" | "none");
        let ref_id = s(&r, "ref_id").unwrap_or_default();
        // two EXISTS, not one with OR: each is a primary-key range probe (the OR scanned the series)
        let (sql, p) = named(
            "SELECT 1 AS ok FROM unnest(%(ids)s::varchar[]) AS g(id)
               WHERE EXISTS (SELECT 1 FROM ref.ref_series s WHERE s.ref_id = %(ref)s AND s.geogra_id = g.id)
                  OR (%(rolls)s AND EXISTS (SELECT 1 FROM ref.ref_series s WHERE s.ref_id = %(ref)s
                                            AND s.geogra_id > g.id AND s.geogra_id < g.id || 'Z'))
               LIMIT 1",
            &[("ids", P::TextArr(places)), ("ref", P::from(ref_id.as_str())), ("rolls", P::Bool(rolls))],
        );
        if db.one(&sql, &p).await?.is_none() {
            continue;
        }
        let span = db
            .one("SELECT min(date_ini) AS d0, max(date_ini) AS d1 FROM ref.ref_series WHERE ref_id = %s", &params![ref_id.as_str()])
            .await?
            .unwrap_or_default();
        let last = db
            .one(
                "SELECT max(date_ini + days - 1) AS d1, array_agg(DISTINCT length(geogra_id) / 5 - 1) AS levels
               FROM ref.ref_series WHERE ref_id = %s AND date_ini = %s
                 AND geogra_id >= %s AND geogra_id < %s || 'Z'",
                &params![ref_id.as_str(), P::Json(span.get("d1").cloned().unwrap_or(Value::Null)), country_geo_id, country_geo_id],
            )
            .await?
            .unwrap_or_default();
        let mut levels: Vec<i64> = match last.get("levels").and_then(Value::as_array) {
            Some(a) if !a.is_empty() => a.iter().filter_map(Value::as_i64).collect(),
            _ => continue,
        };
        levels.sort();
        let (Some(y0), Some(y1)) = (year_of(span.get("d0")), year_of(last.get("d1"))) else { continue };
        if year_from.is_some_and(|f| y1 < f) || year_to.is_some_and(|t| y0 > t) {
            continue;
        }
        let mut o: Map<String, Value> = r.clone();
        o.insert("series".into(), json!(true));
        o.insert("in_period".into(), json!(true));
        o.insert("items".into(), Value::Null);
        o.insert("min_year".into(), json!(year_from.map(|f| y0.max(f)).unwrap_or(y0)));
        o.insert("max_year".into(), json!(year_to.map(|t| y1.min(t)).unwrap_or(y1)));
        o.insert("date_from".into(), span.get("d0").cloned().unwrap_or(Value::Null));
        o.insert("date_to".into(), last.get("d1").cloned().unwrap_or(Value::Null));
        o.insert("levels".into(), json!(levels));
        out.push(Value::Object(o));
    }
    Ok(out)
}

pub async fn get_reference(db: &Db, ref_id: &str, reg_id: Option<&str>) -> DbResult<Option<Row>> {
    let Some(mut row) = db.one(&format!("SELECT {REF_COLUMNS} FROM ref.reference r WHERE r.ref_id = %s"), &params![ref_id]).await? else {
        return Ok(None);
    };
    let mut sql = format!(
        "SELECT count(*) AS items, min(i.year_ini) AS min_year,
                     max(COALESCE(i.year_end, i.year_ini)) AS max_year,
                     array_agg(DISTINCT length(i.geogra_id) / 5 - 1) AS levels
              {ITEMS_FROM} WHERE i.ref_id = %s"
    );
    let mut p = params![ref_id];
    if let Some(r) = reg_id.filter(|r| !r.is_empty()) {
        sql += " AND l.reg_id = ANY(%s)";
        p.push(P::TextArr(regions_of(r)));
    }
    row.insert("coverage".into(), db.one(&sql, &p).await?.map(Value::Object).unwrap_or(Value::Null));
    let periods = series_coverage(db, ref_id, None).await?;
    if periods.get("values").and_then(Value::as_i64).unwrap_or(0) > 0 {
        row.insert("series_coverage".into(), Value::Object(periods));
    }
    let children = db.all("SELECT ref_id, name FROM ref.reference WHERE parent_id = %s ORDER BY name", &params![ref_id]).await?;
    row.insert("children".into(), json!(children));
    Ok(Some(row))
}

pub async fn items(db: &Db, ref_id: &str, reg_id: &str, year: Option<i64>, geo_id: Option<&str>, level: Option<i64>, limit: i64) -> DbResult<Vec<Row>> {
    let mut wh = vec!["i.ref_id = %s", "l.reg_id = ANY(%s)"];
    let mut p = params![ref_id, regions_of(reg_id)];
    if let Some(y) = year {
        wh.push("%s BETWEEN i.year_ini AND COALESCE(i.year_end, i.year_ini)");
        p.push(P::Int(y));
    }
    if let Some(g) = geo_id.filter(|g| !g.is_empty()) {
        wh.push("i.geogra_id = %s");
        p.push(P::from(g));
    }
    if let Some(lv) = level {
        wh.push("length(i.geogra_id) = %s");
        p.push(P::Int((lv + 1) * 5));
    }
    p.push(P::Int(limit));
    db.all(
        &format!(
            "SELECT i.geogra_id AS geo_id, COALESCE(ld.label, ld.fullname, ld.name) AS geo_name,
                   length(i.geogra_id) / 5 - 1 AS level, i.year_ini, i.year_end, i.months, i.value, i.categories
            {ITEMS_FROM} WHERE {}
            ORDER BY i.year_ini, i.geogra_id LIMIT %s",
            wh.join(" AND ")
        ),
        &p,
    )
    .await
}

/// DIX_4's best fit: climb from geo_id to its ancestors until the reference has data there, then
/// take the row covering `year`, else the nearest year.
pub async fn value_best_fit(db: &Db, ref_id: &str, geo_id: &str, year: i64) -> DbResult<Option<Row>> {
    let mut candidate = geo_id.to_string();
    while !candidate.is_empty() {
        if db.one("SELECT 1 FROM ref.ref_items WHERE ref_id = %s AND geogra_id = %s LIMIT 1", &params![ref_id, candidate.as_str()]).await?.is_some() {
            break;
        }
        let n = candidate.chars().count();
        candidate = if n > 5 { candidate.chars().take(n - 5).collect() } else { String::new() };
    }
    if candidate.is_empty() {
        return Ok(None);
    }
    let mut row = db
        .one(
            "SELECT geogra_id AS geo_id, year_ini, year_end, value, 'exact' AS year_match
           FROM ref.ref_items
           WHERE ref_id = %s AND geogra_id = %s AND %s BETWEEN year_ini AND COALESCE(year_end, year_ini)
           LIMIT 1",
            &params![ref_id, candidate.as_str(), year],
        )
        .await?;
    if row.is_none() {
        row = db
            .one(
                "SELECT geogra_id AS geo_id, year_ini, year_end, value, 'nearest' AS year_match
               FROM ref.ref_items WHERE ref_id = %s AND geogra_id = %s
               ORDER BY abs(year_ini - %s) LIMIT 1",
                &params![ref_id, candidate.as_str(), year],
            )
            .await?;
    }
    Ok(row.map(|mut r| {
        r.insert("requested_geo_id".into(), json!(geo_id));
        r.insert("requested_year".into(), json!(year));
        r.insert("geo_match".into(), json!(if candidate == geo_id { "exact" } else { "ancestor" }));
        r
    }))
}

/// One value per admin unit at `level` for `year`: direct rows at that level win; otherwise deeper
/// rows are combined with the reference's aggre_function; otherwise, if disagg_function copies down
/// (e.g. 'equal'), the nearest ancestor's value is used.
pub async fn aggregate(db: &Db, ref_id: &str, reg_id: &str, level: i64, year: i64) -> DbResult<Map<String, Value>> {
    let Some(r) = db.one("SELECT aggre_function, disagg_function FROM ref.reference WHERE ref_id = %s", &params![ref_id]).await? else {
        return Ok(json!({"ref_id": ref_id, "error": "not found", "units": []}).as_object().cloned().unwrap());
    };
    let agg = agg_sql(&lower(r.get("aggre_function")));
    let copy_down = COPY_DOWN.contains(&lower(r.get("disagg_function")).as_str());
    let n = (level + 1) * 5;
    // Only the shallowest deeper level per unit is combined: a dataset with both level 1 and level 2
    // values must not count its population twice.
    let rolled = match agg {
        Some(a) => format!(
            "SELECT unit, {a} AS value, count(*) AS n_items
            FROM (SELECT left(geogra_id, %(n)s) AS unit, geogra_id, value,
                         length(geogra_id) = min(length(geogra_id)) OVER (PARTITION BY left(geogra_id, %(n)s)) AS shallowest
                  FROM items WHERE length(geogra_id) > %(n)s) d
            WHERE shallowest GROUP BY unit"
        ),
        None => "SELECT NULL::varchar AS unit, NULL::float8 AS value, 0::bigint AS n_items WHERE false".into(),
    };
    let parent = if copy_down {
        "SELECT DISTINCT ON (u.guuid) u.guuid AS unit, it.value
           FROM units u JOIN items it ON length(it.geogra_id) < %(n)s AND u.guuid LIKE it.geogra_id || '%%'
           ORDER BY u.guuid, length(it.geogra_id) DESC"
    } else {
        "SELECT NULL::varchar AS unit, NULL::float8 AS value WHERE false"
    };
    let sql = format!(
        "WITH items AS (
                SELECT i.geogra_id, i.value
                {ITEMS_FROM}
                WHERE i.ref_id = %(ref)s AND l.reg_id = %(reg)s AND l.laytype_id = 'admin'
                  AND %(year)s BETWEEN i.year_ini AND COALESCE(i.year_end, i.year_ini)
            ),
            units AS (
                SELECT ld.guuid, COALESCE(ld.label, ld.fullname, ld.name) AS geo_name
                FROM geo.layer_data ld
                WHERE ld.lay_id = CASE WHEN %(level)s = 0 THEN %(reg)s || '_country' ELSE %(reg)s || '_lev' || %(level)s END
            ),
            direct AS (SELECT geogra_id AS unit, value FROM items WHERE length(geogra_id) = %(n)s),
            rolled AS ({rolled}),
            parent AS ({parent})
            SELECT u.guuid AS geo_id, u.geo_name,
                   COALESCE(d.value, r.value, p.value) AS value,
                   CASE WHEN d.value IS NOT NULL THEN 'direct'
                        WHEN r.value IS NOT NULL THEN 'aggregated'
                        WHEN p.value IS NOT NULL THEN 'from_parent' END AS source,
                   r.n_items
            FROM units u
            LEFT JOIN direct d ON d.unit = u.guuid
            LEFT JOIN rolled r ON r.unit = u.guuid
            LEFT JOIN parent p ON p.unit = u.guuid
            ORDER BY u.geo_name"
    );
    let (sql, p) = named(
        &sql,
        &[("ref", P::from(ref_id)), ("reg", P::from(reg_id)), ("year", P::Int(year)), ("level", P::Int(level)), ("n", P::Int(n))],
    );
    let rows = db.all(&sql, &p).await?;
    Ok(json!({
        "ref_id": ref_id, "reg_id": reg_id, "level": level, "year": year,
        "aggre_function": r.get("aggre_function"), "disagg_function": r.get("disagg_function"), "units": rows,
    })
    .as_object()
    .cloned()
    .unwrap())
}

/// One place's values over the years, with the same rules as aggregate().
pub async fn series(db: &Db, ref_id: &str, geo_id: &str) -> DbResult<Vec<Row>> {
    let Some(r) = db.one("SELECT aggre_function, disagg_function FROM ref.reference WHERE ref_id = %s", &params![ref_id]).await? else {
        return Ok(vec![]);
    };
    let agg = agg_sql(&lower(r.get("aggre_function")));
    let copy_down = COPY_DOWN.contains(&lower(r.get("disagg_function")).as_str());
    let mut parts = vec!["SELECT year_ini, year_end, value, 'direct' AS source, NULL::bigint AS n_items FROM it WHERE geogra_id = %(geo)s".to_string()];
    if let Some(a) = agg {
        parts.push(format!(
            "SELECT year_ini, NULL::int, {a}, 'aggregated', count(*)
                FROM (SELECT year_ini, geogra_id, value,
                             length(geogra_id) = min(length(geogra_id)) OVER (PARTITION BY year_ini) AS shallowest
                      FROM it WHERE length(geogra_id) > length(%(geo)s)) d
                WHERE shallowest AND year_ini NOT IN (SELECT year_ini FROM it WHERE geogra_id = %(geo)s)
                GROUP BY year_ini"
        ));
    }
    if copy_down {
        parts.push(format!(
            "SELECT * FROM (SELECT DISTINCT ON (year_ini) year_ini, year_end, value, 'from_parent', NULL::bigint
                              FROM it WHERE length(geogra_id) < length(%(geo)s)
                              ORDER BY year_ini, length(geogra_id) DESC) p
               WHERE year_ini NOT IN (SELECT year_ini FROM it WHERE length(geogra_id) {} length(%(geo)s))",
            if agg.is_some() { ">=" } else { "=" }
        ));
    }
    let sql = format!(
        "WITH it AS (SELECT geogra_id, year_ini, year_end, value FROM ref.ref_items
                        WHERE ref_id = %(ref)s AND value IS NOT NULL
                          AND (geogra_id LIKE %(geo)s || '%%' OR %(geo)s LIKE geogra_id || '%%'))
            {} ORDER BY 1",
        parts.join(" UNION ALL ")
    );
    let (sql, p) = named(&sql, &[("ref", P::from(ref_id)), ("geo", P::from(geo_id))]);
    db.all(&sql, &p).await
}

// -------------------------------------------------------------- writes

const REF_WRITE_COLS: &[&str] =
    &["name", "description", "reftype", "citation", "status", "metric", "aggre_function", "disagg_function", "update_frequency", "parent_id"];

/// Creates or replaces a reference: fields left out of `body` are written as NULL (as in Python);
/// regions are replaced only when `body` has them.
pub async fn upsert_reference(db: &Db, ref_id: &str, body: &Map<String, Value>) -> DbResult<Option<Row>> {
    let mut p = params![ref_id];
    for c in REF_WRITE_COLS {
        let v = body.get(*c).cloned().unwrap_or(Value::Null);
        p.push(if c.ends_with("_function") && v == "none" { P::Null } else { P::Json(v) });
    }
    let mut client = db.client().await?;
    let tx = client.transaction().await?;
    execute_on(
        &tx,
        &format!(
            "INSERT INTO ref.reference (ref_id, {}) VALUES (%s, {})
                ON CONFLICT (ref_id) DO UPDATE SET {}",
            REF_WRITE_COLS.join(", "),
            vec!["%s"; REF_WRITE_COLS.len()].join(", "),
            REF_WRITE_COLS.iter().map(|c| format!("{c} = EXCLUDED.{c}")).collect::<Vec<_>>().join(", ")
        ),
        &p,
    )
    .await?;
    if let Some(regions) = body.get("regions") {
        execute_on(&tx, "DELETE FROM ref.ref_regions WHERE ref_id = %s", &params![ref_id]).await?;
        for region in regions.as_array().into_iter().flatten() {
            execute_on(&tx, "INSERT INTO ref.ref_regions (ref_id, region_id) VALUES (%s, %s)", &params![ref_id, P::Json(region.clone())]).await?;
        }
    }
    tx.commit().await.map_err(DbError::from)?;
    get_reference(db, ref_id, None).await
}

pub async fn unknown_geo_ids(db: &Db, geo_ids: &[String]) -> DbResult<Vec<String>> {
    let found: HashSet<String> = db
        .all("SELECT guuid FROM geo.layer_data WHERE guuid = ANY(%s)", &params![geo_ids.to_vec()])
        .await?
        .iter()
        .filter_map(|r| s(r, "guuid"))
        .collect();
    let mut out: Vec<String> = geo_ids.iter().filter(|g| !found.contains(*g)).cloned().collect::<BTreeSet<_>>().into_iter().collect();
    out.sort();
    Ok(out)
}

/// Value rows: (geo_id, year_ini, year_end, months, value).
pub struct ItemRow {
    pub geo_id: String,
    pub year_ini: i64,
    pub year_end: Option<i64>,
    pub months: Option<String>,
    pub value: Option<f64>,
}

const INSERT_ITEMS: &str = "INSERT INTO ref.ref_items (refit_id, ref_id, geogra_id, year_ini, year_end, months, value, categories)
       SELECT gen_random_uuid()::text, %s, t.g, t.y0, t.y1, t.m, t.v, NULL
       FROM unnest(%s::varchar[], %s::int[], %s::int[], %s::varchar[], %s::float8[]) AS t(g, y0, y1, m, v)";

async fn insert_items<C: deadpool_postgres::GenericClient>(c: &C, ref_id: &str, rows: &[ItemRow]) -> DbResult<()> {
    // unnest takes nullable elements: years and values go as JSON arrays cast by PostgreSQL
    let geo: Vec<String> = rows.iter().map(|r| r.geo_id.clone()).collect();
    let y0: Vec<i64> = rows.iter().map(|r| r.year_ini).collect();
    let y1 = Value::Array(rows.iter().map(|r| json!(r.year_end)).collect());
    let m = Value::Array(rows.iter().map(|r| json!(r.months)).collect());
    let v = Value::Array(rows.iter().map(|r| json!(r.value)).collect());
    let sql = INSERT_ITEMS
        .replace("%s::int[], %s::varchar[], %s::float8[]", "(SELECT array_agg(x::int) FROM jsonb_array_elements_text(%s::jsonb) x), (SELECT array_agg(x) FROM jsonb_array_elements_text(%s::jsonb) x)::varchar[], (SELECT array_agg(x::float8) FROM jsonb_array_elements_text(%s::jsonb) x)");
    execute_on(c, &sql, &params![ref_id, geo, P::IntArr(y0), y1, m, v]).await?;
    Ok(())
}

/// Replace a reference's values (all, or only the given years) with `rows`.
pub async fn replace_items(db: &Db, ref_id: &str, rows: &[ItemRow], years: Option<Vec<i64>>) -> DbResult<usize> {
    let mut client = db.client().await?;
    let tx = client.transaction().await?;
    match years.filter(|y| !y.is_empty()) {
        Some(y) => execute_on(&tx, "DELETE FROM ref.ref_items WHERE ref_id = %s AND year_ini = ANY(%s)", &params![ref_id, y]).await?,
        None => execute_on(&tx, "DELETE FROM ref.ref_items WHERE ref_id = %s", &params![ref_id]).await?,
    };
    if !rows.is_empty() {
        insert_items(&tx, ref_id, rows).await?;
    }
    tx.commit().await.map_err(DbError::from)?;
    Ok(rows.len())
}

/// A readable id from the name ('Population 2024' -> 'population_2024'), made unique.
pub async fn new_ref_id(db: &Db, name: &str) -> DbResult<String> {
    let ascii: String = name.nfkd().filter(char::is_ascii).collect::<String>().to_lowercase();
    let mut base = String::new();
    let mut gap = false;
    for c in ascii.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            if gap && !base.is_empty() {
                base.push('_');
            }
            gap = false;
            base.push(c);
        } else {
            gap = true;
        }
    }
    // runs of other characters became one "_", none at the ends; then cut to 40 (as Python does)
    let mut base: String = base.chars().take(40).collect();
    if base.is_empty() {
        base = "ref".into();
    }
    let taken: HashSet<String> =
        db.all("SELECT ref_id FROM ref.reference WHERE ref_id LIKE %s", &params![format!("{base}%")]).await?.iter().filter_map(|r| s(r, "ref_id")).collect();
    let (mut id, mut n) = (base.clone(), 2);
    while taken.contains(&id) {
        id = format!("{base}_{n}");
        n += 1;
    }
    Ok(id)
}

/// Deletes a reference and its values; Err with a foreign key violation while a child reference or a
/// Reports scenario/function input still uses it.
pub async fn delete_reference(db: &Db, ref_id: &str) -> DbResult<u64> {
    let mut client = db.client().await?;
    let tx = client.transaction().await?;
    let n = execute_on(&tx, "DELETE FROM ref.ref_items WHERE ref_id = %s", &params![ref_id]).await?;
    execute_on(&tx, "DELETE FROM ref.reference WHERE ref_id = %s", &params![ref_id]).await?;
    tx.commit().await.map_err(DbError::from)?;
    Ok(n)
}

/// Every admin unit of a region, for matching CSV place values.
pub async fn region_units(db: &Db, reg_id: &str) -> DbResult<Vec<Row>> {
    db.all(
        &format!(
            "SELECT ld.guuid AS geo_id, {LEVEL_EXPR} AS level, ld.code, ld.iso_code, ld.name, ld.label,
                   ld.fullname, ld.lay_id
            FROM geo.layer_data ld JOIN geo.layers l ON l.lay_id = ld.lay_id
            WHERE l.reg_id = %s AND l.laytype_id = 'admin'"
        ),
        &params![reg_id],
    )
    .await
}

/// Regions with admin layers and their levels (for region and level pickers).
pub async fn regions(db: &Db) -> DbResult<Vec<Row>> {
    db.all(
        &format!(
            "SELECT r.region_id, r.name,
                   array_agg(DISTINCT {LEVEL_EXPR} ORDER BY {LEVEL_EXPR}) FILTER (WHERE {LEVEL_EXPR} IS NOT NULL) AS levels
            FROM geo.region r JOIN geo.layers l ON l.reg_id = r.region_id AND l.laytype_id = 'admin'
            GROUP BY r.region_id, r.name ORDER BY r.name"
        ),
        &[],
    )
    .await
}

/// Extreme values across every year (DIX_4's 'Top 20 values (all years)').
pub async fn top_values(db: &Db, ref_id: &str, reg_id: &str, limit: i64, ascending: bool) -> DbResult<Vec<Row>> {
    db.all(
        &format!(
            "SELECT i.geogra_id AS geo_id, COALESCE(ld.label, ld.fullname, ld.name) AS geo_name,
                   length(i.geogra_id) / 5 - 1 AS level, i.year_ini, i.year_end, i.value
            {ITEMS_FROM}
            WHERE i.ref_id = %s AND l.reg_id = ANY(%s) AND i.value IS NOT NULL
            ORDER BY i.value {} , i.year_ini DESC LIMIT %s",
            if ascending { "ASC" } else { "DESC" }
        ),
        &params![ref_id, regions_of(reg_id), limit],
    )
    .await
}

/// Writes imported values. mode 'merge' replaces only the existing values with the same place and
/// years as an imported row; 'replace_all' first deletes every value of the reference. With dry_run
/// nothing is written and the counts say what would happen.
pub async fn merge_items(db: &Db, ref_id: &str, rows: &[ItemRow], mode: &str, dry_run: bool) -> DbResult<Value> {
    let mut client = db.client().await?;
    let tx = client.transaction().await?;
    let geo: Vec<String> = rows.iter().map(|r| r.geo_id.clone()).collect();
    let y0: Vec<i64> = rows.iter().map(|r| r.year_ini).collect();
    let y1 = Value::Array(rows.iter().map(|r| json!(r.year_end)).collect());
    let keys = "unnest(%s::varchar[], %s::int[], (SELECT array_agg(x::int) FROM jsonb_array_elements_text(%s::jsonb) x)) AS t(geo_id, year_ini, year_end)";
    let replaced = if mode == "replace_all" {
        one_on(&tx, "SELECT count(*) AS n FROM ref.ref_items WHERE ref_id = %s", &params![ref_id]).await?
    } else {
        one_on(
            &tx,
            &format!(
                "SELECT count(*) AS n FROM ref.ref_items i
                   JOIN {keys}
                     ON i.geogra_id = t.geo_id AND i.year_ini = t.year_ini
                    AND COALESCE(NULLIF(i.year_end, i.year_ini), -1) = COALESCE(t.year_end, -1)
                   WHERE i.ref_id = %s"
            ),
            &params![geo.clone(), P::IntArr(y0.clone()), y1.clone(), ref_id],
        )
        .await?
    }
    .and_then(|r| r.get("n").and_then(Value::as_i64))
    .unwrap_or(0);
    if !dry_run {
        if mode == "replace_all" {
            execute_on(&tx, "DELETE FROM ref.ref_items WHERE ref_id = %s", &params![ref_id]).await?;
        } else {
            execute_on(
                &tx,
                &format!(
                    "DELETE FROM ref.ref_items i
                       USING {keys}
                       WHERE i.ref_id = %s AND i.geogra_id = t.geo_id AND i.year_ini = t.year_ini
                         AND COALESCE(NULLIF(i.year_end, i.year_ini), -1) = COALESCE(t.year_end, -1)"
                ),
                &params![geo, P::IntArr(y0), y1, ref_id],
            )
            .await?;
        }
        if !rows.is_empty() {
            insert_items(&tx, ref_id, rows).await?;
        }
    }
    tx.commit().await.map_err(DbError::from)?;
    Ok(json!({"imported": rows.len(), "replaced": replaced, "dry_run": dry_run}))
}

// ---------------------------------------------- sub-yearly series (ref_series)

/// Periods, places and dates of a reference's series (optionally for some places).
pub async fn series_coverage(db: &Db, ref_id: &str, geo_ids: Option<Vec<String>>) -> DbResult<Row> {
    let (sql, p) = named(
        "SELECT count(*) AS values, count(DISTINCT geogra_id) AS units, count(DISTINCT date_ini) AS periods,
                  min(date_ini) AS date_from, max(date_ini + days - 1) AS date_to
           FROM ref.ref_series WHERE ref_id = %(ref)s AND (%(geo)s::varchar[] IS NULL OR geogra_id = ANY(%(geo)s))",
        &[("ref", P::from(ref_id)), ("geo", geo_ids.map(P::TextArr).unwrap_or(P::Null))],
    );
    Ok(db.one(&sql, &p).await?.unwrap_or_default())
}

/// One place's period values (ref_series): its own, else its stored descendants combined with the
/// reference's aggre_function ('average' weighted by area, or 'sum'), period by period.
pub async fn periods(db: &Db, ref_id: &str, geo_id: &str, date_from: Option<&str>, date_to: Option<&str>) -> DbResult<Value> {
    let Some(r) = db.one("SELECT aggre_function FROM ref.reference WHERE ref_id = %s", &params![ref_id]).await? else {
        return Ok(json!({"ref_id": ref_id, "geo_id": geo_id, "source": null, "periods": []}));
    };
    let vals: Vec<(&str, P)> =
        vec![("ref", P::from(ref_id)), ("geo", P::from(geo_id)), ("d0", P::from(date_from)), ("d1", P::from(date_to)), ("span", P::Int(MAX_PERIOD_DAYS))];
    // The second line is the index bound of the first: a period lasts well under MAX_PERIOD_DAYS.
    let dates = "AND (%(d0)s::date IS NULL OR date_ini + days - 1 >= %(d0)s::date)
               AND (%(d0)s::date IS NULL OR date_ini > %(d0)s::date - %(span)s)
               AND (%(d1)s::date IS NULL OR date_ini <= %(d1)s::date)";
    let (sql, p) = named(
        &format!("SELECT date_ini, days, value FROM ref.ref_series WHERE ref_id = %(ref)s AND geogra_id = %(geo)s {dates} ORDER BY date_ini"),
        &vals,
    );
    let rows = db.all(&sql, &p).await?;
    if !rows.is_empty() {
        return Ok(json!({"ref_id": ref_id, "geo_id": geo_id, "source": "direct", "periods": rows}));
    }
    let agg = lower(r.get("aggre_function"));
    if !matches!(agg.as_str(), "average" | "avg" | "sum") {
        return Ok(json!({"ref_id": ref_id, "geo_id": geo_id, "source": null, "periods": []}));
    }
    let combine = if agg == "sum" { "sum(s.value)" } else { "sum(s.value * w.area) / NULLIF(sum(w.area), 0)" };
    let combine = format!("round(({combine})::numeric, 2)::float8");
    let sdates = dates.replace("date_ini", "s.date_ini").replace("days", "s.days");
    let (sql, p) = named(
        &format!(
            "WITH u AS (SELECT d.guuid AS geogra_id FROM geo.layer_data d
                       WHERE d.guuid > %(geo)s AND d.guuid < %(geo)s || 'Z'
                         AND EXISTS (SELECT 1 FROM ref.ref_series x
                                     WHERE x.ref_id = %(ref)s AND x.geogra_id = d.guuid)),
                w AS MATERIALIZED (SELECT ld.guuid, ST_Area(ld.geom::geography) AS area
                      FROM geo.layer_data ld JOIN u ON u.geogra_id = ld.guuid)
            SELECT s.date_ini, max(s.days) AS days, {combine} AS value, count(*) AS n_units
            FROM ref.ref_series s JOIN w ON w.guuid = s.geogra_id
            WHERE s.ref_id = %(ref)s AND s.value IS NOT NULL {sdates}
            GROUP BY s.date_ini ORDER BY s.date_ini"
        ),
        &vals,
    );
    let rows = db.all(&sql, &p).await?;
    let source = if rows.is_empty() { Value::Null } else { json!("aggregated") };
    Ok(json!({"ref_id": ref_id, "geo_id": geo_id, "source": source, "periods": rows}))
}

/// Reference map: the aggregate at one level with each unit's (simplified) boundary.
pub async fn map(db: &Db, ref_id: &str, reg_id: &str, level: i64, year: i64, simplify: f64) -> DbResult<Value> {
    let mut agg = aggregate(db, ref_id, reg_id, level, year).await?;
    let units: Vec<Value> = agg.shift_remove("units").and_then(|u| u.as_array().cloned()).unwrap_or_default();
    let ids: Vec<String> = units.iter().filter_map(|u| u["geo_id"].as_str().map(str::to_string)).collect();
    let by_id: std::collections::HashMap<String, Value> = units.iter().map(|u| (u["geo_id"].as_str().unwrap_or("").to_string(), u.clone())).collect();
    let geoms = db
        .all(
            "SELECT guuid, ST_AsGeoJSON(ST_SimplifyPreserveTopology(geom, %s), 6)::json AS g
             FROM geo.layer_data WHERE guuid = ANY(%s) AND geom IS NOT NULL",
            &params![simplify, ids],
        )
        .await?;
    let values: Vec<f64> = units.iter().filter_map(|u| u["value"].as_f64()).collect();
    let min = values.iter().copied().reduce(f64::min);
    let max = values.iter().copied().reduce(f64::max);
    agg.insert("min".into(), json!(min));
    agg.insert("max".into(), json!(max));
    let features: Vec<Value> = geoms
        .into_iter()
        .map(|g| {
            let id = s(&g, "guuid").unwrap_or_default();
            json!({"type": "Feature", "id": id, "geometry": g.get("g"), "properties": by_id.get(&id)})
        })
        .collect();
    Ok(json!({"type": "FeatureCollection", "meta": agg, "features": features}))
}

