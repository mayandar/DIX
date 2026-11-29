# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Dasymetric SQL (schema dsm; admin units read from geo). Lists
# sources, grids and layers; writes a grid's hexagon x admin unit pieces
# (COPY) and its layers; and distributes values known per admin unit over a
# layer's hexagons: each unit's value goes to the pieces whose geo_id starts
# with the unit's guuid, in proportion to the layer's land cover weight
# (area share when the unit has no weighted land), then is summed per
# hexagon ("spread", counts) or averaged by weight ("assign", rates).

from dix_common.db import fetch_all, fetch_one, transaction
from psycopg.types.json import Json

from dix_dsm import lulc

# ---------------------------------------------------------------- geography (read from geo)

# Units stored in lon/lat; a few regions hold units in projected metres (EGY, TTO): those are left out.
VALID_LONLAT = """ST_XMin(ld.geom) >= -180 AND ST_XMax(ld.geom) <= 180
                  AND ST_YMin(ld.geom) >= -90 AND ST_YMax(ld.geom) <= 90"""

SPLIT_POINTS = 2048  # admin_units: a unit with more points is subdivided


def region_bounds(reg_id: str) -> tuple | None:
    """(west, south, east, north) of a region's admin units."""
    row = fetch_one(
        f"""SELECT ST_XMin(e) w, ST_YMin(e) s, ST_XMax(e) e, ST_YMax(e) n
            FROM (SELECT ST_Extent(ld.geom)::geometry e FROM geo.layer_data ld JOIN geo.layers l ON l.lay_id = ld.lay_id
                  WHERE l.reg_id = %s AND l.laytype_id = 'admin' AND ld.geom IS NOT NULL AND {VALID_LONLAT}) x""",
        (reg_id,))
    return (row["w"], row["s"], row["e"], row["n"]) if row and row["w"] is not None else None


def admin_units(reg_id: str) -> list[dict]:
    """Every admin unit of a region with a polygon: {geo_id, level, geojson} (level from the guuid: 5 characters
    per level), simplified to ~10 m, which is finer than the land cover pixels (ST_Simplify, not the GEOS
    ST_SimplifyPreserveTopology: a unit with an unclosed ring, as in PRT, would stop the whole region).
    A unit of more than SPLIT_POINTS points comes as several rows of the same geo_id (ST_Subdivide, after
    ST_MakeValid, which subdividing needs): the grid build rasterises, on each raster block, only the pieces
    that touch it, instead of a whole country outline per block (IND, a single unit, went from ~15 h to
    minutes)."""
    return fetch_all(
        """WITH u AS (SELECT ld.guuid AS geo_id, length(ld.guuid) / 5 - 1 AS level,
                             ST_Simplify(ld.geom, 0.0001, true) AS g
                      FROM geo.layer_data ld JOIN geo.layers l ON l.lay_id = ld.lay_id
                      WHERE l.reg_id = %s AND l.laytype_id = 'admin' AND ld.geom IS NOT NULL
                        AND NOT ST_IsEmpty(ld.geom) AND ST_Dimension(ld.geom) = 2 AND """ + VALID_LONLAT + """)
           SELECT geo_id, level, ST_AsGeoJSON(g, 6) AS geojson FROM u WHERE ST_NPoints(g) <= %s
           UNION ALL
           SELECT geo_id, level, ST_AsGeoJSON(p, 6) FROM u,
                  LATERAL ST_Subdivide(ST_CollectionExtract(ST_MakeValid(g), 3), %s) p
           WHERE ST_NPoints(g) > %s
           ORDER BY 1""", (reg_id, SPLIT_POINTS, SPLIT_POINTS // 2, SPLIT_POINTS))


def region_cover(reg_id: str) -> list[tuple]:
    """Boxes (west, south, east, north) of the land parts of a region's coarsest subdivision (level 1, or
    the country when it has none): what a land cover raster must cover, without the ocean between a
    country and its far islands (Easter Island, the Azores...)."""
    rows = fetch_all(
        f"""WITH u AS (SELECT ld.geom, length(ld.guuid) AS len FROM geo.layer_data ld
                       JOIN geo.layers l ON l.lay_id = ld.lay_id
                       WHERE l.reg_id = %s AND l.laytype_id = 'admin' AND ld.geom IS NOT NULL AND {VALID_LONLAT}),
                 lvl AS (SELECT COALESCE(min(len) FILTER (WHERE len >= 10), min(len)) AS len FROM u)
            SELECT DISTINCT round(ST_XMin(d.geom)::numeric, 3) w, round(ST_YMin(d.geom)::numeric, 3) s,
                            round(ST_XMax(d.geom)::numeric, 3) e, round(ST_YMax(d.geom)::numeric, 3) n
            FROM u JOIN lvl ON u.len = lvl.len, LATERAL ST_Dump(u.geom) d
            WHERE ST_Dimension(d.geom) = 2""", (reg_id,))
    return [(float(r["w"]), float(r["s"]), float(r["e"]), float(r["n"])) for r in rows]


def regions_with_admin() -> list[str]:
    return [r["reg_id"] for r in fetch_all(
        f"""SELECT DISTINCT l.reg_id FROM geo.layers l JOIN geo.layer_data ld ON ld.lay_id = l.lay_id
            WHERE l.laytype_id = 'admin' AND ld.geom IS NOT NULL AND {VALID_LONLAT} ORDER BY 1""")]


def unit_names(geo_ids: list[str]) -> dict[str, str]:
    rows = fetch_all("SELECT guuid, COALESCE(label, fullname, name) AS name FROM geo.layer_data WHERE guuid = ANY(%s)",
                     (geo_ids,))
    return {r["guuid"]: r["name"] for r in rows}


# ---------------------------------------------------------------- sources, grids, layers

LAYER_COLS = """l.layer_id, l.name, l.description, l.preset, l.weights, l.grid_id, g.reg_id, g.h3_res, g.cells,
                g.pieces, g.units, g.area_ha, g.built_at, s.src_id, s.name AS source, s.year AS lulc_year,
                s.resolution_m, s.scheme"""
LAYER_FROM = """dsm.layers l JOIN dsm.grids g ON g.grid_id = l.grid_id JOIN dsm.sources s ON s.src_id = g.src_id"""


def list_layers(reg_id: str | None = None) -> list[dict]:
    sql = f"SELECT {LAYER_COLS} FROM {LAYER_FROM}"
    params: list = []
    if reg_id:
        sql += " WHERE g.reg_id = %s"
        params.append(reg_id)
    return fetch_all(sql + " ORDER BY g.reg_id, g.h3_res, l.preset NULLS LAST, l.layer_id", params)


def get_layer(layer_id: str) -> dict | None:
    return fetch_one(f"SELECT {LAYER_COLS} FROM {LAYER_FROM} WHERE l.layer_id = %s", (layer_id,))


def list_grids(reg_id: str | None = None) -> list[dict]:
    sql = """SELECT g.*, s.name AS source, s.year AS lulc_year, s.resolution_m,
                    (SELECT count(*) FROM dsm.layers l WHERE l.grid_id = g.grid_id) AS layers
             FROM dsm.grids g JOIN dsm.sources s ON s.src_id = g.src_id"""
    params: list = []
    if reg_id:
        sql += " WHERE g.reg_id = %s"
        params.append(reg_id)
    return fetch_all(sql + " ORDER BY g.reg_id, g.h3_res", params)


def get_grid(grid_id: str) -> dict | None:
    return fetch_one("SELECT * FROM dsm.grids WHERE grid_id = %s", (grid_id,))


def list_sources() -> list[dict]:
    return fetch_all("SELECT * FROM dsm.sources ORDER BY src_id")


def upsert_source(s: dict) -> None:
    with transaction() as cur:
        cur.execute(
            """INSERT INTO dsm.sources (src_id, name, path, scheme, year, resolution_m, bounds, notes, date_from, date_to)
               VALUES (%(src_id)s, %(name)s, %(path)s, %(scheme)s, %(year)s, %(resolution_m)s, %(bounds)s, %(notes)s,
                       %(date_from)s, %(date_to)s)
               ON CONFLICT (src_id) DO UPDATE SET name = EXCLUDED.name, path = EXCLUDED.path, scheme = EXCLUDED.scheme,
                   year = EXCLUDED.year, resolution_m = EXCLUDED.resolution_m, bounds = EXCLUDED.bounds,
                   notes = EXCLUDED.notes, date_from = EXCLUDED.date_from, date_to = EXCLUDED.date_to""",
            {"date_from": None, "date_to": None, **s})


def replace_grid(grid_id: str, reg_id: str, src_id: str, h3_res: int, pieces: dict, stats: dict,
                 seconds: float) -> None:
    """Writes a grid and all its pieces in one transaction (the old pieces go; its layers stay)."""
    with transaction() as cur:
        cur.execute(
            """INSERT INTO dsm.grids (grid_id, reg_id, src_id, h3_res, cells, pieces, units, area_ha, seconds)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
               ON CONFLICT (grid_id) DO UPDATE SET reg_id = EXCLUDED.reg_id, src_id = EXCLUDED.src_id,
                   h3_res = EXCLUDED.h3_res, cells = EXCLUDED.cells, pieces = EXCLUDED.pieces, units = EXCLUDED.units,
                   area_ha = EXCLUDED.area_ha, seconds = EXCLUDED.seconds, built_at = now()""",
            (grid_id, reg_id, src_id, h3_res, stats["cells"], stats["pieces"], stats["units"], stats["area_ha"],
             seconds))
        cur.execute("DELETE FROM dsm.grid_cells WHERE grid_id = %s", (grid_id,))
        with cur.copy("COPY dsm.grid_cells (grid_id, h3, geo_id, area_ha, class_ha) FROM STDIN") as cp:
            for (cell, geo_id), ha in pieces.items():
                # area: hectares only (a count class such as GHS-POP's people is not land)
                cp.write_row((grid_id, cell, geo_id, round(float(ha[lulc.AREA_MASK].sum()), 3),
                              [round(float(v), 3) for v in ha]))
    with transaction() as cur:
        cur.execute("ANALYZE dsm.grid_cells")


def upsert_layer(layer_id: str, grid_id: str, name: str, description: str | None, preset: str | None,
                 weights: dict) -> dict:
    with transaction() as cur:
        cur.execute(
            """INSERT INTO dsm.layers (layer_id, grid_id, name, description, preset, weights)
               VALUES (%s, %s, %s, %s, %s, %s)
               ON CONFLICT (layer_id) DO UPDATE SET grid_id = EXCLUDED.grid_id, name = EXCLUDED.name,
                   description = EXCLUDED.description, preset = EXCLUDED.preset, weights = EXCLUDED.weights""",
            (layer_id, grid_id, name, description, preset, Json(weights)))
    return get_layer(layer_id)


def delete_layer(layer_id: str) -> bool:
    with transaction() as cur:
        cur.execute("DELETE FROM dsm.layers WHERE layer_id = %s", (layer_id,))
        return cur.rowcount > 0


# ---------------------------------------------------------------- distribution

def _matches(lengths: list[int]) -> str:
    """Pieces under each value's unit: one hash join per guuid length (a prefix LIKE with a pattern taken from
    another table cannot use an index)."""
    return " UNION ALL ".join(
        f"""SELECT v.src, v.val, c.h3, c.geo_id, c.area_ha, c.class_ha FROM v
            JOIN dsm.grid_cells c ON c.grid_id = %(grid)s AND left(c.geo_id, {int(n)}) = v.src
            WHERE length(v.src) = {int(n)}""" for n in sorted(set(lengths)))


def distribute_round(grid_id: str, weights: dict, values: dict[str, float]) -> tuple[list[dict], list[dict]]:
    """One pass of the distribution for {geo_id: value}: per hexagon the spread value (sum of value x piece
    weight / unit weight), the weighted sum and weight for averaging, and the hectares; per unit how it was
    spread. Units with no piece are absent from the unit rows."""
    if not values:
        return [], []
    w = lulc.weight_sql(weights, "m.class_ha")
    ids, vals = list(values), [float(values[k]) for k in values]
    ctes = f"""WITH v AS (SELECT src, val FROM unnest(%(ids)s::text[], %(vals)s::float8[]) AS x(src, val)),
               p AS (SELECT src, val, h3, area_ha AS a, {w} AS w
                     FROM ({_matches([len(i) for i in ids])}) m),
               t AS (SELECT src, sum(w) AS ws, sum(a) AS wa, count(DISTINCT h3) AS cells FROM p GROUP BY src)"""
    params = {"ids": ids, "vals": vals, "grid": grid_id}
    with transaction() as cur:
        cur.execute(
            f"""{ctes}
                SELECT p.h3,
                       sum(CASE WHEN t.ws > 0 THEN p.val * p.w / t.ws WHEN t.wa > 0 THEN p.val * p.a / t.wa ELSE 0 END)
                           AS spread,
                       sum(CASE WHEN t.ws > 0 THEN p.val * p.w ELSE p.val * p.a END) AS vw,
                       sum(CASE WHEN t.ws > 0 THEN p.w ELSE p.a END) AS ww,
                       sum(p.a) AS area_ha, sum(p.w) AS weight, array_agg(DISTINCT p.src) AS units
                FROM p JOIN t USING (src) GROUP BY p.h3""", params)
        cells = list(cur.fetchall())
        cur.execute(f"""{ctes} SELECT src AS geo_id, ws > 0 AS weighted, cells, wa AS area_ha FROM t""", params)
        units = list(cur.fetchall())
    return cells, units


def layer_pieces(grid_id: str, weights: dict, geo_id: str | None = None) -> list[dict]:
    """The layer itself, piece by piece (hexagon x admin unit): weight, hectares and hectares per class,
    optionally only under one admin unit."""
    sql = f"""SELECT h3, geo_id, {lulc.weight_sql(weights)} AS weight, area_ha, class_ha
              FROM dsm.grid_cells c WHERE grid_id = %s"""
    params: list = [grid_id]
    if geo_id:
        sql += " AND left(geo_id, %s) = %s"
        params += [len(geo_id), geo_id]
    return fetch_all(sql, params)


def cell_pieces(grid_id: str, h3: str) -> list[dict]:
    """A hexagon's pieces (one per admin unit) with the unit's name and hectares per class."""
    return fetch_all(
        """SELECT c.geo_id, COALESCE(ld.label, ld.fullname, ld.name) AS geo_name, c.area_ha, c.class_ha
           FROM dsm.grid_cells c LEFT JOIN geo.layer_data ld ON ld.guuid = c.geo_id
           WHERE c.grid_id = %s AND c.h3 = %s ORDER BY c.area_ha DESC""", (grid_id, h3))


def count_cells(grid_id: str, geo_ids: list[str]) -> int:
    """Hexagons of a grid under the given admin units (the area they cover, in cells of the grid)."""
    if not geo_ids:
        return 0
    row = fetch_one(
        f"""WITH v AS (SELECT DISTINCT src, 0::float8 AS val FROM unnest(%(ids)s::text[]) AS x(src))
            SELECT count(DISTINCT h3) AS n FROM ({_matches([len(i) for i in geo_ids])}) m""",
        {"ids": list(geo_ids), "grid": grid_id})
    return int(row["n"] or 0)
