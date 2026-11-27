// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Geography SQL (schema geo). The admin hierarchy is read with the guuid prefix rule
// (ancestor = LEFT(guuid, N*5)), never by recursion; shared by the REST routes and the MCP tools.
// Writes (regions, admin units by level, geometries, hazard footprints) generate guuids here, so
// the rule is kept in one place. DIX_ETL's dix.py mirrors these writes: change both together.

use std::collections::HashMap;

use dix_common::db::{Db, DbError, DbResult, P, Row, all_on, execute_on, one_on};
use dix_common::params;
use dix_common::sql::ancestor_ids;
use serde_json::{Map, Value, json};

/// Level of an admin layer from DIX's lay_id convention: <REG>_country = 0, <REG>_levN = N.
pub const LEVEL_EXPR: &str = "CASE
    WHEN l.lay_id = l.reg_id || '_country' THEN 0
    WHEN l.lay_id ~ ('^' || l.reg_id || '_lev[0-9]+$') THEN substring(l.lay_id FROM '_lev([0-9]+)$')::int
    ELSE NULL END";

pub fn geo_columns() -> String {
    format!(
        "ld.guuid AS geo_id, ld.guuid_parent AS parent_id, ld.lay_id, l.reg_id, l.laytype_id,
    {LEVEL_EXPR} AS level,
    ld.code, ld.iso_code, ld.name, ld.label, ld.fullname,
    COALESCE(ld.label, ld.fullname, ld.name, ld.code) AS display_name,
    (ld.geom IS NOT NULL) AS has_geometry"
    )
}

pub const GEO_FROM: &str = "FROM geo.layer_data ld JOIN geo.layers l ON l.lay_id = ld.lay_id";

pub async fn list_regions(db: &Db, only_with_layers: bool) -> DbResult<Vec<Row>> {
    let w = if only_with_layers { "WHERE EXISTS (SELECT 1 FROM geo.layers l WHERE l.reg_id = r.region_id)" } else { "" };
    db.all(&format!("SELECT r.region_id, r.name, r.description, r.lang, r.tags FROM geo.region r {w} ORDER BY r.name"), &[]).await
}

pub async fn get_region(db: &Db, reg_id: &str) -> DbResult<Option<Row>> {
    let row = db
        .one("SELECT region_id, name, description, lang, tags, created, updated FROM geo.region WHERE region_id = %s", &params![reg_id])
        .await?;
    let Some(mut row) = row else { return Ok(None) };
    row.insert("levels".into(), Value::Array(region_levels(db, reg_id).await?.into_iter().map(Value::Object).collect()));
    let country = db
        .one(&format!("SELECT {} {GEO_FROM} WHERE ld.lay_id = %s LIMIT 1", geo_columns()), &params![format!("{reg_id}_country")])
        .await?;
    row.insert("country".into(), country.map(Value::Object).unwrap_or(Value::Null));
    Ok(Some(row))
}

pub async fn region_levels(db: &Db, reg_id: &str) -> DbResult<Vec<Row>> {
    db.all(
        &format!(
            "SELECT {LEVEL_EXPR} AS level, l.lay_id, l.label, l.name, l.description,
                   (SELECT count(*) FROM geo.layer_data ld WHERE ld.lay_id = l.lay_id) AS units
            FROM geo.layers l
            WHERE l.reg_id = %s AND l.laytype_id = 'admin'
            ORDER BY 1 NULLS LAST, l.lay_id"
        ),
        &params![reg_id],
    )
    .await
}

pub async fn list_layers(db: &Db, reg_id: &str, laytype: Option<&str>) -> DbResult<Vec<Row>> {
    let mut sql = "SELECT l.lay_id, l.reg_id, l.laytype_id, t.laytype_name, l.label, l.name, l.description,
                    l.source, l.year_ini, l.year_end,
                    (SELECT count(*) FROM geo.layer_data ld WHERE ld.lay_id = l.lay_id) AS features
             FROM geo.layers l LEFT JOIN geo.layer_type t ON t.id = l.laytype_id
             WHERE l.reg_id = %s"
        .to_string();
    let mut p = params![reg_id];
    if let Some(t) = laytype.filter(|t| !t.is_empty()) {
        sql += " AND l.laytype_id = %s";
        p.push(P::from(t));
    }
    db.all(&(sql + " ORDER BY l.laytype_id, l.lay_id"), &p).await
}

pub async fn get_geography(db: &Db, geo_id: &str) -> DbResult<Option<Row>> {
    db.one(&format!("SELECT {} {GEO_FROM} WHERE ld.guuid = %s", geo_columns()), &params![geo_id]).await
}

pub async fn children(db: &Db, geo_id: &str) -> DbResult<Vec<Row>> {
    db.all(&format!("SELECT {} {GEO_FROM} WHERE ld.guuid_parent = %s ORDER BY display_name", geo_columns()), &params![geo_id]).await
}

pub async fn ancestors(db: &Db, geo_id: &str) -> DbResult<Vec<Row>> {
    let ids = ancestor_ids(geo_id);
    if ids.is_empty() {
        return Ok(vec![]);
    }
    db.all(&format!("SELECT {} {GEO_FROM} WHERE ld.guuid = ANY(%s) ORDER BY length(ld.guuid)", geo_columns()), &params![ids]).await
}

pub fn level_lay_id(reg_id: &str, level: i64) -> String {
    if level == 0 { format!("{reg_id}_country") } else { format!("{reg_id}_lev{level}") }
}

pub async fn units_at_level(db: &Db, reg_id: &str, level: i64) -> DbResult<Vec<Row>> {
    db.all(
        &format!("SELECT {} {GEO_FROM} WHERE ld.lay_id = %s ORDER BY display_name", geo_columns()),
        &params![level_lay_id(reg_id, level)],
    )
    .await
}

/// Code / ISO3166 code (exact) or name / fullname / label (partial); exact matches rank first.
pub async fn search(db: &Db, q: &str, reg_id: Option<&str>, level: Option<i64>, limit: i64) -> DbResult<Vec<Row>> {
    let exact = q.trim().to_string();
    let like = format!("%{exact}%");
    let mut wh = vec!["(ld.code = %s OR ld.iso_code = %s OR ld.name ILIKE %s OR ld.fullname ILIKE %s OR ld.label ILIKE %s)".to_string()];
    let mut p = params![exact.clone(), exact.clone(), exact.clone(), exact.clone(), like.clone(), like.clone()];
    p.extend(params![exact.clone(), exact.clone(), like.clone(), like.clone(), like.clone()]);
    if let Some(r) = reg_id.filter(|r| !r.is_empty()) {
        wh.push("l.reg_id = %s".into());
        p.push(P::from(r));
    }
    if let Some(lv) = level {
        wh.push(format!("({LEVEL_EXPR}) = %s"));
        p.push(P::Int(lv));
    }
    p.push(P::Int(limit));
    let sql = format!(
        "SELECT {},
              CASE WHEN ld.code = %s OR ld.iso_code = %s THEN 0
                   WHEN ld.name ILIKE %s OR ld.label ILIKE %s THEN 1
                   WHEN ld.name ILIKE %s OR ld.label ILIKE %s THEN 2 ELSE 3 END AS match_rank
          {GEO_FROM}
          WHERE {}
          ORDER BY match_rank, length(ld.guuid), display_name
          LIMIT %s",
        geo_columns(),
        wh.join(" AND ")
    );
    db.all(&sql, &p).await
}

/// Admin units containing a point, country first.
pub async fn locate_point(db: &Db, lon: f64, lat: f64, reg_id: Option<&str>) -> DbResult<Vec<Row>> {
    let mut sql = format!(
        "SELECT {} {GEO_FROM}
          WHERE l.laytype_id = 'admin' AND ld.geom IS NOT NULL
            AND ST_Contains(ld.geom, ST_SetSRID(ST_MakePoint(%s, %s), 4326))",
        geo_columns()
    );
    let mut p = params![lon, lat];
    if let Some(r) = reg_id.filter(|r| !r.is_empty()) {
        sql += " AND l.reg_id = %s";
        p.push(P::from(r));
    }
    db.all(&(sql + " ORDER BY length(ld.guuid)"), &p).await
}

/// GeoJSON FeatureCollection for a list of ids or a whole layer; simplify in degrees (0 = exact).
pub async fn features(db: &Db, geo_ids: Option<Vec<String>>, lay_id: Option<&str>, simplify: f64, limit: i64) -> DbResult<Value> {
    let geom = if simplify > 0.0 { "ST_SimplifyPreserveTopology(ld.geom, %s)" } else { "ld.geom" };
    let mut p: Vec<P> = if simplify > 0.0 { params![simplify] } else { vec![] };
    let mut wh = vec!["ld.geom IS NOT NULL".to_string()];
    if let Some(ids) = geo_ids.filter(|i| !i.is_empty()) {
        wh.push("ld.guuid = ANY(%s)".into());
        p.push(P::TextArr(ids));
    }
    if let Some(l) = lay_id.filter(|l| !l.is_empty()) {
        wh.push("ld.lay_id = %s".into());
        p.push(P::from(l));
    }
    p.push(P::Int(limit));
    let rows = db
        .all(
            &format!("SELECT {}, ST_AsGeoJSON({geom}, 6)::json AS geometry {GEO_FROM} WHERE {} LIMIT %s", geo_columns(), wh.join(" AND ")),
            &p,
        )
        .await?;
    let features: Vec<Value> = rows
        .into_iter()
        .map(|mut r| {
            let geometry = r.shift_remove("geometry").unwrap_or(Value::Null);
            json!({"type": "Feature", "id": r.get("geo_id").cloned().unwrap_or(Value::Null), "geometry": geometry, "properties": r})
        })
        .collect();
    Ok(json!({"type": "FeatureCollection", "features": features}))
}

/// Units of one layer whose area meets a shape (GeoJSON, EPSG:4326), even partly: the shape
/// overlaps, covers or lies inside the unit. Units that only share a border with it do not count.
pub async fn intersecting(db: &Db, geometry: &Value, lay_id: &str, limit: i64) -> DbResult<Vec<Row>> {
    db.all(
        &format!(
            "WITH s AS (SELECT ST_MakeValid(ST_SetSRID(ST_Force2D(ST_GeomFromGeoJSON(%s)), 4326)) AS g)
            SELECT {} {GEO_FROM} CROSS JOIN s
            WHERE ld.lay_id = %s AND ld.geom IS NOT NULL AND ld.geom && s.g
              AND ST_Intersects(ld.geom, s.g) AND NOT ST_Touches(ld.geom, s.g)
            ORDER BY display_name LIMIT %s",
            geo_columns()
        ),
        &params![geometry.to_string(), lay_id, limit],
    )
    .await
}

/// Nested admin tree for a region, country at the root, down to max_level.
pub async fn tree(db: &Db, reg_id: &str, max_level: i64) -> DbResult<Value> {
    let rows = db
        .all(
            &format!(
                "SELECT * FROM (SELECT {} {GEO_FROM} WHERE l.reg_id = %s AND l.laytype_id = 'admin') t
                WHERE t.level <= %s ORDER BY t.level, t.display_name",
                geo_columns()
            ),
            &params![reg_id, max_level],
        )
        .await?;
    // children lists built bottom-up: deepest rows first, each attached to its parent
    let id = |r: &Row| r.get("geo_id").and_then(Value::as_str).unwrap_or("").to_string();
    let parent = |r: &Row| r.get("parent_id").and_then(Value::as_str).map(str::to_string);
    let known: std::collections::HashSet<String> = rows.iter().map(id).collect();
    let mut kids: HashMap<String, Vec<Value>> = HashMap::new();
    let mut roots = vec![];
    for r in rows.iter().rev() {
        let gid = id(r);
        let node = json!({
            "id": gid, "label": r.get("display_name").cloned().unwrap_or(Value::Null),
            "level": r.get("level").cloned().unwrap_or(Value::Null),
            "children": kids.remove(&gid).map(|mut v| { v.reverse(); v }).unwrap_or_default(),
        });
        match parent(r).filter(|p| known.contains(p)) {
            Some(p) => kids.entry(p).or_default().push(node),
            None => roots.push(node),
        }
    }
    roots.reverse();
    Ok(Value::Array(roots))
}

// ----------------------------------------------------------------- writes

fn level_names(level: i64) -> (String, String) {
    match level {
        0 => ("Country".into(), "National Layer".into()),
        1 => ("Level 1".into(), "First Subnational Layer".into()),
        2 => ("Level 2".into(), "Second Subnational Layer".into()),
        3 => ("Level 3".into(), "Third Subnational Layer".into()),
        n => (format!("Level {n}"), format!("Subnational layer {n}")),
    }
}

/// Creates or updates a region; fields not given keep their value.
pub async fn upsert_region(db: &Db, reg_id: &str, body: &Map<String, Value>) -> DbResult<Option<Row>> {
    let cols: Vec<&str> =
        ["name", "description", "lang", "sources", "tags"].into_iter().filter(|c| body.get(*c).is_some_and(|v| !v.is_null())).collect();
    let mut client = db.client().await?;
    let tx = client.transaction().await?;
    let name = body.get("name").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or(reg_id);
    execute_on(
        &tx,
        "INSERT INTO geo.region (region_id, name, created, updated) VALUES (%s, %s, now(), now())
         ON CONFLICT (region_id) DO NOTHING",
        &params![reg_id, name],
    )
    .await?;
    if !cols.is_empty() {
        let set = cols.iter().map(|c| format!("{c} = %s")).collect::<Vec<_>>().join(", ");
        let mut p: Vec<P> = cols.iter().map(|c| P::Json(body[*c].clone())).collect();
        p.push(P::from(reg_id));
        execute_on(&tx, &format!("UPDATE geo.region SET {set}, updated = now() WHERE region_id = %s"), &p).await?;
    }
    tx.commit().await.map_err(DbError::from)?;
    get_region(db, reg_id).await
}

/// Next child id under parent (parent + 5 digits), or the next root id: max sibling + 1.
async fn next_guuid<C: deadpool_postgres::GenericClient>(c: &C, parent: Option<&str>) -> Result<String, String> {
    let row = match parent {
        Some(p) => one_on(
            c,
            "SELECT max(right(guuid, 5)::int) AS n FROM geo.layer_data WHERE guuid_parent = %s AND guuid ~ '^[0-9]+$'",
            &params![p],
        )
        .await,
        None => one_on(c, "SELECT max(guuid::int) AS n FROM geo.layer_data WHERE length(guuid) = 5 AND guuid ~ '^[0-9]{5}$'", &[]).await,
    }
    .map_err(|e| e.0)?;
    let n = row.and_then(|r| r.get("n").and_then(Value::as_i64)).unwrap_or(0) + 1;
    if n > 99999 {
        return Err(format!("no free guuid under {}", parent.unwrap_or("the root")));
    }
    Ok(format!("{}{n:05}", parent.unwrap_or("")))
}

pub enum WriteError {
    Db(DbError),
    Invalid(String),
}

impl From<DbError> for WriteError {
    fn from(e: DbError) -> Self {
        WriteError::Db(e)
    }
}
impl From<tokio_postgres::Error> for WriteError {
    fn from(e: tokio_postgres::Error) -> Self {
        WriteError::Db(e.into())
    }
}

fn s(v: &Value, k: &str) -> Option<String> {
    v.get(k).and_then(|x| x.as_str()).map(str::to_string)
}

/// Adds a region's admin units at one level (0 = country). The layer is created when missing. A
/// unit whose code already exists in the layer is kept (its name, label and iso_code are updated);
/// a new one gets a guuid under its parent (parent_code in the level above; level 1 hangs from the
/// country) and a fullname "<parent fullname>/<name>". Units whose parent is unknown are not added
/// and are reported.
pub async fn put_level_units(db: &Db, reg_id: &str, level: i64, units: &[Value], label: Option<&str>) -> Result<Value, WriteError> {
    let lay_id = level_lay_id(reg_id, level);
    let (mut created, mut updated, mut missing_parent) = (vec![], 0usize, vec![]);
    let mut client = db.client().await?;
    let tx = client.transaction().await?;
    one_on(&tx, "SELECT pg_advisory_xact_lock(hashtext('geo.layer_data guuid'))", &[]).await?;
    let (dl, dd) = level_names(level);
    let lab = label.map(str::to_string).unwrap_or(dl);
    execute_on(
        &tx,
        "INSERT INTO geo.layers (reg_id, lay_id, label, name, description, source, laytype_id)
           VALUES (%s, %s, %s, %s, %s, 'dix-etl', 'admin')
           ON CONFLICT (lay_id) DO UPDATE SET label = COALESCE(EXCLUDED.label, geo.layers.label)",
        &params![reg_id, lay_id.clone(), lab.clone(), lab, dd],
    )
    .await?;
    let mut existing: HashMap<String, String> = all_on(&tx, "SELECT code, guuid FROM geo.layer_data WHERE lay_id = %s", &params![lay_id.clone()])
        .await?
        .into_iter()
        .map(|r| (r.get("code").and_then(Value::as_str).unwrap_or("").to_string(), r.get("guuid").and_then(Value::as_str).unwrap_or("").to_string()))
        .collect();
    let mut parents: Vec<(String, Row)> = vec![];
    if level >= 1 {
        parents = all_on(
            &tx,
            "SELECT code, guuid, COALESCE(fullname, name) AS fullname FROM geo.layer_data WHERE lay_id = %s",
            &params![level_lay_id(reg_id, level - 1)],
        )
        .await?
        .into_iter()
        .map(|r| (r.get("code").and_then(Value::as_str).unwrap_or("").to_string(), r))
        .collect();
    }
    let parent_by_code: HashMap<&str, &Row> = parents.iter().map(|(c, r)| (c.as_str(), r)).collect();
    let country = if level == 1 { parents.first().map(|(_, r)| r) } else { None };
    for u in units {
        let code = s(u, "code").unwrap_or_default();
        let name = s(u, "name").unwrap_or_default();
        if let Some(g) = existing.get(&code) {
            execute_on(
                &tx,
                "UPDATE geo.layer_data SET name = %s, label = COALESCE(%s, label), iso_code = COALESCE(%s, iso_code) WHERE guuid = %s",
                &params![name.clone(), s(u, "label"), s(u, "iso_code"), g.clone()],
            )
            .await?;
            updated += 1;
            continue;
        }
        let mut parent: Option<&Row> = None;
        if level >= 1 {
            parent = match s(u, "parent_code").filter(|p| !p.is_empty()) {
                Some(pc) => parent_by_code.get(pc.as_str()).copied(),
                None => country,
            };
            if parent.is_none() {
                missing_parent.push(Value::String(code));
                continue;
            }
        }
        let pg = parent.and_then(|p| p.get("guuid").and_then(Value::as_str)).map(str::to_string);
        let guuid = next_guuid(&tx, pg.as_deref()).await.map_err(WriteError::Invalid)?;
        let fullname = match parent {
            Some(p) => format!("{}/{name}", p.get("fullname").and_then(Value::as_str).unwrap_or("")),
            None => name.clone(),
        };
        let gid = s(u, "gid").filter(|g| !g.is_empty()).or_else(|| (level == 0).then(|| reg_id.to_string()));
        let label = s(u, "label").filter(|l| !l.is_empty()).unwrap_or_else(|| name.to_uppercase());
        execute_on(
            &tx,
            "INSERT INTO geo.layer_data (guuid, lay_id, gid, label, code, name, guuid_parent, iso_code, fullname)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)",
            &params![guuid.clone(), lay_id.clone(), gid, label, code.clone(), name, pg, s(u, "iso_code"), fullname],
        )
        .await?;
        existing.insert(code.clone(), guuid.clone());
        created.push(json!({"code": code, "geo_id": guuid}));
    }
    tx.commit().await?;
    Ok(json!({"lay_id": lay_id, "created": created, "updated": updated, "missing_parent": missing_parent}))
}

/// Sets the geometry (GeoJSON in EPSG:4326, stored as 2D multi-geometries) of units by code.
pub async fn put_level_geometries(db: &Db, reg_id: &str, level: i64, geometries: &Map<String, Value>) -> DbResult<Value> {
    let lay_id = level_lay_id(reg_id, level);
    let (mut done, mut unknown) = (0u64, vec![]);
    let mut client = db.client().await?;
    let tx = client.transaction().await?;
    for (code, geom) in geometries {
        let n = execute_on(
            &tx,
            "UPDATE geo.layer_data SET geom = ST_Multi(ST_SetSRID(ST_Force2D(ST_GeomFromGeoJSON(%s)), 4326))
               WHERE lay_id = %s AND code = %s",
            &params![geom.to_string(), lay_id.clone(), code.clone()],
        )
        .await?;
        if n > 0 {
            done += n;
        } else {
            unknown.push(Value::String(code.clone()));
        }
    }
    tx.commit().await.map_err(DbError::from)?;
    Ok(json!({"lay_id": lay_id, "updated": done, "unknown_codes": unknown}))
}

/// Hazard event footprints of a region (layer <REG>_haz, laytype hazevents, created when missing),
/// upserted by event. The unit id is 'hz:<event_id>:<REG>' - never a numeric admin prefix.
pub async fn put_hazevents(db: &Db, reg_id: &str, source: &str, features: &[Value]) -> DbResult<Value> {
    let lay_id = format!("{reg_id}_haz");
    let mut client = db.client().await?;
    let tx = client.transaction().await?;
    execute_on(
        &tx,
        "INSERT INTO geo.layers (reg_id, lay_id, label, name, description, source, laytype_id)
           VALUES (%s, %s, 'Hazardous Events', 'Hazardous Events', 'Hazard event footprints', %s, 'hazevents')
           ON CONFLICT (lay_id) DO NOTHING",
        &params![reg_id, lay_id.clone(), source],
    )
    .await?;
    let mut done = 0;
    for f in features {
        let event_id = s(f, "event_id").unwrap_or_default();
        execute_on(
            &tx,
            "INSERT INTO geo.layer_data (guuid, lay_id, code, name, label, fullname, extid, iso_code, geom)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s,
                       ST_MakeValid(ST_SetSRID(ST_Force2D(ST_GeomFromGeoJSON(%s)), 4326)))
               ON CONFLICT (guuid) DO UPDATE SET code = EXCLUDED.code, name = EXCLUDED.name, label = EXCLUDED.label,
                   fullname = EXCLUDED.fullname, extid = EXCLUDED.extid, iso_code = EXCLUDED.iso_code, geom = EXCLUDED.geom",
            &params![
                format!("hz:{event_id}:{reg_id}"),
                lay_id.clone(),
                s(f, "type"),
                s(f, "name"),
                s(f, "alert"),
                s(f, "description"),
                event_id,
                s(f, "iso3"),
                f.get("geometry").cloned().unwrap_or(Value::Null).to_string()
            ],
        )
        .await?;
        done += 1;
    }
    tx.commit().await.map_err(DbError::from)?;
    Ok(json!({"lay_id": lay_id, "upserted": done}))
}
