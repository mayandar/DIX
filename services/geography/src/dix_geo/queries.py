# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Geography SQL (schema geo). The admin hierarchy is read with
# the guuid prefix rule (ancestor = LEFT(guuid, N*5)), never by recursion;
# shared by the REST router and the MCP tools. Writes (regions, admin units
# by level, geometries) generate guuids here, so the rule is kept in one place.

import json

from dix_common.db import fetch_all, fetch_one, transaction
from dix_common.sql import ancestor_ids

# Level of an admin layer from DIX's lay_id convention: <REG>_country = 0, <REG>_levN = N.
LEVEL_EXPR = """CASE
    WHEN l.lay_id = l.reg_id || '_country' THEN 0
    WHEN l.lay_id ~ ('^' || l.reg_id || '_lev[0-9]+$') THEN substring(l.lay_id FROM '_lev([0-9]+)$')::int
    ELSE NULL END"""

GEO_COLUMNS = f"""ld.guuid AS geo_id, ld.guuid_parent AS parent_id, ld.lay_id, l.reg_id, l.laytype_id,
    {LEVEL_EXPR} AS level,
    ld.code, ld.iso_code, ld.name, ld.label, ld.fullname,
    COALESCE(ld.label, ld.fullname, ld.name, ld.code) AS display_name,
    (ld.geom IS NOT NULL) AS has_geometry"""

GEO_FROM = "FROM geo.layer_data ld JOIN geo.layers l ON l.lay_id = ld.lay_id"


def list_regions(only_with_layers: bool = True) -> list[dict]:
    where = "WHERE EXISTS (SELECT 1 FROM geo.layers l WHERE l.reg_id = r.region_id)" if only_with_layers else ""
    return fetch_all(
        f"""SELECT r.region_id, r.name, r.description, r.lang, r.tags
            FROM geo.region r {where} ORDER BY r.name"""
    )


def get_region(reg_id: str) -> dict | None:
    row = fetch_one(
        "SELECT region_id, name, description, lang, tags, created, updated FROM geo.region WHERE region_id = %s",
        (reg_id,),
    )
    if row:
        row["levels"] = region_levels(reg_id)
        row["country"] = fetch_one(f"SELECT {GEO_COLUMNS} {GEO_FROM} WHERE ld.lay_id = %s LIMIT 1", (f"{reg_id}_country",))
    return row


def region_levels(reg_id: str) -> list[dict]:
    return fetch_all(
        f"""SELECT {LEVEL_EXPR} AS level, l.lay_id, l.label, l.name, l.description,
                   (SELECT count(*) FROM geo.layer_data ld WHERE ld.lay_id = l.lay_id) AS units
            FROM geo.layers l
            WHERE l.reg_id = %s AND l.laytype_id = 'admin'
            ORDER BY 1 NULLS LAST, l.lay_id""",
        (reg_id,),
    )


def list_layers(reg_id: str, laytype: str | None = None) -> list[dict]:
    sql = """SELECT l.lay_id, l.reg_id, l.laytype_id, t.laytype_name, l.label, l.name, l.description,
                    l.source, l.year_ini, l.year_end,
                    (SELECT count(*) FROM geo.layer_data ld WHERE ld.lay_id = l.lay_id) AS features
             FROM geo.layers l LEFT JOIN geo.layer_type t ON t.id = l.laytype_id
             WHERE l.reg_id = %s"""
    params: list = [reg_id]
    if laytype:
        sql += " AND l.laytype_id = %s"
        params.append(laytype)
    return fetch_all(sql + " ORDER BY l.laytype_id, l.lay_id", params)


def get_geography(geo_id: str) -> dict | None:
    return fetch_one(f"SELECT {GEO_COLUMNS} {GEO_FROM} WHERE ld.guuid = %s", (geo_id,))


def children(geo_id: str) -> list[dict]:
    return fetch_all(
        f"SELECT {GEO_COLUMNS} {GEO_FROM} WHERE ld.guuid_parent = %s ORDER BY display_name", (geo_id,)
    )


def ancestors(geo_id: str) -> list[dict]:
    ids = ancestor_ids(geo_id)
    if not ids:
        return []
    return fetch_all(
        f"SELECT {GEO_COLUMNS} {GEO_FROM} WHERE ld.guuid = ANY(%s) ORDER BY length(ld.guuid)", (ids,)
    )


def units_at_level(reg_id: str, level: int) -> list[dict]:
    lay_id = f"{reg_id}_country" if level == 0 else f"{reg_id}_lev{level}"
    return fetch_all(f"SELECT {GEO_COLUMNS} {GEO_FROM} WHERE ld.lay_id = %s ORDER BY display_name", (lay_id,))


def search(q: str, reg_id: str | None = None, level: int | None = None, limit: int = 20) -> list[dict]:
    """Code / ISO3166 code (exact) or name / fullname / label (partial); exact matches rank first."""
    exact = q.strip()
    like = f"%{exact}%"
    where = ["(ld.code = %s OR ld.iso_code = %s OR ld.name ILIKE %s OR ld.fullname ILIKE %s OR ld.label ILIKE %s)"]
    params: list = [exact, exact, like, like, like]
    if reg_id:
        where.append("l.reg_id = %s")
        params.append(reg_id)
    if level is not None:
        where.append(f"({LEVEL_EXPR}) = %s")
        params.append(level)
    sql = f"""SELECT {GEO_COLUMNS},
                  CASE WHEN ld.code = %s OR ld.iso_code = %s THEN 0
                       WHEN ld.name ILIKE %s OR ld.label ILIKE %s THEN 1
                       WHEN ld.name ILIKE %s OR ld.label ILIKE %s THEN 2 ELSE 3 END AS match_rank
              {GEO_FROM}
              WHERE {' AND '.join(where)}
              ORDER BY match_rank, length(ld.guuid), display_name
              LIMIT %s"""
    return fetch_all(sql, [exact, exact, exact, exact, like, like] + params + [limit])


def locate_point(lon: float, lat: float, reg_id: str | None = None) -> list[dict]:
    """Admin units containing a point, country first."""
    sql = f"""SELECT {GEO_COLUMNS} {GEO_FROM}
              WHERE l.laytype_id = 'admin' AND ld.geom IS NOT NULL
                AND ST_Contains(ld.geom, ST_SetSRID(ST_MakePoint(%s, %s), 4326))"""
    params: list = [lon, lat]
    if reg_id:
        sql += " AND l.reg_id = %s"
        params.append(reg_id)
    return fetch_all(sql + " ORDER BY length(ld.guuid)", params)


def features(
    geo_ids: list[str] | None = None,
    lay_id: str | None = None,
    simplify: float = 0.0,
    limit: int = 5000,
) -> dict:
    """GeoJSON FeatureCollection for a list of ids or a whole layer; simplify in degrees (0 = exact)."""
    geom = "ST_SimplifyPreserveTopology(ld.geom, %s)" if simplify > 0 else "ld.geom"
    params: list = [simplify] if simplify > 0 else []
    where = ["ld.geom IS NOT NULL"]
    if geo_ids:
        where.append("ld.guuid = ANY(%s)")
        params.append(geo_ids)
    if lay_id:
        where.append("ld.lay_id = %s")
        params.append(lay_id)
    rows = fetch_all(
        f"""SELECT {GEO_COLUMNS}, ST_AsGeoJSON({geom}, 6) AS geometry
            {GEO_FROM} WHERE {' AND '.join(where)} LIMIT %s""",
        params + [limit],
    )
    return {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "id": r["geo_id"],
                "geometry": json.loads(r.pop("geometry")),
                "properties": r,
            }
            for r in rows
        ],
    }


def intersecting(geometry: dict, lay_id: str, limit: int = 5000) -> list[dict]:
    """
    Units of one layer whose area meets a shape (GeoJSON, EPSG:4326), even partly: the shape
    overlaps, covers or lies inside the unit. Units that only share a border with it do not count.
    """
    return fetch_all(
        f"""WITH s AS (SELECT ST_MakeValid(ST_SetSRID(ST_Force2D(ST_GeomFromGeoJSON(%s)), 4326)) AS g)
            SELECT {GEO_COLUMNS} {GEO_FROM} CROSS JOIN s
            WHERE ld.lay_id = %s AND ld.geom IS NOT NULL AND ld.geom && s.g
              AND ST_Intersects(ld.geom, s.g) AND NOT ST_Touches(ld.geom, s.g)
            ORDER BY display_name LIMIT %s""",
        (json.dumps(geometry), lay_id, limit),
    )


def tree(reg_id: str, max_level: int = 2) -> list[dict]:
    """Nested admin tree for a region, country at the root, down to max_level."""
    rows = fetch_all(
        f"""SELECT * FROM (SELECT {GEO_COLUMNS} {GEO_FROM} WHERE l.reg_id = %s AND l.laytype_id = 'admin') t
            WHERE t.level <= %s ORDER BY t.level, t.display_name""",
        (reg_id, max_level),
    )
    nodes = {r["geo_id"]: {"id": r["geo_id"], "label": r["display_name"], "level": r["level"], "children": []} for r in rows}
    roots = []
    for r in rows:
        parent = nodes.get(r["parent_id"]) if r["parent_id"] else None
        (parent["children"] if parent else roots).append(nodes[r["geo_id"]])
    return roots


# ----------------------------------------------------------------- writes

def level_lay_id(reg_id: str, level: int) -> str:
    return f"{reg_id}_country" if level == 0 else f"{reg_id}_lev{level}"


LEVEL_NAMES = {0: ("Country", "National Layer"), 1: ("Level 1", "First Subnational Layer"),
               2: ("Level 2", "Second Subnational Layer"), 3: ("Level 3", "Third Subnational Layer")}


def upsert_region(reg_id: str, body: dict) -> dict:
    """Creates or updates a region; fields not given keep their value."""
    cols = [c for c in ("name", "description", "lang", "sources", "tags") if body.get(c) is not None]
    with transaction() as cur:
        cur.execute("""INSERT INTO geo.region (region_id, name, created, updated) VALUES (%s, %s, now(), now())
                       ON CONFLICT (region_id) DO NOTHING""", (reg_id, body.get("name") or reg_id))
        if cols:
            cur.execute(f"UPDATE geo.region SET {', '.join(f'{c} = %s' for c in cols)}, updated = now() WHERE region_id = %s",
                        [body[c] for c in cols] + [reg_id])
    return get_region(reg_id)


def _next_guuid(cur, parent: str | None) -> str:
    """Next child id under parent (parent + 5 digits), or the next root id: max sibling + 1."""
    if parent:
        cur.execute("SELECT max(right(guuid, 5)::int) AS n FROM geo.layer_data WHERE guuid_parent = %s AND guuid ~ '^[0-9]+$'",
                    (parent,))
    else:
        cur.execute("SELECT max(guuid::int) AS n FROM geo.layer_data WHERE length(guuid) = 5 AND guuid ~ '^[0-9]{5}$'")
    n = (cur.fetchone()["n"] or 0) + 1
    if n > 99999:
        raise ValueError(f"no free guuid under {parent or 'the root'}")
    return f"{parent or ''}{n:05d}"


def put_level_units(reg_id: str, level: int, units: list[dict], label: str | None = None) -> dict:
    """
    Adds a region's admin units at one level (0 = country). The layer is
    created when missing. A unit whose code already exists in the layer is
    kept (its name, label and iso_code are updated); a new one gets a guuid
    under its parent (parent_code in the level above; level 1 hangs from the
    country) and a fullname "<parent fullname>/<name>". Units whose parent is
    unknown are not added and are reported.
    """
    lay_id = level_lay_id(reg_id, level)
    created, updated, missing_parent = [], [], []
    with transaction() as cur:
        cur.execute("SELECT pg_advisory_xact_lock(hashtext('geo.layer_data guuid'))")
        default_label, default_desc = LEVEL_NAMES.get(level, (f"Level {level}", f"Subnational layer {level}"))
        cur.execute(
            """INSERT INTO geo.layers (reg_id, lay_id, label, name, description, source, laytype_id)
               VALUES (%s, %s, %s, %s, %s, 'dix-etl', 'admin')
               ON CONFLICT (lay_id) DO UPDATE SET label = COALESCE(EXCLUDED.label, geo.layers.label)""",
            (reg_id, lay_id, label or default_label, label or default_label, default_desc),
        )
        cur.execute("SELECT code, guuid FROM geo.layer_data WHERE lay_id = %s", (lay_id,))
        existing = {r["code"]: r["guuid"] for r in cur.fetchall()}
        parents: dict[str, dict] = {}
        if level >= 1:
            cur.execute("SELECT code, guuid, COALESCE(fullname, name) AS fullname FROM geo.layer_data WHERE lay_id = %s",
                        (level_lay_id(reg_id, level - 1),))
            parents = {r["code"]: r for r in cur.fetchall()}
        country = next(iter(parents.values()), None) if level == 1 else None
        for u in units:
            code, name = str(u["code"]), u["name"]
            if code in existing:
                cur.execute("""UPDATE geo.layer_data SET name = %s, label = COALESCE(%s, label), iso_code = COALESCE(%s, iso_code)
                               WHERE guuid = %s""", (name, u.get("label"), u.get("iso_code"), existing[code]))
                updated.append(code)
                continue
            parent = None
            if level >= 1:
                parent = parents.get(str(u["parent_code"])) if u.get("parent_code") else country
                if not parent:
                    missing_parent.append(code)
                    continue
            guuid = _next_guuid(cur, parent["guuid"] if parent else None)
            fullname = f"{parent['fullname']}/{name}" if parent else name
            cur.execute(
                """INSERT INTO geo.layer_data (guuid, lay_id, gid, label, code, name, guuid_parent, iso_code, fullname)
                   VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)""",
                (guuid, lay_id, u.get("gid") or (reg_id if level == 0 else None), u.get("label") or name.upper(), code,
                 name, parent["guuid"] if parent else None, u.get("iso_code"), fullname),
            )
            existing[code] = guuid
            created.append({"code": code, "geo_id": guuid})
    return {"lay_id": lay_id, "created": created, "updated": len(updated), "missing_parent": missing_parent}


def put_level_geometries(reg_id: str, level: int, geometries: dict[str, dict]) -> dict:
    """Sets the geometry (GeoJSON, any CRS-free 2D/3D geometry in EPSG:4326) of units by code."""
    lay_id = level_lay_id(reg_id, level)
    done, unknown = 0, []
    with transaction() as cur:
        for code, geom in geometries.items():
            cur.execute(
                """UPDATE geo.layer_data SET geom = ST_Multi(ST_SetSRID(ST_Force2D(ST_GeomFromGeoJSON(%s)), 4326))
                   WHERE lay_id = %s AND code = %s""",
                (json.dumps(geom), lay_id, str(code)),
            )
            if cur.rowcount:
                done += cur.rowcount
            else:
                unknown.append(code)
    return {"lay_id": lay_id, "updated": done, "unknown_codes": unknown}


def put_hazevents(reg_id: str, source: str, features: list[dict]) -> dict:
    """
    Hazard event footprints of a region (layer <REG>_haz, laytype hazevents, created when missing),
    upserted by event: each feature has event_id, type, name, alert, description, iso3 and a GeoJSON
    geometry (EPSG:4326). The unit id is 'hz:<event_id>:<REG>' - never a numeric admin prefix.
    """
    lay_id = f"{reg_id}_haz"
    with transaction() as cur:
        cur.execute(
            """INSERT INTO geo.layers (reg_id, lay_id, label, name, description, source, laytype_id)
               VALUES (%s, %s, 'Hazardous Events', 'Hazardous Events', 'Hazard event footprints', %s, 'hazevents')
               ON CONFLICT (lay_id) DO NOTHING""",
            (reg_id, lay_id, source),
        )
        done = 0
        for f in features:
            cur.execute(
                """INSERT INTO geo.layer_data (guuid, lay_id, code, name, label, fullname, extid, iso_code, geom)
                   VALUES (%s, %s, %s, %s, %s, %s, %s, %s,
                           ST_MakeValid(ST_SetSRID(ST_Force2D(ST_GeomFromGeoJSON(%s)), 4326)))
                   ON CONFLICT (guuid) DO UPDATE SET code = EXCLUDED.code, name = EXCLUDED.name, label = EXCLUDED.label,
                       fullname = EXCLUDED.fullname, extid = EXCLUDED.extid, iso_code = EXCLUDED.iso_code, geom = EXCLUDED.geom""",
                (f"hz:{f['event_id']}:{reg_id}", lay_id, f.get("type"), f.get("name"), f.get("alert"),
                 f.get("description"), f["event_id"], f.get("iso3"), json.dumps(f["geometry"])),
            )
            done += 1
    return {"lay_id": lay_id, "upserted": done}
