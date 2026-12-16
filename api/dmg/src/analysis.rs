// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Damages analysis SQL - port of DIX_4 routers/analysis.py. Six targets (assets, human,
// sectors = disruption days, records, economic, dsi) aggregated by any mix of hazard (HIPs level),
// geography (admin level) and time bucket, from one generic query builder. Records are filtered with
// EXISTS and a dimension is joined only when grouping by it, with DISTINCT (group key, fact row), so a
// record with several places or hazards is never counted twice in one group; records without
// geography or a current-catalogue hazard are kept ("not specified"); hips_ids and geo_ids include
// descendants; human totals skip the Sendai disaggregations unless humaneff_ids asks for them;
// agg=max|avg takes the largest or the mean of the group's per-record values instead of their sum;
// reg_id may name several regions ('ETH,KEN') analysed together.

use std::cmp::Ordering;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::Arc;

use chrono::{Datelike, NaiveDate};
use dix_common::db::{Db, DbError, P, Row};
use dix_common::jsonx::py_sum;
use dix_common::params;
use dix_common::sql::{GUUID_SEGMENT, event_date_expr};
use indexmap::IndexMap;
use serde_json::{Map, Value, json};

use crate::queries::{Hips, hips_index, regions_of, unit_names};

pub const TARGETS: &[&str] = &["assets", "human", "sectors", "records", "economic", "dsi"];
// Asset metrics: total, economic, damaged or destroyed alone, or damaged and destroyed summed
// (damaged_destroyed: one unit is either damaged or destroyed, never both).
pub const DAMAGE_METRICS: &[&str] = &["total", "damaged", "destroyed", "damaged_destroyed", "economic"];
pub const CURRENCIES: &[(&str, &str)] = &[("usd", "eff_econusd"), ("lcu", "eff_econlcu")];

pub fn hazard_level_label(lv: i64) -> String {
    match lv {
        1 => "Type".into(),
        2 => "Cluster".into(),
        3 => "Specific Hazard".into(),
        n => format!("Level {n}"),
    }
}

fn humaneff_type_label(t: &str) -> &'static str {
    match t {
        "deaths" => "Deaths",
        "missing" => "Missing",
        "injured" => "Injured",
        "directaffected" => "Directly Affected",
        "indirectaffected" => "Indirectly Affected",
        "evacuated" => "Evacuated",
        "relocated" => "Relocated",
        "displaced" => "Displaced",
        _ => "Other",
    }
}

/// Time buckets over the record's cleaned event date: (id, label, SQL with {d}).
pub const TEMPORAL_BUCKETS: &[(&str, &str, &str)] = &[
    ("month", "Month (date)", "date_trunc('month', {d})::date"),
    ("year", "Year", "EXTRACT(YEAR FROM {d})::int::text"),
    ("year_month", "Year-Month", "to_char({d}, 'YYYY-MM')"),
    ("year_month_day", "Year-Month-Day", "to_char({d}, 'YYYY-MM-DD')"),
    // 72 pentads a year, six a month (days 1-5, 6-10, 11-15, 16-20, 21-25, 26-end), as CHIRPS: 2015-P14
    ("year_pentad", "Year-Pentad (5-day)", "to_char({d}, 'YYYY') || '-P' || lpad(((EXTRACT(MONTH FROM {d})::int - 1) * 6 + LEAST(6, ceil(EXTRACT(DAY FROM {d}) / 5)::int))::text, 2, '0')"),
    (
        "decade",
        "Decade (10-year)",
        "(floor(EXTRACT(YEAR FROM {d}) / 10) * 10)::int::text || '-' || (floor(EXTRACT(YEAR FROM {d}) / 10) * 10 + 9)::int::text",
    ),
    (
        "quinquennium",
        "Quinquennium (5-year)",
        "(floor(EXTRACT(YEAR FROM {d}) / 5) * 5)::int::text || '-' || (floor(EXTRACT(YEAR FROM {d}) / 5) * 5 + 4)::int::text",
    ),
    (
        "quarterly",
        "Quarterly (3-month, seasonal)",
        "'Q' || to_char({d}, 'Q') || ' (' || to_char(date_trunc('quarter', {d}), 'Mon') || '-' || to_char(date_trunc('quarter', {d}) + INTERVAL '2 month', 'Mon') || ')'",
    ),
    ("monthly", "Monthly (seasonal)", "to_char({d}, 'MM-Mon')"),
    ("pentad", "5-Day (pentad, seasonal)", "lpad(ceil(EXTRACT(DOY FROM {d}) / 5)::int::text, 2, '0')"),
    ("day_of_year", "1-Day (day of year, seasonal)", "lpad(EXTRACT(DOY FROM {d})::int::text, 3, '0')"),
];

/// Disaster Severity Index - Zhao et al. (2024), Ecological Indicators 166, 112497, Table 1 weights.
pub const DSI_WEIGHTS: &[(&str, f64)] = &[
    ("affected_population", 0.18),
    ("mortality_missing", 0.28),
    ("affected_crop_area", 0.09),
    ("crop_failure_area", 0.10),
    ("collapsed_houses", 0.13),
    ("damaged_houses", 0.09),
    ("direct_economic_loss", 0.13),
];

#[derive(Clone, Debug, Default)]
pub struct Filters {
    pub hips_ids: Option<Vec<String>>,     // with descendants
    pub geo_ids: Option<Vec<String>>,      // with descendants (guuid prefix)
    pub date_from: Option<String>,         // YYYY-MM-DD, on the cleaned event date
    pub date_to: Option<String>,
    pub sector_ids: Option<Vec<String>>,   // assets, sectors
    pub asset_ids: Option<Vec<String>>,    // assets
    pub humaneff_ids: Option<Vec<String>>, // human
    /// How a group's records combine: sum (default), max or avg of the per-record values.
    pub agg: Option<String>,
    /// The selected items (assets, human effects, sectors) added into one value per group instead of
    /// one row each: the dashboard's "Sum values" (human effects) and summed economic loss of assets.
    pub combine: bool,
}

pub const AGGS: &[&str] = &["sum", "max", "avg"];

#[derive(Debug)]
pub enum AnError {
    Bad(String),
    Db(DbError),
}

impl From<DbError> for AnError {
    fn from(e: DbError) -> Self {
        AnError::Db(e)
    }
}

impl AnError {
    pub fn message(&self) -> String {
        match self {
            AnError::Bad(m) => m.clone(),
            AnError::Db(e) => e.0.clone(),
        }
    }
}

pub type R<T> = Result<T, AnError>;

fn bad<T>(m: impl Into<String>) -> R<T> {
    Err(AnError::Bad(m.into()))
}

fn some(v: &Option<Vec<String>>) -> Option<&Vec<String>> {
    v.as_ref().filter(|x| !x.is_empty())
}

fn any_clause(col: &str, values: &Option<Vec<String>>, clauses: &mut Vec<String>, p: &mut Vec<P>) {
    if let Some(v) = some(values) {
        clauses.push(format!("{col} = ANY(%s)"));
        p.push(P::TextArr(v.clone()));
    }
}

// ------------------------------------------------------------- targets (fact rows)

fn n(key: &str) -> String {
    format!("COALESCE((v.j->>'{key}')::numeric, 0)")
}

fn at_least_breakdowns(base: &str) -> String {
    format!(
        "GREATEST({}, {} + {}, {} + {} + {})",
        n(&format!("{base}_tot")),
        n(&format!("{base}_male")),
        n(&format!("{base}_female")),
        n(&format!("{base}_children")),
        n(&format!("{base}_adults")),
        n(&format!("{base}_elder"))
    )
}

/// Headline human values per record and standard effect (migration 012): totals at least their
/// breakdowns (H2), b3/b4/b5 only for what exceeds what they overlap (H1). Same formulas as
/// dmg.record_impacts. `v` is MATERIALIZED: the planner expects 1 standard effect (regex) instead of ~10
/// and otherwise recomputes the per-record aggregate once per effect (COL human total: 15.5 s -> 3 s).
fn headline_human_sql(src: &str) -> String {
    let pn = |k: &str| n(k).replace("v.j", "p.j");
    format!(
        "
WITH p AS (
    SELECT s.rec_uuid, s.event_date, jsonb_object_agg(s.humaneff_id, s.value) AS j
    FROM ({src}) s GROUP BY s.rec_uuid, s.event_date
), v AS MATERIALIZED (
    SELECT p.*, CASE WHEN {b4} + {b5} > 0
                     THEN GREATEST({b4} + {b5}
                                   - {vic}, 0)
                          / ({b4} + {b5})
                     ELSE 0 END AS direct_excess
    FROM p
)
SELECT v.rec_uuid, v.event_date, e.id AS humaneff_id,
       CASE e.id
         WHEN 'a2a_tot' THEN {a2a}
         WHEN 'a3a_tot' THEN {a3a}
         WHEN 'b2_tot'  THEN {b2}
         WHEN 'b4_tot'  THEN {vb4} * v.direct_excess
         WHEN 'b5_tot'  THEN {vb5} * v.direct_excess
         WHEN 'b3_tot'  THEN GREATEST({vb3} - {ind}, 0)
         ELSE (v.j->>e.id)::numeric
       END AS value
FROM v JOIN dmg.humaneff e ON e.id !~ '_(adults|children|disabled|elder|female|male|poor)$|='
WHERE v.j ? e.id OR e.id IN ('a2a_tot', 'a3a_tot', 'b2_tot')
",
        b4 = pn("b4_tot"),
        b5 = pn("b5_tot"),
        vic = pn("victims"),
        a2a = at_least_breakdowns("a2a"),
        a3a = at_least_breakdowns("a3a"),
        b2 = at_least_breakdowns("b2"),
        vb4 = n("b4_tot"),
        vb5 = n("b5_tot"),
        vb3 = n("b3_tot"),
        ind = n("indaffected"),
    )
}

const BREAKDOWN_TOTALS: &[&str] = &["a2a_tot", "a3a_tot", "b2_tot"];
const HUMAN_SRC: &str = "SELECT fr.rec_uuid, fr.event_date, hm.humaneff_id, hm.value FROM fr \
JOIN dmg.human hm ON hm.record_id = fr.rec_uuid WHERE hm.value > 0 AND hm.humaneff_id NOT LIKE '%%=%%'";

fn facts(target: &str, f: &Filters, currency: &str) -> (String, Vec<P>) {
    let mut p = vec![];
    match target {
        "assets" => {
            let mut c = vec!["(d.total > 0 OR d.damaged > 0 OR d.destroyed > 0)".to_string()];
            any_clause("s.id", &f.sector_ids, &mut c, &mut p);
            if some(&f.asset_ids).is_some() {
                any_clause("a.id", &f.asset_ids, &mut c, &mut p);
            } else {
                c.push("a.kind = 'asset'".into()); // rule A (migration 011): only physical assets make the totals
            }
            (
                format!(
                    "SELECT fr.rec_uuid, fr.event_date, d.asset_id AS fact_id, a.id AS item_id, a.name AS item,
                      a.measure AS item_measure, s.id AS sector_id, s.name AS sector,
                      -- stored as real: summed as real they kept ~7 digits (COL economic loss 297k USD off)
                      d.total::float8 AS total, d.damaged::float8 AS damaged, d.destroyed::float8 AS destroyed,
                      d.economic::float8 AS economic,
                      CASE WHEN d.damaged IS NULL AND d.destroyed IS NULL THEN NULL
                           ELSE COALESCE(d.damaged, 0)::float8 + COALESCE(d.destroyed, 0) END AS damaged_destroyed
               FROM fr JOIN dmg.damages d ON d.record_id = fr.rec_uuid
               JOIN dmg.assets a ON a.id = d.asset_id
               JOIN dmg.sectors s ON s.id = a.sector_id
               WHERE {}",
                    c.join(" AND ")
                ),
                p,
            )
        }
        "human" => {
            let Some(ids) = some(&f.humaneff_ids) else {
                return (
                    format!(
                        "SELECT h.rec_uuid, h.event_date, h.humaneff_id AS fact_id, he.id AS item_id,
                          COALESCE(he.name, left(he.description, 40), he.id) AS item,
                          he.type::text AS item_type, h.value
                   FROM ({}) h
                   JOIN dmg.humaneff he ON he.id = h.humaneff_id
                   WHERE h.value > 0",
                        headline_human_sql(HUMAN_SRC)
                    ),
                    p,
                );
            };
            let totals: Vec<String> = ids.iter().filter(|i| BREAKDOWN_TOTALS.contains(&i.as_str())).cloned().collect();
            let others: Vec<String> = ids.iter().filter(|i| !BREAKDOWN_TOTALS.contains(&i.as_str())).cloned().collect();
            let mut parts = vec![];
            if !others.is_empty() {
                let mut c = vec!["hm.value > 0".to_string()];
                any_clause("he.id", &Some(others), &mut c, &mut p);
                parts.push(format!(
                    "SELECT fr.rec_uuid, fr.event_date, hm.humaneff_id AS fact_id, he.id AS item_id,
                      COALESCE(he.name, left(he.description, 40), he.id) AS item,
                      he.type::text AS item_type, hm.value
               FROM fr JOIN dmg.human hm ON hm.record_id = fr.rec_uuid
               JOIN dmg.humaneff he ON he.id = hm.humaneff_id
               WHERE {}",
                    c.join(" AND ")
                ));
            }
            if !totals.is_empty() {
                parts.push(format!(
                    "SELECT h.rec_uuid, h.event_date, h.humaneff_id AS fact_id, he.id AS item_id,
                          COALESCE(he.name, left(he.description, 40), he.id) AS item,
                          he.type::text AS item_type, h.value
                   FROM ({}) h
                   JOIN dmg.humaneff he ON he.id = h.humaneff_id
                   WHERE h.value > 0 AND h.humaneff_id = ANY(%s)",
                    headline_human_sql(HUMAN_SRC)
                ));
                p.push(P::TextArr(totals));
            }
            (parts.join("\nUNION ALL\n"), p)
        }
        "sectors" => {
            let mut c = vec!["fr.duration > 0".to_string()];
            any_clause("s.id", &f.sector_ids, &mut c, &mut p);
            (
                format!(
                    "SELECT DISTINCT fr.rec_uuid, fr.event_date, s.id AS fact_id, s.id AS item_id, s.name AS item,
                      fr.duration AS value
               FROM fr JOIN dmg.damages d ON d.record_id = fr.rec_uuid
               JOIN dmg.assets a ON a.id = d.asset_id
               JOIN dmg.sectors s ON s.id = a.sector_id
               WHERE {}",
                    c.join(" AND ")
                ),
                p,
            )
        }
        "records" => (
            "SELECT fr.rec_uuid, fr.event_date, fr.rec_uuid AS fact_id,
                     'records' AS item_id, 'Number of Records' AS item
              FROM fr"
                .into(),
            p,
        ),
        "economic" => {
            let col = currency_col(currency);
            (
                format!(
                    "SELECT fr.rec_uuid, fr.event_date, fr.rec_uuid AS fact_id,
                      'economic' AS item_id, 'Total Economic Damage' AS item, fr.{col}::float8 AS value
               FROM fr WHERE fr.{col} > 0"
                ),
                p,
            )
        }
        _ => (
            // dsi: one row per record with its 7 indicators, six precomputed in dmg.record_dsi (migration 016)
            "SELECT fr.rec_uuid, fr.event_date, fr.rec_uuid AS fact_id,
                     'dsi' AS item_id, 'Disaster Severity Index' AS item,
                     COALESCE(x.affected_population, 0) AS affected_population,
                     COALESCE(x.mortality_missing, 0) AS mortality_missing,
                     COALESCE(x.affected_crop_area, 0) AS affected_crop_area,
                     COALESCE(x.crop_failure_area, 0) AS crop_failure_area,
                     COALESCE(x.collapsed_houses, 0) AS collapsed_houses,
                     COALESCE(x.damaged_houses, 0) AS damaged_houses,
                     COALESCE(fr.eff_econusd, 0)::float8 AS direct_economic_loss
              FROM fr LEFT JOIN dmg.record_dsi x ON x.record_id = fr.rec_uuid"
                .into(),
            p,
        ),
    }
}

fn currency_col(c: &str) -> &'static str {
    CURRENCIES.iter().find(|(k, _)| *k == c).map(|(_, v)| *v).unwrap_or("eff_econusd")
}

fn aggregates(target: &str, metric: &str) -> Vec<String> {
    match target {
        "assets" => {
            let mut v: Vec<String> = DAMAGE_METRICS.iter().map(|m| format!("SUM(k.{m}) AS {m}")).collect();
            v.push(format!("SUM(k.{metric}) AS value"));
            v.push("COUNT(DISTINCT k.rec_uuid) AS records_count".into());
            v
        }
        "human" => vec!["SUM(k.value) AS value".into(), "COUNT(DISTINCT k.rec_uuid) AS records_count".into()],
        "records" => vec!["COUNT(DISTINCT k.rec_uuid) AS value".into()],
        "dsi" => DSI_WEIGHTS.iter().map(|(i, _)| format!("SUM(k.{i}) AS {i}")).collect(),
        _ => vec!["SUM(k.value) AS value".into()],
    }
}

/// Value columns of a target's fact rows (what `aggregates` adds up).
fn value_cols(target: &str) -> Vec<&'static str> {
    match target {
        "assets" => DAMAGE_METRICS.to_vec(),
        "records" => vec![],
        "dsi" => DSI_WEIGHTS.iter().map(|(i, _)| *i).collect(),
        _ => vec!["value"],
    }
}

/// Max or average over the records of a group: each record's values are first added up in the group
/// (`inner` groups by the group columns and rec_uuid), then the group takes MAX / AVG of them.
fn per_record_aggregates(target: &str, metric: &str, func: &str) -> Vec<String> {
    let mut v: Vec<String> = value_cols(target).iter().map(|c| format!("{func}(k.{c}) AS {c}")).collect();
    if target == "assets" {
        v.push(format!("{func}(k.{metric}) AS value"));
    }
    if target == "assets" || target == "human" {
        v.push("COUNT(DISTINCT k.rec_uuid) AS records_count".into());
    }
    v
}

fn item_extra(target: &str) -> &'static [&'static str] {
    match target {
        "assets" => &["item_measure", "sector_id", "sector"],
        "human" => &["item_type"],
        _ => &[],
    }
}

pub fn id_field(target: &str) -> &'static str {
    if target == "human" { "humaneff_id" } else { "asset_id" }
}

// ------------------------------------------------------------- query core

pub struct An<'a> {
    pub db: &'a Db,
    pub cat: &'a str,
    pub hips: Arc<Hips>,
}

impl<'a> An<'a> {
    pub async fn new(db: &'a Db, cat: &'a str) -> R<An<'a>> {
        Ok(An { db, cat, hips: hips_index(db, cat).await? })
    }
}

fn regions(reg_id: &str, currency: &str, target: &str) -> R<Vec<String>> {
    let regs = regions_of(reg_id);
    if regs.is_empty() {
        return bad("reg_id is required");
    }
    if target == "economic" && currency == "lcu" && regs.len() > 1 {
        return bad("local currencies cannot be added across regions: use currency=usd with several regions");
    }
    Ok(regs)
}

impl An<'_> {
    fn hips_filter(&self, f: &Filters) -> Option<Vec<String>> {
        let ids = some(&f.hips_ids)?;
        let set: BTreeSet<String> = ids.iter().flat_map(|h| self.hips.descendants(h)).collect();
        Some(set.into_iter().collect())
    }

    fn records_cte(&self, reg_id: &str, f: &Filters, with_dates: bool) -> R<(String, Vec<P>)> {
        let ed = event_date_expr();
        let mut wh = vec!["r.reg_id = ANY(%s)".to_string(), "r.status = 'published'".into()];
        let mut p = vec![P::TextArr(regions(reg_id, "usd", "")?)];
        if with_dates && let Some(d) = f.date_from.as_ref().filter(|d| !d.is_empty()) {
            wh.push(format!("{ed} >= %s::date"));
            p.push(P::from(d.as_str()));
        }
        if with_dates && let Some(d) = f.date_to.as_ref().filter(|d| !d.is_empty()) {
            wh.push(format!("{ed} <= %s::date"));
            p.push(P::from(d.as_str()));
        }
        if let Some(h) = self.hips_filter(f) {
            wh.push("EXISTS (SELECT 1 FROM dmg.groupsrecord gr WHERE gr.record_id = r.rec_uuid AND gr.grp_id = ANY(%s))".into());
            p.push(P::TextArr(h));
        }
        if some(&f.geo_ids).is_some() {
            wh.push("EXISTS (SELECT 1 FROM dmg.georecord g WHERE g.record_id = r.rec_uuid AND g.geogra_id LIKE ANY(%s))".into());
            p.push(P::TextArr(geo_patterns(f)));
        }
        Ok((
            format!(
                "fr AS MATERIALIZED (
                 SELECT r.rec_uuid, r.serial, r.duration, r.eff_econusd, r.eff_econlcu, {ed} AS event_date
                 FROM dmg.records r WHERE {})",
                wh.join(" AND ")
            ),
            p,
        ))
    }
}

fn geo_patterns(f: &Filters) -> Vec<String> {
    f.geo_ids.iter().flatten().map(|g| format!("{}%", g.replace(['%', '_'], ""))).collect()
}

fn check(target: &str, metric: &str, currency: &str, bucket: Option<&str>) -> R<()> {
    if !TARGETS.contains(&target) {
        return bad(format!("target must be one of {}", TARGETS.join(", ")));
    }
    if !DAMAGE_METRICS.contains(&metric) {
        return bad(format!("metric must be one of {}", DAMAGE_METRICS.join(", ")));
    }
    if !CURRENCIES.iter().any(|(k, _)| *k == currency) {
        return bad("currency must be usd or lcu");
    }
    if let Some(b) = bucket.filter(|b| !b.is_empty())
        && !TEMPORAL_BUCKETS.iter().any(|(k, _, _)| *k == b)
    {
        return bad(format!("temporal_bucket must be one of {}", TEMPORAL_BUCKETS.iter().map(|t| t.0).collect::<Vec<_>>().join(", ")));
    }
    Ok(())
}

fn bucket_sql(bucket: &str) -> String {
    TEMPORAL_BUCKETS.iter().find(|(k, _, _)| *k == bucket).map(|t| t.2).unwrap_or(TEMPORAL_BUCKETS[0].2).replace("{d}", "f.event_date")
}

pub struct Dims {
    pub hazard_level: Option<i64>,
    pub geo_level: Option<i64>,
    pub temporal_bucket: String,
    pub breakdown: bool,
    pub metric: String,
    pub currency: String,
}

impl Default for Dims {
    fn default() -> Self {
        Dims { hazard_level: None, geo_level: None, temporal_bucket: "month".into(), breakdown: true, metric: "total".into(), currency: "usd".into() }
    }
}

fn num(r: &Row, k: &str) -> Option<f64> {
    r.get(k).and_then(Value::as_f64)
}

fn str_of(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    }
}

impl An<'_> {
    /// Grouped totals of one target. `by` is any of "hazard", "geography", "time"; `breakdown` adds
    /// the target's item (asset, human effect, sector...) to the group.
    pub async fn aggregate(&self, target: &str, reg_id: &str, f: &Filters, by: &[&str], d: &Dims) -> R<Vec<Row>> {
        check(target, &d.metric, &d.currency, Some(&d.temporal_bucket))?;
        if let Some(a) = f.agg.as_deref().filter(|a| !AGGS.contains(a)) {
            return bad(format!("agg must be one of {}, got '{a}'", AGGS.join(", ")));
        }
        regions(reg_id, &d.currency, target)?;
        let (cte, mut p) = self.records_cte(reg_id, f, true)?;
        let (facts_sql, fp) = facts(target, f, &d.currency);
        p.extend(fp);
        let mut keys: Vec<(&str, String)> = vec![];
        let mut joins: Vec<String> = vec![];
        // a hazard or geography level maps several links of one record to the same key: only then can rows
        // repeat (groupsrecord / georecord are unique per record), so only then the costly DISTINCT
        let mut coarse = false;
        if by.contains(&"hazard") {
            let cat_ids: Vec<String> = self.hips_filter(f).unwrap_or_else(|| self.hips.rows.keys().cloned().collect());
            joins.push("LEFT JOIN dmg.groupsrecord h ON h.record_id = f.rec_uuid AND h.grp_id = ANY(%s)".into());
            p.push(P::TextArr(cat_ids.clone()));
            match d.hazard_level.filter(|l| *l != 0) {
                Some(lv) => {
                    coarse = true;
                    let mapping: Map<String, Value> = cat_ids.iter().map(|h| (h.clone(), json!(self.hips.ancestor_at(h, lv)))).collect();
                    // one JSON object, not a joined mapping (the planner rescanned it once per row)
                    joins.push("LEFT JOIN LATERAL (SELECT %s::jsonb ->> h.grp_id AS anc) m ON true".into());
                    p.push(P::Text(Value::Object(mapping).to_string()));
                    keys.push(("hips_key", "m.anc".into()));
                }
                None => keys.push(("hips_key", "h.grp_id".into())),
            }
        }
        if by.contains(&"geography") {
            let mut j = "LEFT JOIN dmg.georecord g ON g.record_id = f.rec_uuid".to_string();
            if some(&f.geo_ids).is_some() {
                j += " AND g.geogra_id LIKE ANY(%s)";
                p.push(P::TextArr(geo_patterns(f)));
            }
            joins.push(j);
            let key = match d.geo_level {
                None => "g.geogra_id".to_string(),
                Some(lv) => {
                    coarse = true;
                    format!("left(g.geogra_id, {})", (lv + 1) * GUUID_SEGMENT as i64)
                }
            };
            keys.push(("geo_key", key));
        }
        if by.contains(&"time") {
            keys.push(("bucket", bucket_sql(&d.temporal_bucket)));
        }
        let mut item_cols: Vec<&str> = vec![];
        if d.breakdown && !f.combine {
            item_cols.extend(["item_id", "item"]);
            item_cols.extend(item_extra(target));
        }
        let group_cols: Vec<&str> = keys.iter().map(|(k, _)| *k).chain(item_cols.iter().copied()).collect();
        let mut selects: Vec<String> = group_cols.iter().map(|c| format!("k.{c}")).collect();
        let func = match f.agg.as_deref() {
            Some("max") if target != "records" => Some("MAX"),
            Some("avg") if target != "records" => Some("AVG"),
            _ => None,
        };
        match func {
            Some(func) => selects.extend(per_record_aggregates(target, &d.metric, func)),
            None => selects.extend(aggregates(target, &d.metric)),
        }
        let key_list = keys.iter().map(|(k, e)| format!("{e} AS {k}")).collect::<Vec<_>>().join(", ");
        let mut source = if coarse {
            format!("(SELECT DISTINCT {key_list}, f.*\n                      FROM facts f {}) k", joins.join(" "))
        } else if !joins.is_empty() {
            format!("(SELECT {key_list}, f.*\n                      FROM facts f {}) k", joins.join(" "))
        } else if !keys.is_empty() {
            format!("(SELECT {key_list}, f.* FROM facts f) k")
        } else {
            "facts k".into()
        };
        if func.is_some() {
            // each record's values added up within the group first, then MAX / AVG over the records
            let inner_keys: Vec<String> = group_cols.iter().map(|c| format!("k.{c}")).chain(["k.rec_uuid".to_string()]).collect();
            let sums = value_cols(target).iter().map(|c| format!("SUM(k.{c}) AS {c}")).collect::<Vec<_>>().join(", ");
            source = format!("(SELECT {keys}, {sums} FROM {source} GROUP BY {keys}) k", keys = inner_keys.join(", "));
        }
        let group = if group_cols.is_empty() {
            String::new()
        } else {
            format!("GROUP BY {}", group_cols.iter().map(|c| format!("k.{c}")).collect::<Vec<_>>().join(", "))
        };
        let sql = format!(
            "WITH {cte}, facts AS ({facts_sql})
              SELECT {} FROM {source}
              {group}",
            selects.join(", ")
        );
        let mut rows = self.db.all(&sql, &p).await?;
        if group_cols.is_empty()
            && let Some(first) = rows.first_mut()
            && first.values().all(Value::is_null)
        {
            for (k, v) in first.iter_mut() {
                if k == "value" || k == "records_count" {
                    *v = json!(0);
                }
            }
        }
        self.label(&mut rows, target, by).await?;
        if target == "dsi" {
            dsi_score(&mut rows);
        }
        Ok(rows)
    }

    /// Replaces the raw group keys with DIX_4's field names and display labels.
    async fn label(&self, rows: &mut [Row], target: &str, by: &[&str]) -> R<()> {
        if by.contains(&"hazard") {
            for r in rows.iter_mut() {
                let key = r.shift_remove("hips_key").unwrap_or(Value::Null);
                let h = key.as_str().and_then(|k| self.hips.get(k));
                r.insert("hips_id".into(), h.map(|h| h["id"].clone()).unwrap_or(Value::Null));
                r.insert("hips_code".into(), h.map(|h| h["code"].clone()).unwrap_or(Value::Null));
                r.insert("hips_name".into(), h.map(Hips::label).unwrap_or(json!("hazard not specified")));
            }
        }
        if by.contains(&"geography") {
            let ids: Vec<String> = rows.iter().filter_map(|r| r.get("geo_key").and_then(Value::as_str).map(str::to_string)).collect::<BTreeSet<_>>().into_iter().collect();
            let names = unit_names(self.db, ids).await?;
            for r in rows.iter_mut() {
                let key = r.shift_remove("geo_key").unwrap_or(Value::Null);
                let g = key.as_str().and_then(|k| names.get(k));
                let name = match (g, &key) {
                    (Some(g), _) => g.get("name").cloned().unwrap_or(Value::Null),
                    (None, Value::Null) => json!("location not specified"),
                    (None, k) => k.clone(),
                };
                r.insert("geo_id".into(), key.clone());
                r.insert("geo_name".into(), name);
                r.insert("geo_lay_id".into(), g.and_then(|g| g.get("lay_id").cloned()).unwrap_or(Value::Null));
            }
        }
        for r in rows.iter_mut() {
            if let Some(id) = r.shift_remove("item_id") {
                r.insert(id_field(target).into(), id);
                let item = r.shift_remove("item").unwrap_or(Value::Null);
                r.insert("asset".into(), item);
                if let Some(m) = r.shift_remove("item_measure") {
                    r.insert("asset_measure".into(), m);
                }
                if let Some(t) = r.shift_remove("item_type") {
                    r.insert("type".into(), t);
                }
            }
        }
        Ok(())
    }
}

/// Max-Min normalizes each indicator across the rows and weight-sums them into `value`.
fn dsi_score(rows: &mut [Row]) {
    let mut bounds: HashMap<&str, (f64, f64)> = HashMap::new();
    for (ind, _) in DSI_WEIGHTS {
        let values: Vec<f64> = rows.iter().map(|r| num(r, ind).unwrap_or(0.0)).collect();
        let lo = values.iter().copied().fold(f64::INFINITY, f64::min);
        let hi = values.iter().copied().fold(f64::NEG_INFINITY, f64::max);
        bounds.insert(ind, if values.is_empty() { (0.0, 0.0) } else { (lo, hi) });
    }
    for r in rows.iter_mut() {
        let mut total = 0.0;
        for (ind, w) in DSI_WEIGHTS {
            let raw = num(r, ind).unwrap_or(0.0);
            r.insert(ind.to_string(), json!(raw));
            let (lo, hi) = bounds[ind];
            total += w * (if hi == lo { 0.0 } else { (raw - lo) / (hi - lo) });
        }
        r.insert("value".into(), json!(total));
    }
}

// ------------------------------------------------------- timeseries gaps

fn step_unit(bucket: &str) -> Option<&'static str> {
    match bucket {
        "month" | "year_month" => Some("month"),
        "year" => Some("year"),
        "year_month_day" => Some("day"),
        _ => None,
    }
}

fn bucket_label(bucket: &str, d: NaiveDate) -> String {
    match bucket {
        "year" => d.year().to_string(),
        "year_month" => d.format("%Y-%m").to_string(),
        _ => d.format("%Y-%m-%d").to_string(), // month (a date) and year_month_day
    }
}

fn start_of(d: NaiveDate, unit: &str) -> NaiveDate {
    match unit {
        "day" => d,
        "year" => NaiveDate::from_ymd_opt(d.year(), 1, 1).unwrap(),
        _ => NaiveDate::from_ymd_opt(d.year(), d.month(), 1).unwrap(),
    }
}

fn step(d: NaiveDate, unit: &str) -> NaiveDate {
    match unit {
        "day" => d.succ_opt().unwrap_or(d),
        "year" => d.with_year(d.year() + 1).unwrap_or(d),
        _ => {
            if d.month() == 12 {
                NaiveDate::from_ymd_opt(d.year() + 1, 1, d.day()).unwrap_or(d)
            } else {
                d.with_month(d.month() + 1).unwrap_or(d)
            }
        }
    }
}

/// Adds the missing period buckets between date_from and date_to for every item that has data, with
/// null values - a quiet month shows as a gap, not as missing axis. Seasonal buckets are left as they are.
fn fill_gaps(rows: Vec<Row>, bucket: &str, date_from: Option<&str>, date_to: Option<&str>, id_field: &str) -> Vec<Row> {
    let (Some(unit), Some(df), Some(dt)) = (step_unit(bucket), date_from.filter(|x| !x.is_empty()), date_to.filter(|x| !x.is_empty())) else {
        return rows;
    };
    if rows.is_empty() {
        return rows;
    }
    let (Ok(start), Ok(end)) = (NaiveDate::parse_from_str(df, "%Y-%m-%d"), NaiveDate::parse_from_str(dt, "%Y-%m-%d")) else {
        return rows;
    };
    if start > end {
        return rows;
    }
    let item_fields = ["bucket", id_field, "asset", "asset_measure", "sector_id", "sector", "type"];
    let value_fields: Vec<String> = rows[0].keys().filter(|k| !item_fields.contains(&k.as_str())).cloned().collect();
    let key_of = |v: Option<&Value>| v.map(|x| x.to_string()).unwrap_or_else(|| "null".into());
    let mut items: IndexMap<String, Map<String, Value>> = IndexMap::new();
    let mut existing: HashMap<(String, String), Row> = HashMap::new();
    for r in &rows {
        let id = key_of(r.get(id_field));
        items.entry(id.clone()).or_insert_with(|| {
            item_fields.iter().filter(|k| **k != "bucket").filter_map(|k| r.get(*k).map(|v| (k.to_string(), v.clone()))).collect()
        });
        existing.insert((str_of(r.get("bucket")), id), r.clone());
    }
    let mut out = vec![];
    let (mut d, stop) = (start_of(start, unit), start_of(end, unit));
    while d <= stop {
        let label = bucket_label(bucket, d);
        for (id, item) in &items {
            match existing.get(&(label.clone(), id.clone())) {
                Some(r) => out.push(r.clone()),
                None => {
                    let mut r = Map::new();
                    r.insert("bucket".into(), json!(label));
                    r.extend(item.clone());
                    for v in &value_fields {
                        r.insert(v.clone(), Value::Null);
                    }
                    out.push(r);
                }
            }
        }
        let next = step(d, unit);
        if next == d {
            break;
        }
        d = next;
    }
    out
}

// ------------------------------------------------------- response shapes

/// Python's sort key (value is None, -(value or 0)): numbers first, largest first.
fn by_value(a: &Row, b: &Row) -> Ordering {
    let k = |r: &Row| {
        let v = num(r, "value");
        (v.is_none(), -(v.unwrap_or(0.0)))
    };
    let (x, y) = (k(a), k(b));
    x.0.cmp(&y.0).then(x.1.partial_cmp(&y.1).unwrap_or(Ordering::Equal))
}

fn rank(mut rows: Vec<Row>, top: Option<usize>) -> Vec<Row> {
    rows.sort_by(by_value);
    if let Some(t) = top {
        rows.truncate(t);
    }
    rows
}

fn null_last_then(a: &Row, b: &Row, id: &str, name: &str) -> Ordering {
    let ka = (a.get(id).is_none_or(Value::is_null), str_of(a.get(name)), str_of(a.get("asset")));
    let kb = (b.get(id).is_none_or(Value::is_null), str_of(b.get(name)), str_of(b.get("asset")));
    ka.cmp(&kb)
}

impl An<'_> {
    /// One row per (geography, item); all geographies by name (map) or the `top` N by value (chart).
    pub async fn by_geography(&self, target: &str, reg_id: &str, f: &Filters, geo_level: Option<i64>, top: Option<i64>, metric: &str, currency: &str) -> R<Vec<Row>> {
        let d = Dims { geo_level, metric: metric.into(), currency: currency.into(), ..Default::default() };
        let mut rows = self.aggregate(target, reg_id, f, &["geography"], &d).await?;
        if let Some(t) = top.filter(|t| *t > 0) {
            return Ok(rank(rows, Some(t as usize)));
        }
        rows.sort_by(|a, b| null_last_then(a, b, "geo_id", "geo_name"));
        Ok(rows)
    }

    /// One row per (hazard, item); hazard_level 1=Type, 2=Cluster, 3=Specific Hazard, else as recorded.
    pub async fn by_hips(&self, target: &str, reg_id: &str, f: &Filters, hazard_level: Option<i64>, metric: &str, currency: &str) -> R<Vec<Row>> {
        let d = Dims { hazard_level, metric: metric.into(), currency: currency.into(), ..Default::default() };
        let mut rows = self.aggregate(target, reg_id, f, &["hazard"], &d).await?;
        rows.sort_by(|a, b| null_last_then(a, b, "hips_id", "hips_name"));
        Ok(rows)
    }

    /// One row per (bucket, item); period buckets are gap-filled between date_from and date_to.
    pub async fn timeseries(&self, target: &str, reg_id: &str, f: &Filters, bucket: &str, metric: &str, currency: &str) -> R<Vec<Row>> {
        let d = Dims { temporal_bucket: bucket.into(), metric: metric.into(), currency: currency.into(), ..Default::default() };
        let mut rows = self.aggregate(target, reg_id, f, &["time"], &d).await?;
        rows.sort_by(|a, b| (str_of(a.get("bucket")), str_of(a.get("asset"))).cmp(&(str_of(b.get("bucket")), str_of(b.get("asset")))));
        Ok(fill_gaps(rows, bucket, f.date_from.as_deref(), f.date_to.as_deref(), id_field(target)))
    }

    /// Flat paginated table, one row per combination of the active dimensions (hazard_level,
    /// geo_level, temporal_bucket - any mix; none = leaf geography), ordered by labels or value.
    #[allow(clippy::too_many_arguments)]
    pub async fn table(
        &self,
        target: &str,
        reg_id: &str,
        f: &Filters,
        hazard_level: Option<i64>,
        geo_level: Option<i64>,
        bucket: Option<&str>,
        limit: i64,
        offset: i64,
        order: &str,
        metric: &str,
        currency: &str,
    ) -> R<Value> {
        let hazard_level = hazard_level.filter(|h| *h != 0);
        let bucket = bucket.filter(|b| !b.is_empty());
        let (mut by, mut columns) = (vec![], vec![]);
        if hazard_level.is_some() {
            by.push("hazard");
            columns.push("HIPS");
        }
        if geo_level.is_some() || !(hazard_level.is_some() || bucket.is_some()) {
            by.push("geography");
            columns.push("Geographic levels");
        }
        if bucket.is_some() {
            by.push("time");
            columns.push("Temporality");
        }
        // several human effects not added together (no combine): one row per group and effect, the
        // effect in a last column, so they are never summed into one value
        // (assets likewise: several asset_ids, one row per group and asset)
        let several = |ids: &Option<Vec<String>>| ids.as_ref().is_some_and(|v| v.len() > 1);
        let per_item = !f.combine
            && ((target == "human" && several(&f.humaneff_ids)) || (target == "assets" && several(&f.asset_ids)));
        if per_item {
            columns.push(if target == "human" { "Human effect" } else { "Asset" });
        }
        let d = Dims {
            hazard_level,
            geo_level,
            temporal_bucket: bucket.unwrap_or("month").into(),
            breakdown: per_item,
            metric: metric.into(),
            currency: currency.into(),
        };
        let rows = self.aggregate(target, reg_id, f, &by, &d).await?;
        let label = |dim: &str| match dim {
            "hazard" => "hips_name",
            "geography" => "geo_name",
            _ => "bucket",
        };
        let mut keyed: Vec<Row> = rows
            .iter()
            .map(|r| {
                let mut parts: Vec<Value> = by.iter().map(|dim| r.get(label(dim)).cloned().unwrap_or(Value::Null)).collect();
                let mut ids: Vec<Value> = by
                    .iter()
                    .map(|dim| match *dim {
                        "hazard" => r.get("hips_id").cloned().unwrap_or(Value::Null),
                        "geography" => r.get("geo_id").cloned().unwrap_or(Value::Null),
                        _ => r.get("bucket").cloned().unwrap_or(Value::Null),
                    })
                    .collect();
                if per_item {
                    let id = if target == "human" { "humaneff_id" } else { "asset_id" };
                    parts.push(r.get("asset").cloned().unwrap_or(Value::Null));
                    ids.push(r.get(id).cloned().unwrap_or(Value::Null));
                }
                json!({"parts": parts, "value": r.get("value"), "ids": ids}).as_object().cloned().unwrap()
            })
            .collect();
        if order == "value" || target == "dsi" {
            keyed.sort_by(by_value);
        } else {
            let k = |r: &Row| -> Vec<String> {
                r["parts"].as_array().unwrap().iter().map(|p| if p.is_null() { "~".to_string() } else { str_of(Some(p)) }).collect()
            };
            keyed.sort_by_key(k);
        }
        let total = keyed.len();
        let page: Vec<Row> = keyed.into_iter().skip(offset.max(0) as usize).take(limit.max(0) as usize).collect();
        Ok(json!({"total_count": total, "columns": columns, "rows": page}))
    }

    /// Cross of two dimensions ("geography", "hazard", "time"; two different ones) with the same groups as
    /// the other answers (hazard_level, geo_level, temporal_bucket, filters). Geography and hazard keep their
    /// `top` groups by total, the rest merged into one 'Other' group; with a geo_level, what is recorded at a
    /// coarser level (or with no place) is one 'Not disaggregated' group, as in geography_distribution.
    /// With time, the rows are a time series per group - {bucket, asset_id, asset, value}, gap-filled like
    /// `timeseries` (asset_id "_other" / "_nd" for the merged groups) - so a client reads them as one;
    /// geography x hazard gives {geo_id, geo_name, hips_id, hips_name, value} with `geo_other`,
    /// `not_disaggregated` and `hips_other` marking the merged groups.
    #[allow(clippy::too_many_arguments)]
    pub async fn cross(
        &self,
        target: &str,
        reg_id: &str,
        f: &Filters,
        dims: &[String],
        hazard_level: Option<i64>,
        geo_level: Option<i64>,
        bucket: &str,
        top: usize,
        metric: &str,
        currency: &str,
    ) -> R<Vec<Value>> {
        let mut by: Vec<&str> = vec![];
        for d in ["hazard", "geography", "time"] {
            if dims.iter().any(|x| x == d) {
                by.push(d);
            }
        }
        if by.len() != 2 || dims.len() != 2 {
            return bad("dims must be two of geography, hazard, time (e.g. geography,time)");
        }
        let d = Dims {
            hazard_level: hazard_level.filter(|h| *h != 0),
            geo_level,
            temporal_bucket: bucket.into(),
            breakdown: false,
            metric: metric.into(),
            currency: currency.into(),
        };
        let rows = self.aggregate(target, reg_id, f, &by, &d).await?;
        let val = |r: &Row| num(r, "value").unwrap_or(0.0);

        // each geography / hazard group -> its kept key, or "_other" / "_nd"
        let width = geo_level.map(|lv| ((lv + 1) * GUUID_SEGMENT as i64) as usize);
        let geo_raw = |r: &Row| -> String {
            match r.get("geo_id").and_then(Value::as_str) {
                Some(g) if width.is_none_or(|w| g.chars().count() == w) => g.to_string(),
                Some(_) | None if width.is_some() => "_nd".into(),
                _ => String::new(), // location not specified, no level asked
            }
        };
        let hips_raw = |r: &Row| -> String { str_of(r.get("hips_id")) };
        let keep = |key_of: &dyn Fn(&Row) -> String| -> HashSet<String> {
            let mut totals: IndexMap<String, f64> = IndexMap::new();
            for r in &rows {
                let k = key_of(r);
                if k != "_nd" {
                    *totals.entry(k).or_insert(0.0) += val(r);
                }
            }
            let mut v: Vec<(String, f64)> = totals.into_iter().collect();
            v.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(Ordering::Equal));
            v.into_iter().take(top).map(|(k, _)| k).collect()
        };
        let geo_keep = by.contains(&"geography").then(|| keep(&geo_raw));
        let hips_keep = by.contains(&"hazard").then(|| keep(&hips_raw));
        let geo_key = |r: &Row| -> String {
            let k = geo_raw(r);
            if k == "_nd" || geo_keep.as_ref().is_some_and(|s| s.contains(&k)) { k } else { "_other".into() }
        };
        let hips_key = |r: &Row| -> String {
            let k = hips_raw(r);
            if hips_keep.as_ref().is_some_and(|s| s.contains(&k)) { k } else { "_other".into() }
        };

        // merge the rows of each (kept key, kept key) pair; the values combine as geography_distribution's
        let mut cells: IndexMap<(String, String), (Row, Vec<Row>)> = IndexMap::new();
        for r in &rows {
            let (a, b) = match (by[0], by[1]) {
                ("hazard", "geography") => (geo_key(r), hips_key(r)),
                ("hazard", _) => (hips_key(r), str_of(r.get("bucket"))),
                _ => (geo_key(r), str_of(r.get("bucket"))),
            };
            cells.entry((a, b)).or_insert_with(|| (r.clone(), vec![])).1.push(r.clone());
        }
        let combine = |rest: &[Row]| -> Value {
            let all_int = rest.iter().all(|r| r.get("value").is_none_or(|v| v.is_null() || v.is_i64() || v.is_u64()));
            let nums = || rest.iter().filter_map(|r| num(r, "value"));
            if f.agg.as_deref() == Some("max") && target != "records" {
                json!(nums().fold(f64::NEG_INFINITY, f64::max))
            } else if f.agg.as_deref() == Some("avg") && target != "records" {
                let v: Vec<f64> = nums().collect();
                json!(if v.is_empty() { 0.0 } else { py_sum(v.iter().copied()) / v.len() as f64 })
            } else if all_int {
                json!(rest.iter().map(|r| r.get("value").and_then(Value::as_i64).unwrap_or(0)).sum::<i64>())
            } else {
                json!(py_sum(rest.iter().map(|r| num(r, "value").unwrap_or(0.0))))
            }
        };
        let merged_name = |k: &str| match k {
            "_other" => json!("Other"),
            _ => json!("Not disaggregated"),
        };
        let mut out: Vec<Row> = vec![];
        for ((a, b), (first, group)) in cells {
            let value = combine(&group);
            let mut o = Map::new();
            if by.contains(&"time") {
                let (id, name) = if a.starts_with('_') {
                    (json!(a), merged_name(&a))
                } else if by[0] == "hazard" {
                    (first.get("hips_id").cloned().unwrap_or(Value::Null), first.get("hips_name").cloned().unwrap_or(Value::Null))
                } else {
                    (first.get("geo_id").cloned().unwrap_or(Value::Null), first.get("geo_name").cloned().unwrap_or(Value::Null))
                };
                o.insert("bucket".into(), json!(b));
                o.insert("asset_id".into(), if id.is_null() { json!("") } else { id });
                o.insert("asset".into(), name);
            } else {
                let geo_merged = a.starts_with('_');
                o.insert("geo_id".into(), if geo_merged { Value::Null } else { first.get("geo_id").cloned().unwrap_or(Value::Null) });
                o.insert("geo_name".into(), if geo_merged { merged_name(&a) } else { first.get("geo_name").cloned().unwrap_or(Value::Null) });
                if a == "_other" {
                    o.insert("geo_other".into(), json!(true));
                }
                if a == "_nd" {
                    o.insert("not_disaggregated".into(), json!(true));
                }
                let hips_merged = b == "_other";
                o.insert("hips_id".into(), if hips_merged { Value::Null } else { first.get("hips_id").cloned().unwrap_or(Value::Null) });
                o.insert("hips_name".into(), if hips_merged { json!("Other") } else { first.get("hips_name").cloned().unwrap_or(Value::Null) });
                if hips_merged {
                    o.insert("hips_other".into(), json!(true));
                }
            }
            o.insert("value".into(), value);
            out.push(o);
        }
        if by.contains(&"time") {
            out.sort_by(|a, b| str_of(a.get("bucket")).cmp(&str_of(b.get("bucket"))));
            out = fill_gaps(out, bucket, f.date_from.as_deref(), f.date_to.as_deref(), "asset_id");
        } else {
            out.sort_by(by_value);
        }
        Ok(out.into_iter().map(Value::Object).collect())
    }

    /// Top 10 geographies by value plus one 'Other' bar summing the rest (rn 1..11); with agg max or avg,
    /// 'Other' is the largest or the mean of the rest. With a geo_level, only the units of that level are
    /// ranked: what is recorded at a coarser level (or with no place) cannot be split among them and comes
    /// last, in one 'Not disaggregated' bar (`not_disaggregated: true`), combined the same way as 'Other'.
    pub async fn geography_distribution(&self, target: &str, reg_id: &str, f: &Filters, geo_level: Option<i64>, metric: &str, currency: &str) -> R<Vec<Value>> {
        let d = Dims { geo_level, breakdown: false, metric: metric.into(), currency: currency.into(), ..Default::default() };
        let ranked = rank(self.aggregate(target, reg_id, f, &["geography"], &d).await?, None);
        let (ranked, coarser): (Vec<Row>, Vec<Row>) = match geo_level {
            Some(lv) => {
                let width = ((lv + 1) * GUUID_SEGMENT as i64) as usize;
                ranked.into_iter().partition(|r| r.get("geo_id").and_then(Value::as_str).is_some_and(|g| g.chars().count() == width))
            }
            None => (ranked, vec![]),
        };
        let combine = |rest: &[Row]| -> Value {
            let all_int = rest.iter().all(|r| r.get("value").is_none_or(|v| v.is_null() || v.is_i64() || v.is_u64()));
            let nums = || rest.iter().filter_map(|r| num(r, "value"));
            if f.agg.as_deref() == Some("max") && target != "records" {
                json!(nums().fold(f64::NEG_INFINITY, f64::max))
            } else if f.agg.as_deref() == Some("avg") && target != "records" {
                let v: Vec<f64> = nums().collect();
                json!(if v.is_empty() { 0.0 } else { py_sum(v.iter().copied()) / v.len() as f64 })
            } else if all_int {
                json!(rest.iter().map(|r| r.get("value").and_then(Value::as_i64).unwrap_or(0)).sum::<i64>())
            } else {
                json!(py_sum(rest.iter().map(|r| num(r, "value").unwrap_or(0.0))))
            }
        };
        let mut out: Vec<Value> = ranked
            .iter()
            .take(10)
            .enumerate()
            .map(|(i, r)| json!({"label": r.get("geo_name"), "geo_id": r.get("geo_id"), "value": r.get("value"), "rn": i + 1}))
            .collect();
        if ranked.len() > 10 {
            out.push(json!({"label": "Other", "geo_id": null, "value": combine(&ranked[10..]), "rn": 11}));
        }
        if !coarser.is_empty() {
            let rn = out.len() + 1;
            out.push(json!({"label": "Not disaggregated", "geo_id": null, "value": combine(&coarser), "rn": rn, "not_disaggregated": true}));
        }
        Ok(out)
    }

    /// One number for the whole filtered set (what a Reports scenario reads per geography).
    pub async fn total(&self, target: &str, reg_id: &str, f: &Filters, metric: &str, currency: &str) -> R<Value> {
        if target == "dsi" {
            return bad("dsi is relative to a set of groups; use by-geography, by-hips or timeseries");
        }
        let d = Dims { breakdown: false, metric: metric.into(), currency: currency.into(), ..Default::default() };
        let row = self.aggregate(target, reg_id, f, &[], &d).await?.into_iter().next().unwrap_or_default();
        let mut out = Map::new();
        out.insert("target".into(), json!(target));
        out.insert("reg_id".into(), json!(reg_id));
        out.extend(row);
        Ok(Value::Object(out))
    }

    /// Assets target grouped by sector and asset (never mixing assets in one sum).
    pub async fn by_sector(&self, reg_id: &str, f: &Filters, metric: &str) -> R<Vec<Row>> {
        let d = Dims { metric: metric.into(), ..Default::default() };
        let mut rows = self.aggregate("assets", reg_id, f, &[], &d).await?;
        rows.sort_by(|a, b| (str_of(a.get("sector")), str_of(a.get("asset"))).cmp(&(str_of(b.get("sector")), str_of(b.get("asset")))));
        Ok(rows)
    }

    /// Human target grouped by effect; `sector` carries the effect type label as in DIX_4.
    pub async fn by_humaneffect(&self, reg_id: &str, f: &Filters) -> R<Vec<Row>> {
        let mut rows = self.aggregate("human", reg_id, f, &[], &Dims::default()).await?;
        for r in rows.iter_mut() {
            let t = str_of(r.get("type"));
            r.insert("sector".into(), json!(humaneff_type_label(&t)));
        }
        rows.sort_by(|a, b| (str_of(a.get("type")), str_of(a.get("asset"))).cmp(&(str_of(b.get("type")), str_of(b.get("asset")))));
        Ok(rows)
    }

    /// Everything stored as an effect of the given records.
    async fn record_effects(&self, rec_uuids: &[String]) -> R<IndexMap<String, Map<String, Value>>> {
        let mut out: IndexMap<String, Map<String, Value>> = rec_uuids
            .iter()
            .map(|u| {
                (u.clone(), json!({"human": [], "damages": [], "disruptions": [], "economic_usd": null, "economic_lcu": null, "other": null}).as_object().cloned().unwrap())
            })
            .collect();
        if rec_uuids.is_empty() {
            return Ok(out);
        }
        let ids = P::TextArr(rec_uuids.to_vec());
        let lists: [(&str, &str); 3] = [
            (
                "human",
                "SELECT h.record_id, h.humaneff_id AS id, COALESCE(he.name, he.description, h.humaneff_id) AS name,
                      h.value::float8 AS value
               FROM dmg.human h LEFT JOIN dmg.humaneff he ON he.id = h.humaneff_id
               WHERE h.record_id = ANY(%s) AND h.value IS NOT NULL ORDER BY h.record_id, h.humaneff_id",
            ),
            (
                "damages",
                "SELECT d.record_id, d.asset_id AS id, COALESCE(a.name, d.asset_id) AS name, s.name AS sector,
                      a.measure AS unit, d.total::float8 AS total, d.damaged::float8 AS damaged,
                      d.destroyed::float8 AS destroyed, d.economic::float8 AS economic
               FROM dmg.damages d LEFT JOIN dmg.assets a ON a.id = d.asset_id
               LEFT JOIN dmg.sectors s ON s.id = a.sector_id
               WHERE d.record_id = ANY(%s) ORDER BY d.record_id, a.sector_id, d.asset_id",
            ),
            (
                "disruptions",
                "SELECT x.record_id, x.sector_id AS id, COALESCE(s.name, x.sector_id) AS name, x.disruptnum::float8 AS value
               FROM dmg.disruptions x LEFT JOIN dmg.sectors s ON s.id = x.sector_id
               WHERE x.record_id = ANY(%s) ORDER BY x.record_id, x.sector_id",
            ),
        ];
        for (k, sql) in lists {
            for mut r in self.db.all(sql, std::slice::from_ref(&ids)).await? {
                let rec = str_of(r.shift_remove("record_id").as_ref());
                if let Some(Value::Array(a)) = out.get_mut(&rec).and_then(|e| e.get_mut(k)) {
                    a.push(Value::Object(r));
                }
            }
        }
        for r in self
            .db
            .all("SELECT rec_uuid, eff_econusd::float8 AS usd, eff_econlcu::float8 AS lcu, eff_other FROM dmg.records WHERE rec_uuid = ANY(%s)", &[ids])
            .await?
        {
            if let Some(e) = out.get_mut(&str_of(r.get("rec_uuid"))) {
                e.insert("economic_usd".into(), r.get("usd").cloned().unwrap_or(Value::Null));
                e.insert("economic_lcu".into(), r.get("lcu").cloned().unwrap_or(Value::Null));
                let other = r.get("eff_other").cloned().filter(|v| v.as_str().is_some_and(|t| !t.is_empty())).unwrap_or(Value::Null);
                e.insert("other".into(), other);
            }
        }
        Ok(out)
    }

    /// The records behind a target's figures for the filters, newest first, with the target's value
    /// per record (where it is one quantity) and the record's headline impacts.
    #[allow(clippy::too_many_arguments)]
    pub async fn records(&self, target: &str, reg_id: &str, f: &Filters, limit: i64, offset: i64, metric: &str, currency: &str, details: bool) -> R<Value> {
        check(target, metric, currency, None)?;
        regions(reg_id, currency, target)?;
        let (cte, mut p) = self.records_cte(reg_id, f, true)?;
        let (facts_sql, fp) = facts(target, f, currency);
        p.extend(fp);
        let one = match target {
            "assets" => f.asset_ids.as_ref().map(Vec::len) == Some(1),
            "human" => f.humaneff_ids.as_ref().map(Vec::len) == Some(1),
            "sectors" | "economic" => true,
            _ => false,
        };
        let value = if one {
            if target == "assets" { format!("SUM(k.{metric})") } else { "SUM(k.value)".into() }
        } else {
            "NULL".into()
        };
        p.push(P::Int(limit));
        p.push(P::Int(offset));
        let mut rows = self
            .db
            .all(
                &format!(
                    "WITH {cte}, facts AS ({facts_sql}),
                 per AS (SELECT k.rec_uuid, {value}::float8 AS value FROM facts k GROUP BY k.rec_uuid),
                 -- the page first, then its details: joining every record before the LIMIT took 10 s for COL
                 pg AS (SELECT per.rec_uuid, per.value, fr.event_date, fr.serial FROM per JOIN fr ON fr.rec_uuid = per.rec_uuid
                        ORDER BY fr.event_date DESC NULLS LAST, fr.serial LIMIT %s OFFSET %s)
            SELECT r.rec_uuid, r.serial, pg.event_date, r.sources, pg.value,
                   (SELECT string_agg(g.name, '; ' ORDER BY g.name) FROM dmg.groupsrecord gr
                      JOIN dmg.groups g ON g.id = gr.grp_id WHERE gr.record_id = r.rec_uuid) AS hazards,
                   (SELECT array_agg(g.id ORDER BY g.name) FROM dmg.groupsrecord gr
                      JOIN dmg.groups g ON g.id = gr.grp_id WHERE gr.record_id = r.rec_uuid) AS hazard_ids,
                   (SELECT string_agg(COALESCE(ld.fullname, ld.name), '; ') FROM dmg.georecord gg
                      JOIN geo.layer_data ld ON ld.guuid = gg.geogra_id WHERE gg.record_id = r.rec_uuid) AS places,
                   i.deaths::float8 AS deaths, i.missing::float8 AS missing, i.injured::float8 AS injured,
                   (i.directaffected + i.indirectaffected)::float8 AS affected, i.displaced::float8 AS displaced,
                   (SELECT count(*) FROM per) AS total_count
            FROM pg JOIN dmg.records r ON r.rec_uuid = pg.rec_uuid
            LEFT JOIN dmg.record_impacts i ON i.record_id = pg.rec_uuid
            ORDER BY pg.event_date DESC NULLS LAST, pg.serial"
                ),
                &p,
            )
            .await?;
        let total_count = match rows.first_mut() {
            Some(r) => r.shift_remove("total_count").unwrap_or(json!(0)),
            None if offset == 0 => json!(0),
            None => Box::pin(self.records(target, reg_id, f, 1, 0, metric, currency, false)).await?["total_count"].clone(),
        };
        for r in rows.iter_mut().skip(1) {
            r.shift_remove("total_count");
        }
        if details {
            let ids: Vec<String> = rows.iter().map(|r| str_of(r.get("rec_uuid"))).collect();
            let effects = self.record_effects(&ids).await?;
            for r in rows.iter_mut() {
                let e = effects.get(&str_of(r.get("rec_uuid"))).cloned().unwrap_or_default();
                r.insert("effects".into(), Value::Object(e));
            }
        }
        Ok(json!({"target": target, "total_count": total_count, "limit": limit, "offset": offset, "records": rows}))
    }

    /// SQL (and params) of the records `records()` lists, as (rec_uuid, n) rows in the list's order.
    pub fn matching_records_sql(&self, target: &str, reg_id: &str, f: &Filters, metric: &str, currency: &str) -> R<(String, Vec<P>)> {
        check(target, metric, currency, None)?;
        regions(reg_id, currency, target)?;
        let (cte, mut p) = self.records_cte(reg_id, f, true)?;
        let (facts_sql, fp) = facts(target, f, currency);
        p.extend(fp);
        Ok((
            format!(
                "WITH {cte}, facts AS ({facts_sql})
                SELECT m.rec_uuid, row_number() OVER (ORDER BY fr.event_date DESC NULLS LAST, r.serial, m.rec_uuid) AS n
                FROM (SELECT DISTINCT k.rec_uuid FROM facts k) m
                JOIN fr ON fr.rec_uuid = m.rec_uuid
                JOIN dmg.records r ON r.rec_uuid = m.rec_uuid"
            ),
            p,
        ))
    }

    /// First and last event date with data for the filters (ignoring the date filter itself).
    pub async fn date_range(&self, target: &str, reg_id: &str, f: &Filters, currency: &str) -> R<Value> {
        check(target, "total", currency, None)?;
        regions(reg_id, currency, target)?;
        let (cte, mut p) = self.records_cte(reg_id, f, false)?;
        let (facts_sql, fp) = facts(target, f, currency);
        p.extend(fp);
        let row = self
            .db
            .one(&format!("WITH {cte}, facts AS ({facts_sql}) SELECT min(event_date) AS min_date, max(event_date) AS max_date FROM facts"), &p)
            .await?
            .unwrap_or_default();
        Ok(json!({"min_date": row.get("min_date"), "max_date": row.get("max_date")}))
    }

    /// The published records of the region(s) passing the filters, as WHERE clauses on `r`
    /// (dmg.records); `skip` leaves one dimension's own selection out ("hips" or "geo").
    fn record_where(&self, reg_id: &str, f: &Filters, skip: &str) -> R<(Vec<String>, Vec<P>)> {
        let ed = event_date_expr();
        let mut wh = vec!["r.reg_id = ANY(%s)".to_string(), "r.status = 'published'".into()];
        let mut p = vec![P::TextArr(regions(reg_id, "usd", "")?)];
        if let Some(d) = f.date_from.as_ref().filter(|d| !d.is_empty()) {
            wh.push(format!("{ed} >= %s::date"));
            p.push(P::from(d.as_str()));
        }
        if let Some(d) = f.date_to.as_ref().filter(|d| !d.is_empty()) {
            wh.push(format!("{ed} <= %s::date"));
            p.push(P::from(d.as_str()));
        }
        if skip != "hips"
            && let Some(h) = self.hips_filter(f)
        {
            wh.push("EXISTS (SELECT 1 FROM dmg.groupsrecord gr0 WHERE gr0.record_id = r.rec_uuid AND gr0.grp_id = ANY(%s))".into());
            p.push(P::TextArr(h));
        }
        if skip != "geo" && some(&f.geo_ids).is_some() {
            wh.push("EXISTS (SELECT 1 FROM dmg.georecord g0 WHERE g0.record_id = r.rec_uuid AND g0.geogra_id LIKE ANY(%s))".into());
            p.push(P::TextArr(geo_patterns(f)));
        }
        Ok((wh, p))
    }

    /// Which choices of the query panel still give results with the rest of the query: the hazards,
    /// places and target items (human effects; sectors and assets) with data when that dimension's
    /// own selection is left out, and whether each target has data with the hazards, places and dates.
    /// Plain EXISTS / DISTINCT queries (no grouping or headline arithmetic), run together.
    pub async fn availability(&self, target: &str, reg_id: &str, f: &Filters, currency: &str) -> R<Value> {
        check(target, "total", currency, None)?;
        regions(reg_id, currency, target)?;
        let col = currency_col(currency);
        // a record with data for target `t`; `own` adds the target's item selection
        let has_data = |t: &str, own: bool, p: &mut Vec<P>| -> String {
            let mut c: Vec<String> = vec![];
            match t {
                "assets" => {
                    c.push("(d.total > 0 OR d.damaged > 0 OR d.destroyed > 0)".into());
                    if own {
                        any_clause("a.sector_id", &f.sector_ids, &mut c, p);
                    }
                    if own && some(&f.asset_ids).is_some() {
                        any_clause("a.id", &f.asset_ids, &mut c, p);
                    } else {
                        c.push("a.kind = 'asset'".into());
                    }
                    format!("EXISTS (SELECT 1 FROM dmg.damages d JOIN dmg.assets a ON a.id = d.asset_id WHERE d.record_id = r.rec_uuid AND {})", c.join(" AND "))
                }
                "human" => {
                    c.push("hm.value > 0".into());
                    if own && some(&f.humaneff_ids).is_some() {
                        any_clause("hm.humaneff_id", &f.humaneff_ids, &mut c, p);
                    } else {
                        c.push("hm.humaneff_id NOT LIKE '%%=%%'".into());
                    }
                    format!("EXISTS (SELECT 1 FROM dmg.human hm WHERE hm.record_id = r.rec_uuid AND {})", c.join(" AND "))
                }
                "sectors" => {
                    if own {
                        any_clause("a.sector_id", &f.sector_ids, &mut c, p);
                    }
                    c.insert(0, "d.record_id = r.rec_uuid".into());
                    format!("r.duration > 0 AND EXISTS (SELECT 1 FROM dmg.damages d JOIN dmg.assets a ON a.id = d.asset_id WHERE {})", c.join(" AND "))
                }
                "economic" => format!("r.{col} > 0"),
                _ => "true".into(),
            }
        };
        let mut queries: Vec<(&str, String, Vec<P>)> = vec![];
        // hazards and places: the query without its own hazard / place selection
        for (key, skip, join, id) in [
            ("hips_ids", "hips", "JOIN dmg.groupsrecord x ON x.record_id = r.rec_uuid", "x.grp_id"),
            ("geo_ids", "geo", "JOIN dmg.georecord x ON x.record_id = r.rec_uuid", "x.geogra_id"),
        ] {
            let (mut wh, mut p) = self.record_where(reg_id, f, skip)?;
            wh.push(has_data(target, true, &mut p));
            queries.push((key, format!("SELECT DISTINCT {id} AS id FROM dmg.records r {join} WHERE {}", wh.join(" AND ")), p));
        }
        // the target's items, without the target's own item selection
        let items = match target {
            "human" => Some(("SELECT DISTINCT hm.humaneff_id AS id FROM dmg.records r JOIN dmg.human hm ON hm.record_id = r.rec_uuid", "hm.value > 0")),
            "assets" => Some((
                "SELECT DISTINCT a.id AS id, a.sector_id FROM dmg.records r JOIN dmg.damages d ON d.record_id = r.rec_uuid JOIN dmg.assets a ON a.id = d.asset_id",
                "(d.total > 0 OR d.damaged > 0 OR d.destroyed > 0)",
            )),
            "sectors" => Some((
                "SELECT DISTINCT a.sector_id AS id, a.sector_id FROM dmg.records r JOIN dmg.damages d ON d.record_id = r.rec_uuid JOIN dmg.assets a ON a.id = d.asset_id",
                "r.duration > 0",
            )),
            _ => None,
        };
        if let Some((sql, cond)) = items {
            let (mut wh, p) = self.record_where(reg_id, f, "")?;
            wh.push(cond.into());
            queries.push(("items", format!("{sql} WHERE {}", wh.join(" AND ")), p));
        }
        // the targets: any record with data under the hazards, places and dates
        for t in TARGETS.iter().filter(|t| **t != "records") {
            let (mut wh, mut p) = self.record_where(reg_id, f, "")?;
            wh.push(has_data(t, false, &mut p));
            queries.push((t, format!("SELECT EXISTS (SELECT 1 FROM dmg.records r WHERE {}) AS id", wh.join(" AND ")), p));
        }
        let results = futures::future::try_join_all(queries.iter().map(|(_, sql, p)| self.db.all(sql, p))).await?;
        let mut out = Map::new();
        let mut targets = Map::new();
        for ((key, _, _), rows) in queries.iter().zip(results) {
            let ids = || rows.iter().filter_map(|r| r.get("id").cloned()).filter(|v| !v.is_null()).collect::<Vec<_>>();
            match *key {
                "hips_ids" | "geo_ids" => {
                    out.insert(key.to_string(), json!(ids()));
                }
                "items" => {
                    out.insert("items".into(), json!(ids()));
                    let sectors: BTreeSet<String> = rows.iter().filter_map(|r| r.get("sector_id").and_then(Value::as_str).map(str::to_string)).collect();
                    out.insert("sector_ids".into(), json!(sectors));
                }
                t => {
                    targets.insert(t.to_string(), json!(rows.first().and_then(|r| r.get("id")).and_then(Value::as_bool).unwrap_or(false)));
                }
            }
        }
        targets.insert("records".into(), targets.get("dsi").cloned().unwrap_or(json!(false)));
        out.insert("targets".into(), Value::Object(targets));
        Ok(Value::Object(out))
    }

    /// What the analysis endpoints accept: targets, metrics, and the levels/buckets for the region.
    /// With several regions, admin levels are matched by number.
    pub async fn options(&self, reg_id: &str) -> R<Value> {
        let regs = regions(reg_id, "usd", "")?;
        let levels: BTreeSet<i64> = self.hips.rows.values().map(Hips::level).filter(|l| *l != 0).collect();
        let geo = self
            .db
            .all(
                "SELECT reg_id, lay_id, label FROM geo.layers WHERE reg_id = ANY(%s) AND laytype_id = 'admin'
           ORDER BY array_position(%s::varchar[], reg_id)",
                &params![regs.clone(), regs.clone()],
            )
            .await?;
        let mut by_level: std::collections::BTreeMap<i64, (String, Vec<String>)> = std::collections::BTreeMap::new();
        for g in &geo {
            let lay = str_of(g.get("lay_id"));
            let Some(lv) = admin_level_of(&lay) else { continue };
            let entry = by_level.entry(lv).or_insert_with(|| (if regs.len() == 1 { lay.clone() } else { lv.to_string() }, vec![]));
            let label = g.get("label").and_then(Value::as_str).filter(|l| !l.is_empty()).map(str::to_string).unwrap_or(lay.clone());
            if !entry.1.contains(&label) {
                entry.1.push(label);
            }
        }
        let geo_levels: Vec<Value> = by_level
            .iter()
            .map(|(lv, (lay, labels))| {
                let label = if regs.len() == 1 {
                    labels[0].clone()
                } else {
                    let more = if labels.len() > 4 { format!(" (+{})", labels.len() - 4) } else { String::new() };
                    format!("Level {lv}: {}{more}", labels.iter().take(4).cloned().collect::<Vec<_>>().join(" / "))
                };
                json!({"level": lv, "lay_id": lay, "label": label})
            })
            .collect();
        Ok(json!({
            "reg_id": reg_id,
            "targets": TARGETS,
            "metrics": {"assets": DAMAGE_METRICS, "economic": CURRENCIES.iter().map(|c| c.0).collect::<Vec<_>>()},
            "hazard_levels": levels.iter().map(|lv| json!({"level": lv, "label": hazard_level_label(*lv)})).collect::<Vec<_>>(),
            "geo_levels": geo_levels,
            "temporal_buckets": TEMPORAL_BUCKETS.iter().map(|(k, l, _)| json!({"id": k, "label": l})).collect::<Vec<_>>(),
        }))
    }
}

/// '<REG>_country' -> 0, '<REG>_levN' -> N (the DIX layer naming convention).
pub fn admin_level_of(lay_id: &str) -> Option<i64> {
    let suffix = lay_id.rsplit('_').next().unwrap_or("");
    if suffix == "country" {
        return Some(0);
    }
    suffix.strip_prefix("lev").filter(|d| !d.is_empty() && d.chars().all(|c| c.is_ascii_digit())).and_then(|d| d.parse().ok())
}

/// Admin level as a number (0 = country) or a DIX_4 lay_id such as 'COL_lev1'.
pub fn parse_geo_level(value: Option<&str>) -> R<Option<i64>> {
    let Some(v) = value.filter(|v| !v.is_empty()) else { return Ok(None) };
    if v.chars().all(|c| c.is_ascii_digit()) {
        return Ok(v.parse().ok());
    }
    match admin_level_of(v) {
        Some(l) => Ok(Some(l)),
        None => bad(format!("geo_level must be an admin level number or '<REG>_country' / '<REG>_levN', got '{v}'")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn geo_level() {
        assert_eq!(parse_geo_level(Some("2")).ok(), Some(Some(2)));
        assert_eq!(parse_geo_level(Some("COL_country")).ok(), Some(Some(0)));
        assert_eq!(parse_geo_level(Some("LAO_lev3")).ok(), Some(Some(3)));
        assert_eq!(parse_geo_level(None).ok(), Some(None));
        assert!(parse_geo_level(Some("COL_haz")).is_err());
    }

    // a quiet month shows as a gap (null), not as a missing bucket; the first and last months count
    #[test]
    fn gaps_are_filled() {
        let row = |b: &str, v: i64| json!({"bucket": b, "asset_id": "a", "asset": "A", "value": v}).as_object().unwrap().clone();
        let rows = vec![row("2020-01-01", 1), row("2020-03-01", 3)];
        let filled = fill_gaps(rows.clone(), "month", Some("2020-01-15"), Some("2020-04-02"), "asset_id");
        let buckets: Vec<_> = filled.iter().map(|r| r["bucket"].as_str().unwrap().to_string()).collect();
        assert_eq!(buckets, ["2020-01-01", "2020-02-01", "2020-03-01", "2020-04-01"]);
        assert_eq!(filled[1]["value"], Value::Null);
        assert_eq!(filled[1]["asset"], json!("A"));
        assert_eq!(filled[2]["value"], json!(3));
        assert_eq!(fill_gaps(rows.clone(), "decade", Some("2020-01-01"), Some("2020-12-31"), "asset_id"), rows);
        assert_eq!(fill_gaps(rows.clone(), "month", None, Some("2020-12-31"), "asset_id"), rows);
    }
}
