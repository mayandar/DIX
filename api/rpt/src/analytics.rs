// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Reports analytics engine. Each method reads Damages, Reference and Geography through
// the read-only grants, computes in SQL + Rust, and is logged in rpt.rp_analysis_runs (inputs,
// parameters, code version, outputs): impact trend, Sendai A-1/B-1 rates per 100,000 population, and
// impacts normalised by population per admin unit.

use std::collections::HashMap;
use std::time::Instant;

use dix_common::db::{Db, DbError, P, Row};
use dix_common::jsonx::{py_round, py_sum};
use dix_common::params;
use dix_common::sql::event_date_expr;
use serde_json::{Map, Value, json};

const CODE_VERSION: &str = "dix-rpt 0.1.0";
const METRICS: &[&str] = &["records", "deaths", "missing", "injured", "directaffected", "indirectaffected", "displaced", "assets_destroyed", "assets_damaged", "economic_usd"];

pub enum AnalyticsError {
    Bad(String),
    Db(DbError),
}

impl From<DbError> for AnalyticsError {
    fn from(e: DbError) -> Self {
        AnalyticsError::Db(e)
    }
}

type R<T> = Result<T, AnalyticsError>;

fn metrics_tuple() -> String {
    format!("({})", METRICS.iter().map(|m| format!("'{m}'")).collect::<Vec<_>>().join(", "))
}

/// (name, description, params, the method's argument names)
const METHODS: &[(&str, &str, &[(&str, &str)], &[&str])] = &[
    (
        "impact_trend",
        "Yearly series of one impact metric with a linear trend (OLS).",
        &[("metric", "METRICS"), ("reg_id", "region"), ("year_from", "int"), ("year_to", "int"), ("hip_id", "HIP (with sub-hazards)"), ("geo_id", "admin unit (with sub-units)")],
        &["reg_id", "metric", "year_from", "year_to", "hip_id", "geo_id"],
    ),
    (
        "sendai_rates",
        "Sendai A-1 (deaths + missing) and B-1 (directly affected) per 100,000 population, by year.",
        &[
            ("reg_id", "region"),
            ("year_from", "int"),
            ("year_to", "int"),
            ("population_ref", "reference id (default population)"),
            ("hip_id", "HIP filter"),
            ("geo_id", "admin unit filter (population read for that unit or nearest ancestor)"),
        ],
        &["reg_id", "year_from", "year_to", "population_ref", "hip_id", "geo_id"],
    ),
    (
        "normalized_by_unit",
        "Impact metric per 100,000 population for each admin unit at a level, over a period.",
        &[
            ("metric", "impact metric"),
            ("level", "admin level"),
            ("year_from", "int"),
            ("year_to", "int"),
            ("population_ref", "reference id aggregated by Reference rules (default rpop_dane or population)"),
        ],
        &["reg_id", "metric", "level", "year_from", "year_to", "population_ref", "hip_id"],
    ),
];

pub fn list_methods() -> Value {
    Value::Array(
        METHODS
            .iter()
            .map(|(n, d, p, _)| {
                let params: Map<String, Value> = p
                    .iter()
                    .map(|(k, v)| (k.to_string(), json!(if *v == "METRICS" { format!("one of {}", METRICS.join(", ")) } else { v.to_string() })))
                    .collect();
                json!({"name": n, "description": d, "params": params})
            })
            .collect(),
    )
}

fn opt(p: &Map<String, Value>, k: &str) -> Value {
    p.get(k).cloned().unwrap_or(Value::Null)
}

async fn hip_with_descendants(db: &Db, hip_id: &Value) -> R<Option<Vec<String>>> {
    if !crate::truthy(hip_id) {
        return Ok(None);
    }
    let rows = db
        .all(
            "WITH RECURSIVE t AS (SELECT id FROM dmg.groups WHERE id = %s
                               UNION ALL SELECT g.id FROM dmg.groups g JOIN t ON g.parent_id = t.id)
           SELECT id FROM t",
            &[P::Json(hip_id.clone())],
        )
        .await?;
    Ok(Some(rows.iter().filter_map(|r| r.get("id").and_then(Value::as_str).map(str::to_string)).collect()))
}

fn filters(reg_id: &Value, year_from: &Value, year_to: &Value, hip_ids: Option<Vec<String>>, geo_id: &Value) -> (String, Vec<P>) {
    let mut wh = vec!["r.reg_id = %s", "r.status = 'published'"];
    let mut p = vec![P::Json(reg_id.clone())];
    if !year_from.is_null() {
        wh.push("r.year >= %s");
        p.push(P::Json(year_from.clone()));
    }
    if !year_to.is_null() {
        wh.push("r.year <= %s");
        p.push(P::Json(year_to.clone()));
    }
    if let Some(h) = hip_ids.filter(|h| !h.is_empty()) {
        wh.push("EXISTS (SELECT 1 FROM dmg.groupsrecord gr WHERE gr.record_id = r.rec_uuid AND gr.grp_id = ANY(%s))");
        p.push(P::TextArr(h));
    }
    if crate::truthy(geo_id) {
        wh.push("EXISTS (SELECT 1 FROM dmg.georecord g WHERE g.record_id = r.rec_uuid AND g.geogra_id LIKE %s)");
        p.push(P::Text(format!("{}%", crate::peers::python_str(geo_id))));
    }
    (wh.join(" AND "), p)
}

async fn yearly(db: &Db, a: &Map<String, Value>) -> R<Vec<Row>> {
    let hips = hip_with_descendants(db, &opt(a, "hip_id")).await?;
    let (w, p) = filters(&opt(a, "reg_id"), &opt(a, "year_from"), &opt(a, "year_to"), hips, &opt(a, "geo_id"));
    let cols = METRICS.iter().filter(|m| **m != "records").map(|m| format!("COALESCE(sum(i.{m}::float8), 0) AS {m}")).collect::<Vec<_>>().join(", ");
    Ok(db
        .all(
            &format!(
                "SELECT extract(year FROM {})::int AS year, count(*) AS records, {cols}
            FROM dmg.records r LEFT JOIN dmg.record_impacts i ON i.record_id = r.rec_uuid
            WHERE {w} GROUP BY 1 ORDER BY 1",
                event_date_expr()
            ),
            &p,
        )
        .await?)
}

fn ols(xs: &[f64], ys: &[f64]) -> Value {
    let n = xs.len();
    if n < 2 {
        return json!({"n": n, "slope": null, "intercept": null, "r2": null});
    }
    let (mx, my) = (py_sum(xs.iter().copied()) / n as f64, py_sum(ys.iter().copied()) / n as f64);
    let sxx = py_sum(xs.iter().map(|x| (x - mx).powi(2)));
    let sxy = py_sum(xs.iter().zip(ys).map(|(x, y)| (x - mx) * (y - my)));
    let slope = if sxx != 0.0 { sxy / sxx } else { 0.0 };
    let intercept = my - slope * mx;
    let ss_tot = py_sum(ys.iter().map(|y| (y - my).powi(2)));
    let ss_res = py_sum(xs.iter().zip(ys).map(|(x, y)| (y - (intercept + slope * x)).powi(2)));
    json!({"n": n, "slope": slope, "intercept": intercept, "r2": if ss_tot != 0.0 { json!(1.0 - ss_res / ss_tot) } else { Value::Null }})
}

fn f(r: &Row, k: &str) -> f64 {
    r.get(k).and_then(Value::as_f64).unwrap_or(0.0)
}

async fn impact_trend(db: &Db, a: &Map<String, Value>) -> R<Value> {
    let metric = a.get("metric").cloned().unwrap_or(json!("deaths"));
    let m = metric.as_str().unwrap_or("").to_string();
    if !METRICS.contains(&m.as_str()) {
        return Err(AnalyticsError::Bad(format!("ValueError: metric must be one of {}", metrics_tuple())));
    }
    let rows = yearly(db, a).await?;
    let series: Vec<(i64, f64)> = rows.iter().map(|r| (r.get("year").and_then(Value::as_i64).unwrap_or(0), f(r, &m))).collect();
    let xs: Vec<f64> = series.iter().map(|s| s.0 as f64).collect();
    let ys: Vec<f64> = series.iter().map(|s| s.1).collect();
    let fit = ols(&xs, &ys);
    let mean = (!series.is_empty()).then(|| py_sum(ys.iter().copied()) / series.len() as f64);
    let rel = match (fit["slope"].as_f64(), mean) {
        (Some(s), Some(m)) if m != 0.0 => json!(s / m),
        _ => Value::Null,
    };
    Ok(json!({"metric": m, "series": series.iter().map(|(y, v)| json!({"year": y, "value": v})).collect::<Vec<_>>(),
              "trend": fit, "relative_change_per_year": rel}))
}

async fn ref_series(db: &Db, ref_id: &Value, geo_id: &str, years: &[i64]) -> R<HashMap<i64, Value>> {
    let mut out = HashMap::new();
    for y in years {
        let row = db
            .one(
                "SELECT value FROM ref.ref_items WHERE ref_id = %s AND geogra_id = %s
               ORDER BY (%s BETWEEN year_ini AND COALESCE(year_end, year_ini)) DESC, abs(year_ini - %s) LIMIT 1",
                &[P::Json(ref_id.clone()), P::from(geo_id), P::Int(*y), P::Int(*y)],
            )
            .await?;
        out.insert(*y, row.and_then(|r| r.get("value").cloned()).unwrap_or(Value::Null));
    }
    Ok(out)
}

async fn country_geo(db: &Db, reg_id: &Value) -> R<Option<String>> {
    let row = db.one("SELECT guuid FROM geo.layer_data WHERE lay_id = %s LIMIT 1", &params![format!("{}_country", crate::peers::python_str(reg_id))]).await?;
    Ok(row.and_then(|r| r.get("guuid").and_then(Value::as_str).map(str::to_string)))
}

async fn sendai_rates(db: &Db, a: &Map<String, Value>) -> R<Value> {
    let rows = yearly(db, a).await?;
    let population_ref = a.get("population_ref").cloned().unwrap_or(json!("population"));
    let geo = match a.get("geo_id").filter(|g| crate::truthy(g)) {
        Some(g) => Some(crate::peers::python_str(g)),
        None => country_geo(db, &opt(a, "reg_id")).await?,
    };
    let mut pop_geo = geo;
    while let Some(g) = pop_geo.clone() {
        if db.one("SELECT 1 FROM ref.ref_items WHERE ref_id = %s AND geogra_id = %s LIMIT 1", &[P::Json(population_ref.clone()), P::from(g.as_str())]).await?.is_some() {
            break;
        }
        let n = g.chars().count();
        pop_geo = (n > 5).then(|| g.chars().take(n - 5).collect());
    }
    let years: Vec<i64> = rows.iter().map(|r| r.get("year").and_then(Value::as_i64).unwrap_or(0)).collect();
    let pops = match &pop_geo {
        Some(g) => ref_series(db, &population_ref, g, &years).await?,
        None => HashMap::new(),
    };
    let out: Vec<Value> = rows
        .iter()
        .map(|r| {
            let y = r.get("year").and_then(Value::as_i64).unwrap_or(0);
            let pop = pops.get(&y).cloned().unwrap_or(Value::Null);
            let p = pop.as_f64().filter(|p| *p != 0.0);
            let dm = f(r, "deaths") + f(r, "missing");
            json!({"year": y, "deaths_missing": dm, "directly_affected": r.get("directaffected"), "population": pop,
                   "A1_per_100k": p.map(|p| dm * 100000.0 / p), "B1_per_100k": p.map(|p| f(r, "directaffected") * 100000.0 / p)})
        })
        .collect();
    Ok(json!({"population_ref": population_ref, "population_geo_id": pop_geo, "rows": out,
              "note": "A-1 and B-1 follow the Sendai Framework definitions (per 100,000 population); \
directly affected uses the headline 'directaffected' indicators only."}))
}

async fn normalized_by_unit(db: &Db, a: &Map<String, Value>) -> R<Value> {
    let metric = a.get("metric").and_then(Value::as_str).unwrap_or("deaths").to_string();
    if !METRICS.contains(&metric.as_str()) || metric == "records" {
        return Err(AnalyticsError::Bad("ValueError: metric must be an impact column".into()));
    }
    let level = a.get("level").and_then(Value::as_i64).unwrap_or(1);
    let population_ref = a.get("population_ref").cloned().unwrap_or(json!("population"));
    let hips = hip_with_descendants(db, &opt(a, "hip_id")).await?;
    let (w, p) = filters(&opt(a, "reg_id"), &opt(a, "year_from"), &opt(a, "year_to"), hips, &Value::Null);
    let n = (level + 1) * 5;
    let mut pp = vec![P::Int(n)];
    pp.extend(p);
    let impacts = db
        .all(
            &format!(
                "WITH rk AS (SELECT DISTINCT left(g.geogra_id, %s) AS unit, r.rec_uuid
                        FROM dmg.records r JOIN dmg.georecord g ON g.record_id = r.rec_uuid WHERE {w})
            SELECT rk.unit, count(*) AS records, COALESCE(sum(i.{metric}::float8), 0) AS value
            FROM rk LEFT JOIN dmg.record_impacts i ON i.record_id = rk.rec_uuid GROUP BY 1"
            ),
            &pp,
        )
        .await?;
    let yi = |k: &str| a.get(k).and_then(Value::as_i64).filter(|y| *y != 0);
    let mid_year = (yi("year_from").unwrap_or(2000) + yi("year_to").or(yi("year_from")).unwrap_or(2000)).div_euclid(2);
    let pops: HashMap<String, Value> = db
        .all(
            "SELECT left(i.geogra_id, %s) AS unit, sum(i.value)::float8 AS pop FROM ref.ref_items i
           WHERE i.ref_id = %s AND length(i.geogra_id) >= %s
             AND %s BETWEEN i.year_ini AND COALESCE(i.year_end, i.year_ini) GROUP BY 1",
            &[P::Int(n), P::Json(population_ref.clone()), P::Int(n), P::Int(mid_year)],
        )
        .await?
        .into_iter()
        .map(|r| (r.get("unit").and_then(Value::as_str).unwrap_or("").to_string(), r.get("pop").cloned().unwrap_or(Value::Null)))
        .collect();
    let units: Vec<String> = impacts.iter().filter_map(|i| i.get("unit").and_then(Value::as_str).map(str::to_string)).collect();
    let names: HashMap<String, Value> = db
        .all("SELECT guuid, COALESCE(label, fullname, name) AS name FROM geo.layer_data WHERE guuid = ANY(%s)", &params![units])
        .await?
        .into_iter()
        .map(|r| (r.get("guuid").and_then(Value::as_str).unwrap_or("").to_string(), r.get("name").cloned().unwrap_or(Value::Null)))
        .collect();
    let mut rows: Vec<(f64, Value)> = impacts
        .iter()
        .map(|i| {
            let unit = i.get("unit").and_then(Value::as_str).unwrap_or("").to_string();
            let pop = pops.get(&unit).cloned().unwrap_or(Value::Null);
            let per = pop.as_f64().filter(|p| *p != 0.0).map(|p| f(i, "value") * 100000.0 / p);
            let mut r = Map::new();
            r.insert("geo_id".into(), json!(unit));
            r.insert("name".into(), names.get(&unit).cloned().unwrap_or(Value::Null));
            r.insert("records".into(), i.get("records").cloned().unwrap_or(Value::Null));
            r.insert(metric.clone(), i.get("value").cloned().unwrap_or(Value::Null));
            r.insert("population".into(), pop);
            r.insert("per_100k".into(), json!(per));
            (-(per.unwrap_or(0.0)), Value::Object(r))
        })
        .collect();
    rows.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
    Ok(json!({"metric": metric, "level": level, "population_ref": population_ref, "population_year": mid_year,
              "rows": rows.into_iter().map(|r| r.1).collect::<Vec<_>>()}))
}

/// Runs a method; Err(Bad) carries Python's "<Error>: message". A caller with a name (REST, rpt:write)
/// has the run logged in rp_analysis_runs; an anonymous one (MCP) gets the result only (run_id null),
/// so open endpoints never write.
pub async fn run(db: &Db, default_reg: &str, method: &str, params: &Map<String, Value>, requested_by: Option<&str>) -> R<Value> {
    let Some((_, _, _, args)) = METHODS.iter().find(|m| m.0 == method) else {
        return Err(AnalyticsError::Bad(format!("unknown method '{method}'; available: {}", METHODS.iter().map(|m| m.0).collect::<Vec<_>>().join(", "))));
    };
    let mut p = params.clone();
    p.entry("reg_id").or_insert(json!(default_reg));
    let run_id = match requested_by {
        None => Value::Null,
        Some(by) => db
        .scalar(
            "INSERT INTO rpt.rp_analysis_runs (method, params, inputs, code_version, status, requested_by, rep_id,
                                                 started_at)
               VALUES (%s, %s, %s, %s, 'running', %s, %s, now()) RETURNING run_id",
            &[
                P::from(method),
                P::Json(Value::Object(p.clone())),
                P::Json(json!({"reads": ["dmg.records", "dmg.record_impacts", "ref.ref_items", "geo.layer_data"]})),
                P::from(CODE_VERSION),
                P::from(by),
                P::Null,
            ],
        )
        .await?,
    };
    let t0 = Instant::now();
    let unexpected: Option<&String> = p.keys().find(|k| !args.contains(&k.as_str()));
    let result = match unexpected {
        Some(k) => Err(AnalyticsError::Bad(format!("TypeError: {method}() got an unexpected keyword argument '{k}'"))),
        None => match method {
            "impact_trend" => impact_trend(db, &p).await,
            "sendai_rates" => sendai_rates(db, &p).await,
            _ => normalized_by_unit(db, &p).await,
        },
    };
    let (out, status, error) = match &result {
        Ok(v) => (P::Json(v.clone()), "done", None),
        Err(AnalyticsError::Bad(m)) => (P::Null, "failed", Some(m.clone())),
        Err(AnalyticsError::Db(e)) => (P::Null, "failed", Some(format!("DatabaseError: {}", e.0))),
    };
    if !run_id.is_null() {
        db.execute(
            "UPDATE rpt.rp_analysis_runs SET status = %s, outputs = %s, error = %s, finished_at = now() WHERE run_id = %s",
            &[P::from(status), out, P::from(error.clone()), P::Json(run_id.clone())],
        )
        .await?;
    }
    if let Some(e) = error {
        return Err(AnalyticsError::Bad(e));
    }
    Ok(json!({"run_id": if run_id.is_null() { Value::Null } else { json!(crate::peers::python_str(&run_id)) }, "method": method, "params": p,
              "seconds": py_round(t0.elapsed().as_secs_f64(), 3), "result": result.ok()}))
}

pub async fn get_run(db: &Db, run_id: &str) -> Result<Option<Row>, DbError> {
    db.one("SELECT * FROM rpt.rp_analysis_runs WHERE run_id = %s", &params![run_id]).await
}
