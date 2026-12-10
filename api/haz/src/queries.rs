// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Hazards service SQL. haz.events holds the events (HIP, period, source, severity,
// countries), haz.footprints their spatial footprints (one geometry per event); both written only
// here (and by the GDACS importer, dix-haz-gdacs, which mirrors upsert semantics). HIP names and
// the DIX regions are plain lookups on dmg.groups / dmg.translation and geo.region (read grants).

use dix_common::Row;
use dix_common::db::{Db, DbError, DbResult, P, execute_on, one_on};
use dix_common::params;
use serde_json::{Map, Value, json};

/// Columns of an event (without its footprint geometry).
const COLUMNS: &str = "e.event_id, e.name, e.hip_id, e.start_year, e.start_month, e.start_day, e.end_year, e.end_month,
    e.end_day, e.date_from, e.date_to, e.source, e.description, e.severity, e.countries, e.regions, e.source_id,
    e.event_type, e.glide, e.alert_score, e.intensity, e.intensity_unit, e.intensity_text, e.iso3, e.lon, e.lat, e.url,
    e.created_by, e.updated_by, e.created, e.updated,
    EXISTS (SELECT 1 FROM haz.footprints f WHERE f.event_id = e.event_id) AS has_footprint";

/// The event's HIP type, cluster and specific hazard (ids and names, translated when `lang` has
/// names): its HIP and that HIP's ancestors, by level. One %s: the language.
const HIP_NAMES: &str = "LEFT JOIN LATERAL (
    SELECT max(x.id) FILTER (WHERE x.level = 1) AS hip_type_id, max(x.nm) FILTER (WHERE x.level = 1) AS hip_type,
           max(x.id) FILTER (WHERE x.level = 2) AS hip_cluster_id, max(x.nm) FILTER (WHERE x.level = 2) AS hip_cluster,
           max(x.id) FILTER (WHERE x.level = 3) AS hip_hazard_id, max(x.nm) FILTER (WHERE x.level = 3) AS hip_hazard
    FROM (SELECT g.id, g.level, coalesce(t.name, g.name) AS nm
          FROM dmg.groups g LEFT JOIN dmg.translation t ON t.entity = 'hazard' AND t.id = g.id AND t.lang = %s
          WHERE g.id IN (WITH RECURSIVE up AS (SELECT id, parent_id FROM dmg.groups WHERE id = e.hip_id
                                              UNION SELECT p.id, p.parent_id FROM dmg.groups p JOIN up ON p.id = up.parent_id)
                         SELECT id FROM up)) x) h ON true";

#[derive(Default)]
pub struct Filters {
    pub reg_id: Option<String>,
    pub country: Option<String>,
    pub hip_id: Option<String>,
    pub date_from: Option<String>,
    pub date_to: Option<String>,
    pub severity: Option<String>,
    pub source: Option<String>,
    pub text: Option<String>,
    /// "with" / "without" a footprint (default either)
    pub footprint: Option<String>,
    /// only events with a footprint or entered by hand (the dashboard's map list)
    pub footprint_or_manual: bool,
}

fn list(v: &str, upper: bool) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    for x in v.split(',').map(str::trim).filter(|x| !x.is_empty()) {
        let x = if upper { x.to_uppercase() } else { x.to_lowercase() };
        if !out.contains(&x) {
            out.push(x);
        }
    }
    out
}

fn some(v: &Option<String>) -> Option<&str> {
    v.as_deref().map(str::trim).filter(|x| !x.is_empty())
}

const HAS_FOOTPRINT: &str = "EXISTS (SELECT 1 FROM haz.footprints f WHERE f.event_id = e.event_id)";

fn where_clause(f: &Filters) -> (String, Vec<P>) {
    let (mut wh, mut p): (Vec<String>, Vec<P>) = (vec![], vec![]);
    if let Some(r) = some(&f.reg_id) {
        wh.push("e.regions && %s::varchar[]".into());
        p.push(P::TextArr(list(r, true)));
    }
    if let Some(c) = some(&f.country) {
        wh.push("e.countries && %s::varchar[]".into());
        p.push(P::TextArr(list(c, true)));
    }
    if let Some(h) = some(&f.hip_id) {
        // the HIP and everything under it
        wh.push(
            "e.hip_id IN (WITH RECURSIVE d AS (SELECT id FROM dmg.groups WHERE id = %s
                                              UNION SELECT g.id FROM dmg.groups g JOIN d ON g.parent_id = d.id) SELECT id FROM d)"
                .into(),
        );
        p.push(P::from(h));
    }
    if let Some(d) = some(&f.date_from) {
        wh.push("e.date_to >= %s::date".into());
        p.push(P::from(d));
    }
    if let Some(d) = some(&f.date_to) {
        wh.push("e.date_from <= %s::date".into());
        p.push(P::from(d));
    }
    if let Some(s) = some(&f.severity) {
        wh.push("e.severity = ANY(%s)".into());
        p.push(P::TextArr(list(s, false)));
    }
    if let Some(s) = some(&f.source) {
        wh.push("lower(e.source) = lower(%s)".into());
        p.push(P::from(s));
    }
    if let Some(t) = some(&f.text) {
        wh.push("concat_ws(' ', e.event_id, e.name, e.source, e.description) ILIKE %s".into());
        p.push(P::from(format!("%{}%", t.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_"))));
    }
    match some(&f.footprint) {
        Some("with") => wh.push(HAS_FOOTPRINT.into()),
        Some("without") => wh.push(format!("NOT {HAS_FOOTPRINT}")),
        _ => {}
    }
    if f.footprint_or_manual {
        wh.push(format!("({HAS_FOOTPRINT} OR e.created_by IS NOT NULL)"));
    }
    (if wh.is_empty() { String::new() } else { format!("WHERE {}", wh.join(" AND ")) }, p)
}

/// Events newest first, with their HIP names. geometry: each one's footprint as GeoJSON too
/// (simplified by `simplify` degrees when > 0).
pub async fn list_events(db: &Db, f: &Filters, lang: &str, limit: i64, offset: i64, geometry: Option<f64>) -> DbResult<Value> {
    let (w, p) = where_clause(f);
    let total = db.scalar(&format!("SELECT count(*) AS n FROM haz.events e {w}"), &p).await?;
    // placeholders in text order: the footprint's simplification, the filters, the page, the language
    let mut pp: Vec<P> = geometry.map(|s| vec![P::Float(s), P::Float(s)]).unwrap_or_default();
    pp.extend(p.iter().cloned());
    pp.push(P::Int(limit));
    pp.push(P::Int(offset));
    pp.push(P::from(lang));
    let geom = match geometry {
        None => String::new(),
        Some(_) => ", (SELECT ST_AsGeoJSON(CASE WHEN %s > 0 THEN ST_SimplifyPreserveTopology(f.geom, %s) ELSE f.geom END, 5)::json
                        FROM haz.footprints f WHERE f.event_id = e.event_id) AS geometry"
            .into(),
    };
    let rows = db
        .all(
            &format!(
                "SELECT e.*, h.* {geom} FROM (SELECT {COLUMNS} FROM haz.events e {w}
                   ORDER BY e.date_from DESC, e.event_id LIMIT %s OFFSET %s) e {HIP_NAMES}
                 ORDER BY e.date_from DESC, e.event_id"
            ),
            &pp,
        )
        .await?;
    Ok(json!({"total": total, "limit": limit, "offset": offset, "events": rows}))
}

/// One event with its HIP names, footprint (GeoJSON, its area and source) and linked records.
pub async fn get_event(db: &Db, event_id: &str, lang: &str, geometry: bool) -> DbResult<Option<Row>> {
    let geom = if geometry { "ST_AsGeoJSON(f.geom, 6)::json AS footprint," } else { "" };
    db.one(
        &format!(
            "SELECT e.*, h.*, {geom} GeometryType(f.geom) AS footprint_type, f.source AS footprint_source,
                    round((ST_Area(f.geom::geography) / 1e6)::numeric, 1) AS footprint_km2, e2.data,
                    (SELECT count(*) FROM haz.event_records x WHERE x.event_id = e.event_id) AS linked_records
             FROM (SELECT {COLUMNS} FROM haz.events e WHERE e.event_id = %s) e {HIP_NAMES}
             LEFT JOIN haz.footprints f ON f.event_id = e.event_id
             JOIN haz.events e2 ON e2.event_id = e.event_id"
        ),
        &params![event_id, lang],
    )
    .await
}

/// Sources in use (most events first): the form suggests them.
pub async fn sources(db: &Db) -> DbResult<Vec<Row>> {
    db.all("SELECT source, count(*) AS events FROM haz.events GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 200", &[]).await
}

pub async fn hip_exists(db: &Db, catalogue: &str, hip_id: &str) -> DbResult<bool> {
    Ok(db.one("SELECT 1 FROM dmg.groups WHERE cat_id = %s AND id = %s AND level BETWEEN 1 AND 3", &params![catalogue, hip_id]).await?.is_some())
}

/// A checked event (see main.rs `clean_event`).
pub struct EventIn {
    pub hip_id: String,
    pub start: [Option<i64>; 3],
    pub end: [Option<i64>; 3],
    pub source: String,
    pub name: Option<String>,
    pub description: Option<String>,
    pub severity: Option<String>,
    pub countries: Vec<String>,
    /// None: unchanged; Some(None): removed; Some(Some(geometry)): set
    pub footprint: Option<Option<Value>>,
    pub footprint_source: Option<String>,
}

pub enum WriteError {
    Db(DbError),
    /// the footprint is empty or outside longitude / latitude
    Footprint(String),
}

impl From<DbError> for WriteError {
    fn from(e: DbError) -> Self {
        WriteError::Db(e)
    }
}

fn date_params(e: &EventIn) -> Vec<P> {
    e.start.iter().chain(e.end.iter()).map(|v| P::from(*v)).collect()
}

/// Creates (`create`) or replaces an event's attributes, and sets or removes its footprint, in one
/// transaction. None: no such event (update).
pub async fn save_event(db: &Db, event_id: &str, e: &EventIn, by: &str, create: bool) -> Result<Option<()>, WriteError> {
    let mut client = db.client().await?;
    let tx = client.transaction().await.map_err(DbError::from)?;
    let regions = "ARRAY(SELECT region_id FROM geo.region WHERE region_id = ANY(%s::varchar[]) ORDER BY 1)::varchar[]";
    let mut p: Vec<P> = vec![P::from(event_id), P::from(e.hip_id.as_str())];
    p.extend(date_params(e));
    p.extend(params![
        e.source.as_str(),
        e.name.clone(),
        e.description.clone(),
        e.severity.clone(),
        e.countries.clone(),
        e.countries.clone(),
        by
    ]);
    let sql = if create {
        format!(
            "INSERT INTO haz.events (event_id, hip_id, start_year, start_month, start_day, end_year, end_month, end_day,
                                     source, name, description, severity, countries, regions, created_by, updated_by)
             VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::varchar[], {regions}, %s, %s) RETURNING event_id"
        )
    } else {
        format!(
            "UPDATE haz.events SET hip_id = %s, start_year = %s, start_month = %s, start_day = %s, end_year = %s,
                end_month = %s, end_day = %s, source = %s, name = %s, description = %s, severity = %s,
                countries = %s::varchar[], regions = {regions}, updated_by = %s, updated = now()
             WHERE event_id = %s RETURNING event_id"
        )
    };
    if create {
        p.push(P::from(by));
    } else {
        // the id goes last in an UPDATE
        let id = p.remove(0);
        p.push(id);
    }
    if one_on(&tx, &sql, &p).await?.is_none() {
        return Ok(None);
    }
    match &e.footprint {
        None => {}
        Some(None) => {
            execute_on(&tx, "DELETE FROM haz.footprints WHERE event_id = %s", &params![event_id]).await?;
        }
        Some(Some(g)) => {
            let done = one_on(
                &tx,
                "INSERT INTO haz.footprints (event_id, geom, source)
                 SELECT %s, g, %s FROM (SELECT ST_MakeValid(ST_SetSRID(ST_Force2D(ST_GeomFromGeoJSON(%s)), 4326)) AS g) x
                 WHERE NOT ST_IsEmpty(g) AND ST_XMin(g) >= -180 AND ST_XMax(g) <= 180 AND ST_YMin(g) >= -90 AND ST_YMax(g) <= 90
                 ON CONFLICT (event_id) DO UPDATE SET geom = EXCLUDED.geom, source = EXCLUDED.source, updated = now()
                 RETURNING event_id",
                &params![event_id, e.footprint_source.clone(), g.to_string()],
            )
            .await?;
            if done.is_none() {
                return Err(WriteError::Footprint("the footprint is empty or outside longitude -180..180 / latitude -90..90".into()));
            }
        }
    }
    tx.commit().await.map_err(DbError::from)?;
    Ok(Some(()))
}

pub async fn delete_event(db: &Db, event_id: &str) -> DbResult<bool> {
    Ok(db.execute("DELETE FROM haz.events WHERE event_id = %s", &params![event_id]).await? > 0)
}

pub async fn exists(db: &Db, event_id: &str) -> DbResult<bool> {
    Ok(db.one("SELECT 1 FROM haz.events WHERE event_id = %s", &params![event_id]).await?.is_some())
}

// ----------------------------------------------------------------- repositories (repos.rs)

/// A DIX region's ISO3, name and bounding box (its country geometry): what a repository search is
/// narrowed to.
pub async fn region_box(db: &Db, reg_id: &str) -> DbResult<Option<(String, String, [f64; 4])>> {
    let r = db
        .one(
            "SELECT r.region_id, r.name, ST_XMin(b) AS x0, ST_YMin(b) AS y0, ST_XMax(b) AS x1, ST_YMax(b) AS y1
             FROM geo.region r, LATERAL (SELECT ST_Extent(d.geom)::geometry AS b FROM geo.layer_data d
                                         WHERE d.lay_id = r.region_id || '_country') x
             WHERE r.region_id = upper(%s) AND b IS NOT NULL",
            &params![reg_id],
        )
        .await?;
    Ok(r.map(|r| {
        let f = |k: &str| r[k].as_f64().unwrap_or_default();
        (r["region_id"].as_str().unwrap_or_default().to_string(), r["name"].as_str().unwrap_or_default().to_string(), [f("x0"), f("y0"), f("x1"), f("y1")])
    }))
}

/// For each footprint (GeoJSON text; "" for none), the DIX regions whose country it touches or comes
/// within ~25 km of (0.25 degrees: an offshore epicentre still counts for the coast).
pub async fn countries_of(db: &Db, footprints: Vec<String>) -> DbResult<Vec<Vec<String>>> {
    if footprints.is_empty() {
        return Ok(vec![]);
    }
    let rows = db
        .all(
            "SELECT u.i, ARRAY(SELECT r.region_id FROM geo.region r JOIN geo.layer_data d ON d.lay_id = r.region_id || '_country'
                               WHERE u.t <> '' AND ST_DWithin(d.geom, ST_SetSRID(ST_GeomFromGeoJSON(u.t), 4326), 0.25)
                               ORDER BY 1) AS countries
             FROM unnest(%s::text[]) WITH ORDINALITY u(t, i) ORDER BY u.i",
            &params![footprints],
        )
        .await?;
    Ok(rows
        .iter()
        .map(|r| r["countries"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default())
        .collect())
}

/// Which of these events are stored already: event_id -> "imported" or "edited" (changed by hand here,
/// so an import leaves it as it is).
pub async fn known(db: &Db, ids: Vec<String>) -> DbResult<Map<String, Value>> {
    let rows = db
        .all(
            "SELECT event_id, CASE WHEN updated_by IS NULL THEN 'imported' ELSE 'edited' END AS state
             FROM haz.events WHERE event_id = ANY(%s::varchar[])",
            &params![ids],
        )
        .await?;
    Ok(rows.into_iter().map(|r| (r["event_id"].as_str().unwrap_or_default().to_string(), r["state"].clone())).collect())
}

fn text(v: &Value) -> P {
    match v {
        Value::String(s) if !s.trim().is_empty() => P::Text(s.trim().to_string()),
        Value::Number(n) => P::Text(n.to_string()),
        _ => P::Null,
    }
}

fn num(v: &Value) -> P {
    v.as_f64().map(P::Float).unwrap_or(P::Null)
}

/// Stores a repository record (repos.rs candidate, with its countries): inserted, or refreshed when it
/// was imported before; an event edited by hand is kept. Returns "imported", "updated" or "kept".
pub async fn import_event(db: &Db, c: &Value, by: &str) -> DbResult<&'static str> {
    let mut client = db.client().await?;
    let tx = client.transaction().await.map_err(DbError::from)?;
    let countries: Vec<String> = c["countries"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default();
    let mut data = c["data"].clone();
    if data.is_null() {
        data = json!({});
    }
    let footprint = c.get("footprint").filter(|g| g.is_object());
    let mut p: Vec<P> = ["event_id", "source", "source_id", "event_type", "hip_id", "name", "description", "glide", "severity"]
        .iter()
        .map(|k| text(&c[*k]))
        .collect();
    p.extend(["alert_score", "intensity"].iter().map(|k| num(&c[*k])));
    p.extend(["intensity_unit", "intensity_text"].iter().map(|k| text(&c[*k])));
    p.extend(["start_year", "start_month", "start_day", "end_year", "end_month", "end_day"].iter().map(|k| P::from(c[*k].as_i64())));
    p.push(text(&c["iso3"]));
    p.extend(params![countries.clone(), countries]);
    p.extend([num(&c["lon"]), num(&c["lat"]), text(&c["episode"]), text(&c["url"]), P::Json(data)]);
    // no footprint read this time: an earlier one stays (NULL status: not fetched yet)
    p.extend(params![footprint.map(|_| "done"), by]);
    let cols = "event_id, source, source_id, event_type, hip_id, name, description, glide, severity, alert_score, intensity,
                intensity_unit, intensity_text, start_year, start_month, start_day, end_year, end_month, end_day, iso3,
                countries, regions, lon, lat, episode, url, data, footprint_status, created_by";
    let refreshed = cols
        .split(',')
        .map(str::trim)
        .filter(|c| !["event_id", "created_by", "footprint_status"].contains(c))
        .map(|c| format!("{c} = EXCLUDED.{c}"))
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!(
        "INSERT INTO haz.events ({cols})
         VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::varchar[],
                 ARRAY(SELECT region_id FROM geo.region WHERE region_id = ANY(%s::varchar[]) ORDER BY 1)::varchar[],
                 %s, %s, %s, %s, %s, %s, %s)
         ON CONFLICT (event_id) DO UPDATE SET {refreshed},
                 footprint_status = COALESCE(EXCLUDED.footprint_status, haz.events.footprint_status), created_by = COALESCE(haz.events.created_by, EXCLUDED.created_by),
                                              updated = now()
         WHERE haz.events.updated_by IS NULL
         RETURNING (xmax = 0) AS inserted"
    );
    let Some(row) = one_on(&tx, &sql, &p).await? else {
        return Ok("kept");
    };
    let id = c["event_id"].as_str().unwrap_or_default();
    if let Some(g) = footprint {
        execute_on(
            &tx,
            "INSERT INTO haz.footprints (event_id, geom, source)
             SELECT %s, g, %s FROM (SELECT ST_MakeValid(ST_SetSRID(ST_Force2D(ST_GeomFromGeoJSON(%s)), 4326)) AS g) x
             WHERE NOT ST_IsEmpty(g)
             ON CONFLICT (event_id) DO UPDATE SET geom = EXCLUDED.geom, source = EXCLUDED.source, updated = now()",
            &params![id, c["source"].as_str().unwrap_or("repository"), g.to_string()],
        )
        .await?;
    }
    tx.commit().await.map_err(DbError::from)?;
    Ok(if row["inserted"] == json!(true) { "imported" } else { "updated" })
}

/// A GeoJSON Feature or FeatureCollection as one geometry (a collection of the features' geometries).
pub fn as_geometry(v: &Value) -> Option<Value> {
    const GEOMETRIES: [&str; 7] = ["Point", "MultiPoint", "LineString", "MultiLineString", "Polygon", "MultiPolygon", "GeometryCollection"];
    let o: &Map<String, Value> = v.as_object()?;
    match o.get("type")?.as_str()? {
        "Feature" => as_geometry(o.get("geometry")?),
        "FeatureCollection" => {
            let parts: Vec<Value> = o.get("features")?.as_array()?.iter().filter_map(as_geometry).collect();
            match parts.len() {
                0 => None,
                1 => parts.into_iter().next(),
                _ => Some(json!({"type": "GeometryCollection", "geometries": parts})),
            }
        }
        t if GEOMETRIES.contains(&t) => Some(v.clone()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn footprints_from_features() {
        let poly = json!({"type": "Polygon", "coordinates": [[[0, 0], [1, 0], [1, 1], [0, 0]]]});
        assert_eq!(as_geometry(&poly), Some(poly.clone()));
        assert_eq!(as_geometry(&json!({"type": "Feature", "geometry": poly, "properties": {}})), Some(poly.clone()));
        let fc = json!({"type": "FeatureCollection", "features": [{"type": "Feature", "geometry": poly}, {"type": "Feature", "geometry": null}, {"type": "Feature", "geometry": poly}]});
        assert_eq!(as_geometry(&fc).unwrap()["type"], "GeometryCollection");
        assert_eq!(as_geometry(&json!({"type": "FeatureCollection", "features": []})), None);
        assert_eq!(as_geometry(&json!({"type": "Topology"})), None);
        assert_eq!(as_geometry(&json!("Polygon")), None);
    }

    #[test]
    fn filters_build_their_sql() {
        let f = Filters { reg_id: Some("col, COL ,per".into()), severity: Some("Red".into()), text: Some("50%_".into()), footprint_or_manual: true, ..Default::default() };
        let (w, p) = where_clause(&f);
        assert!(w.contains("e.regions &&") && w.contains("e.severity = ANY") && w.contains("created_by IS NOT NULL"));
        assert_eq!(p.len(), 3);
        assert!(matches!(&p[0], P::TextArr(v) if v == &vec!["COL".to_string(), "PER".to_string()]));
        assert!(matches!(&p[2], P::Text(t) if t == "%50\\%\\_%"));
        assert_eq!(where_clause(&Filters::default()).0, "");
    }
}
