// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Dasymetric SQL (schema dsm; admin unit names read from geo). Lists sources, grids and
// layers, writes layers, and distributes values known per admin unit over a layer's hexagons: each
// unit's value goes to the pieces whose geo_id starts with the unit's guuid, in proportion to the
// layer's land cover weight (area share when the unit has no weighted land), then is summed per
// hexagon ("spread", counts) or averaged by weight ("assign", rates). Grids themselves are built by
// the Python command dix-dsm-build.

use dix_common::db::{Db, DbResult, P, Row};
use dix_common::params;
use dix_common::sql::regions_of;
use indexmap::IndexMap;
use serde_json::Value;

use crate::lulc::{Weights, weight_sql};

const LAYER_COLS: &str = "l.layer_id, l.name, l.description, l.preset, l.weights, l.grid_id, g.reg_id, g.h3_res, g.cells,
                g.pieces, g.units, g.area_ha, g.built_at, s.src_id, s.name AS source, s.year AS lulc_year,
                s.resolution_m, s.scheme, s.date_from, s.date_to";
const LAYER_FROM: &str = "dsm.layers l JOIN dsm.grids g ON g.grid_id = l.grid_id JOIN dsm.sources s ON s.src_id = g.src_id";

pub async fn list_layers(db: &Db, reg_id: Option<&str>) -> DbResult<Vec<Row>> {
    let mut sql = format!("SELECT {LAYER_COLS} FROM {LAYER_FROM}");
    let mut p = vec![];
    if let Some(r) = reg_id.filter(|r| !r.is_empty()) {
        sql += " WHERE g.reg_id = ANY(%s)";
        p.push(P::TextArr(regions_of(r)));
    }
    db.all(&(sql + " ORDER BY g.reg_id, g.h3_res, l.preset NULLS LAST, l.layer_id"), &p).await
}

pub async fn get_layer(db: &Db, layer_id: &str) -> DbResult<Option<Row>> {
    db.one(&format!("SELECT {LAYER_COLS} FROM {LAYER_FROM} WHERE l.layer_id = %s"), &params![layer_id]).await
}

pub async fn list_grids(db: &Db, reg_id: Option<&str>) -> DbResult<Vec<Row>> {
    let mut sql = "SELECT g.*, s.name AS source, s.year AS lulc_year, s.resolution_m, s.date_from, s.date_to,
                    (SELECT count(*) FROM dsm.layers l WHERE l.grid_id = g.grid_id) AS layers
             FROM dsm.grids g JOIN dsm.sources s ON s.src_id = g.src_id"
        .to_string();
    let mut p = vec![];
    if let Some(r) = reg_id.filter(|r| !r.is_empty()) {
        sql += " WHERE g.reg_id = %s";
        p.push(P::from(r));
    }
    db.all(&(sql + " ORDER BY g.reg_id, g.h3_res"), &p).await
}

pub async fn get_grid(db: &Db, grid_id: &str) -> DbResult<Option<Row>> {
    db.one("SELECT * FROM dsm.grids WHERE grid_id = %s", &params![grid_id]).await
}

pub async fn list_sources(db: &Db) -> DbResult<Vec<Row>> {
    db.all("SELECT * FROM dsm.sources ORDER BY src_id", &[]).await
}

pub async fn upsert_layer(
    db: &Db,
    layer_id: &str,
    grid_id: &str,
    name: &str,
    description: Option<&str>,
    preset: Option<&str>,
    weights: &Weights,
) -> DbResult<Option<Row>> {
    db.execute(
        "INSERT INTO dsm.layers (layer_id, grid_id, name, description, preset, weights)
           VALUES (%s, %s, %s, %s, %s, %s)
           ON CONFLICT (layer_id) DO UPDATE SET grid_id = EXCLUDED.grid_id, name = EXCLUDED.name,
               description = EXCLUDED.description, preset = EXCLUDED.preset, weights = EXCLUDED.weights",
        &params![layer_id, grid_id, name, description, preset, serde_json::to_value(weights).unwrap_or(Value::Null)],
    )
    .await?;
    get_layer(db, layer_id).await
}

pub async fn delete_layer(db: &Db, layer_id: &str) -> DbResult<bool> {
    Ok(db.execute("DELETE FROM dsm.layers WHERE layer_id = %s", &params![layer_id]).await? > 0)
}

/// Pieces under each value's unit: one hash join per guuid length (a prefix LIKE with a pattern
/// taken from another table cannot use an index). `grid` is the grid id's placeholder ($n).
fn matches(lengths: impl Iterator<Item = usize>, grid: &str) -> String {
    let mut ls: Vec<usize> = lengths.collect();
    ls.sort();
    ls.dedup();
    ls.iter()
        .map(|n| {
            format!(
                "SELECT v.src, v.val, c.h3, c.geo_id, c.area_ha, c.class_ha FROM v
            JOIN dsm.grid_cells c ON c.grid_id = {grid} AND left(c.geo_id, {n}) = v.src
            WHERE length(v.src) = {n}"
            )
        })
        .collect::<Vec<_>>()
        .join(" UNION ALL ")
}

fn chars(s: &str) -> usize {
    s.chars().count()
}

/// One pass of the distribution for {geo_id: value}: per hexagon the spread value, the weighted
/// sum and weight for averaging, and the hectares; per unit how it was spread. Units with no
/// piece are absent from the unit rows.
pub async fn distribute_round(db: &Db, grid_id: &str, weights: &Weights, values: &IndexMap<String, f64>) -> DbResult<(Vec<Row>, Vec<Row>)> {
    if values.is_empty() {
        return Ok((vec![], vec![]));
    }
    let w = weight_sql(weights, "m.class_ha");
    let ids: Vec<String> = values.keys().cloned().collect();
    let vals: Vec<f64> = values.values().copied().collect();
    let ctes = format!(
        "WITH v AS (SELECT src, val FROM unnest($1::text[], $2::float8[]) AS x(src, val)),
               p AS (SELECT src, val, h3, area_ha AS a, {w} AS w
                     FROM ({}) m),
               t AS (SELECT src, sum(w) AS ws, sum(a) AS wa, count(DISTINCT h3) AS cells FROM p GROUP BY src)",
        matches(ids.iter().map(|i| chars(i)), "$3")
    );
    let p = params![ids, vals, grid_id];
    let client = db.client().await?;
    let cells = dix_common::db::all_on(
        &client,
        &format!(
            "{ctes}
                SELECT p.h3,
                       sum(CASE WHEN t.ws > 0 THEN p.val * p.w / t.ws WHEN t.wa > 0 THEN p.val * p.a / t.wa ELSE 0 END)
                           AS spread,
                       sum(CASE WHEN t.ws > 0 THEN p.val * p.w ELSE p.val * p.a END) AS vw,
                       sum(CASE WHEN t.ws > 0 THEN p.w ELSE p.a END) AS ww,
                       sum(p.a) AS area_ha, sum(p.w) AS weight, array_agg(DISTINCT p.src) AS units
                FROM p JOIN t USING (src) GROUP BY p.h3"
        ),
        &p,
    )
    .await?;
    let units =
        dix_common::db::all_on(&client, &format!("{ctes} SELECT src AS geo_id, ws > 0 AS weighted, cells, wa AS area_ha FROM t"), &p).await?;
    Ok((cells, units))
}

/// The layer itself, piece by piece (hexagon x admin unit), optionally only under one admin unit.
pub async fn layer_pieces(db: &Db, grid_id: &str, weights: &Weights, geo_id: Option<&str>) -> DbResult<Vec<Row>> {
    let mut sql =
        format!("SELECT h3, geo_id, {} AS weight, area_ha, class_ha FROM dsm.grid_cells c WHERE grid_id = %s", weight_sql(weights, "c.class_ha"));
    let mut p = params![grid_id];
    if let Some(g) = geo_id.filter(|g| !g.is_empty()) {
        sql += " AND left(geo_id, %s) = %s";
        p.push(P::Int(chars(g) as i64));
        p.push(P::from(g));
    }
    db.all(&sql, &p).await
}

/// A hexagon's pieces (one per admin unit) with the unit's name and hectares per class.
pub async fn cell_pieces(db: &Db, grid_id: &str, h3: &str) -> DbResult<Vec<Row>> {
    db.all(
        "SELECT c.geo_id, COALESCE(ld.label, ld.fullname, ld.name) AS geo_name, c.area_ha, c.class_ha
           FROM dsm.grid_cells c LEFT JOIN geo.layer_data ld ON ld.guuid = c.geo_id
           WHERE c.grid_id = %s AND c.h3 = %s ORDER BY c.area_ha DESC",
        &params![grid_id, h3],
    )
    .await
}

/// Hexagons of a grid under the given admin units (the area they cover, in cells of the grid).
pub async fn count_cells(db: &Db, grid_id: &str, geo_ids: &[String]) -> DbResult<i64> {
    if geo_ids.is_empty() {
        return Ok(0);
    }
    let sql = format!(
        "WITH v AS (SELECT DISTINCT src, 0::float8 AS val FROM unnest($1::text[]) AS x(src))
            SELECT count(DISTINCT h3) AS n FROM ({}) m",
        matches(geo_ids.iter().map(|i| chars(i)), "$2")
    );
    Ok(db.scalar(&sql, &params![geo_ids.to_vec(), grid_id]).await?.as_i64().unwrap_or(0))
}
