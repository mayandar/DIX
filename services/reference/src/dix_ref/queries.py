# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Reference SQL (schema ref; geography read from geo). Lists
# datasets, reads values by place and year, resolves DIX_4's "best fit"
# lookup and aggregates values along the admin hierarchy using each
# reference's aggre_function / disagg_function; writes references and
# their values (CSV import merges by place and years). Sub-yearly values
# (pentads...) live in ref.ref_series: written by period, read per place.

import re
import unicodedata
import uuid

from dix_common import i18n
from dix_common.db import fetch_all, fetch_one, transaction
from dix_common.sql import ancestor_ids
from psycopg.types.json import Json

AGG_SQL = {
    "sum": "sum(value)",
    "average": "avg(value)",
    "avg": "avg(value)",
    "min": "min(value)",
    "max": "max(value)",
    "first": "(array_agg(value ORDER BY geogra_id))[1]",
    "last": "(array_agg(value ORDER BY geogra_id DESC))[1]",
}
# ref.ref_series periods are sub-yearly (pentads, dekads, months...); none lasts this many days.
MAX_PERIOD_DAYS = 400
# Disaggregation that copies a parent's value to every child (rates, prices, indices).
COPY_DOWN = {"equal", "copy", "same"}

# Closed vocabularies (DIX_4 reports.py); "none" is stored as NULL.
REFTYPES = ["economic", "geographic", "vulnerability", "exposure"]
METRICS = ["number", "rate", "percentage", "monetary"]
AGGRE_FUNCTIONS = ["none", "sum", "average", "min", "max", "first", "last"]
DISAGG_FUNCTIONS = ["none", "equal"]

# Admin level from DIX's lay_id convention: <REG>_country = 0, <REG>_levN = N.
LEVEL_EXPR = """CASE
    WHEN l.lay_id = l.reg_id || '_country' THEN 0
    WHEN l.lay_id ~ ('^' || l.reg_id || '_lev[0-9]+$') THEN substring(l.lay_id FROM '_lev([0-9]+)$')::int
    END"""

REF_COLUMNS = """r.ref_id, r.name, r.description, r.reftype, r.metric, r.citation, r.status,
    r.aggre_function, r.disagg_function, r.update_frequency, r.parent_id, r.ext_reference, r.options,
    COALESCE((SELECT array_agg(rr.region_id ORDER BY rr.region_id) FROM ref.ref_regions rr WHERE rr.ref_id = r.ref_id), '{}') AS regions"""

REGION_FILTER = """(NOT EXISTS (SELECT 1 FROM ref.ref_regions rr WHERE rr.ref_id = r.ref_id)
    OR EXISTS (SELECT 1 FROM ref.ref_regions rr WHERE rr.ref_id = r.ref_id AND rr.region_id = %s))"""

ITEMS_FROM = """FROM ref.ref_items i
    JOIN geo.layer_data ld ON ld.guuid = i.geogra_id
    JOIN geo.layers l ON l.lay_id = ld.lay_id"""


# Translated names (migration 017): ref.translation, ?lang=xx, the stored name as fallback.
REF_NAMES = i18n.Names("SELECT ref_id AS id, name FROM ref.translation WHERE lang = %s")


def translate_refs(obj, lang: str | None):
    """Reference names in `lang` wherever a response carries them ({ref_id, name}, nested too)."""
    names = REF_NAMES.get(lang)
    if not names:
        return obj

    def one(r: dict) -> None:
        if "ref_id" in r and "name" in r and names.get(r["ref_id"]):
            r["name"] = names[r["ref_id"]]

    return i18n.walk(obj, one)


def list_references(reg_id: str, reftype: str | None = None) -> list[dict]:
    sql = f"SELECT {REF_COLUMNS} FROM ref.reference r WHERE {REGION_FILTER}"
    params: list = [reg_id]
    if reftype:
        sql += " AND r.reftype = %s"
        params.append(reftype)
    return fetch_all(sql + " ORDER BY r.name", params)


def region_references(reg_id: str, geo_ids: list[str] | None = None,
                      year_from: int | None = None, year_to: int | None = None) -> dict:
    """
    References holding values in the region's admin units, with their coverage there (years,
    admin levels, value count) - what can be mapped and charted next to the region's damages
    (the dashboard's second variable). country_geo_id is the region's level 0 unit (guuid prefix
    of all its units, the place of its national series).

    Matching a damages query: with geo_ids, only values that describe those places count - at
    the place, below it (rolled up with the reference's aggre_function) or, for references that
    copy down (disagg 'equal'), at an ancestor; geo_ids of other regions are ignored, so a region
    none of them belongs to has no matching reference. With year_from / year_to, only values whose
    years overlap the period count, and min_year / max_year are clipped to it (in_period true).
    Geographic references (land cover, land area: they change slowly) are the exception: one with
    no values in the period is still listed with in_period false and min_year = max_year = its
    year nearest to the period.
    """
    country = fetch_one(
        "SELECT ld.guuid FROM geo.layer_data ld WHERE ld.lay_id = %s || '_country' ORDER BY ld.guuid LIMIT 1",
        (reg_id,),
    )
    where = ["l.reg_id = %(reg)s", "l.laytype_id = 'admin'", "i.value IS NOT NULL"]
    params: dict = {"reg": reg_id, "y0": year_from, "y1": year_to}
    period = ["TRUE"]
    if year_from is not None:
        period.append("COALESCE(i.year_end, i.year_ini) >= %(y0)s")
    if year_to is not None:
        period.append("i.year_ini <= %(y1)s")
    in_period = " AND ".join(period)
    if geo_ids is not None:
        ids = [g for g in geo_ids if g and len(g) % 5 == 0]
        params.update(
            at=ids,
            below=[g + "_%" for g in ids],
            above=sorted({a for g in ids for a in ancestor_ids(g)}),
            copy=sorted(COPY_DOWN),
        )
        where.append(
            """(i.geogra_id = ANY(%(at)s)
                OR (i.geogra_id LIKE ANY(%(below)s) AND lower(COALESCE(r.aggre_function, 'none')) <> 'none')
                OR (i.geogra_id = ANY(%(above)s) AND lower(COALESCE(r.disagg_function, '')) = ANY(%(copy)s)))"""
        )
    level = "length(i.geogra_id) / 5 - 1"
    rows = fetch_all(
        f"""WITH cov AS (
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
                WHERE {' AND '.join(where)}
                GROUP BY i.ref_id),
            near AS (
                SELECT cov.*, CASE WHEN before_p IS NULL THEN after_p WHEN after_p IS NULL THEN before_p
                                   WHEN %(y0)s::int - before_p <= after_p - %(y1)s::int THEN before_p
                                   ELSE after_p END AS nearest
                FROM cov)
            SELECT r.ref_id, r.name, r.description, r.reftype, r.metric, r.aggre_function, r.disagg_function,
                   r.parent_id, near.items_p > 0 AS in_period,
                   CASE WHEN near.items_p > 0 THEN near.items_p ELSE near.items_all END AS items,
                   CASE WHEN near.items_p > 0 THEN GREATEST(near.min_p, %(y0)s::int) ELSE near.nearest END AS min_year,
                   CASE WHEN near.items_p > 0 THEN LEAST(near.max_p, %(y1)s::int) ELSE near.nearest END AS max_year,
                   CASE WHEN near.items_p > 0 THEN near.levels_p ELSE near.levels_all END AS levels
            FROM ref.reference r JOIN near ON near.ref_id = r.ref_id
            WHERE (near.items_p > 0 OR (r.reftype = 'geographic' AND near.nearest IS NOT NULL))
              AND {REGION_FILTER.replace('%s', '%(reg)s')}
            ORDER BY r.reftype NULLS LAST, r.name""",
        params,
    )
    if country:
        rows += region_series_references(reg_id, country["guuid"], geo_ids, year_from, year_to)
    return {"reg_id": reg_id, "country_geo_id": country["guuid"] if country else None,
            "geo_ids": geo_ids, "year_from": year_from, "year_to": year_to, "references": rows}


def region_series_references(reg_id: str, country_geo_id: str, geo_ids: list[str] | None,
                             year_from: int | None, year_to: int | None) -> list[dict]:
    """
    References with values per period (ref.ref_series) in the region, as region_references lists
    them plus `series: true`, `date_from` / `date_to` and options.time_aggregation (how periods add
    up in time: 'sum' for amounts like rainfall, else average). A place matches when it, or one of
    its units below (aggre_function not none), has values. Index-only reads: the (ref_id, date_ini)
    index for dates and levels, the primary key (ref_id, geogra_id) for places.
    """
    out = []
    refs = fetch_all(
        f"""SELECT r.ref_id, r.name, r.description, r.reftype, r.metric, r.aggre_function, r.disagg_function,
                   r.parent_id, r.options->>'time_aggregation' AS time_aggregation
            FROM ref.reference r
            WHERE EXISTS (SELECT 1 FROM ref.ref_series s WHERE s.ref_id = r.ref_id)
              AND {REGION_FILTER.replace('%s', '%(reg)s')}""", {"reg": reg_id})
    ids = [g for g in (geo_ids or []) if g and len(g) % 5 == 0 and g.startswith(country_geo_id)]
    if geo_ids is not None and not ids:
        return out
    for r in refs:
        places = ids or [country_geo_id]
        rolls = (r["aggre_function"] or "none").lower() != "none"
        hit = fetch_one(
            # two EXISTS, not one with OR: each is a primary-key range probe (the OR scanned the series)
            """SELECT 1 AS ok FROM unnest(%(ids)s::varchar[]) AS g(id)
               WHERE EXISTS (SELECT 1 FROM ref.ref_series s WHERE s.ref_id = %(ref)s AND s.geogra_id = g.id)
                  OR (%(rolls)s AND EXISTS (SELECT 1 FROM ref.ref_series s WHERE s.ref_id = %(ref)s
                                            AND s.geogra_id > g.id AND s.geogra_id < g.id || 'Z'))
               LIMIT 1""", {"ids": places, "ref": r["ref_id"], "rolls": rolls})
        if not hit:
            continue
        span = fetch_one(
            """SELECT min(date_ini) AS d0, max(date_ini) AS d1 FROM ref.ref_series WHERE ref_id = %s""",
            (r["ref_id"],))
        last = fetch_one(
            """SELECT max(date_ini + days - 1) AS d1, array_agg(DISTINCT length(geogra_id) / 5 - 1) AS levels
               FROM ref.ref_series WHERE ref_id = %s AND date_ini = %s
                 AND geogra_id >= %s AND geogra_id < %s || 'Z'""",
            (r["ref_id"], span["d1"], country_geo_id, country_geo_id))
        if not last["levels"]:
            continue
        y0, y1 = span["d0"].year, last["d1"].year
        if (year_from is not None and y1 < year_from) or (year_to is not None and y0 > year_to):
            continue
        out.append({**r, "series": True, "in_period": True, "items": None,
                    "min_year": max(y0, year_from) if year_from is not None else y0,
                    "max_year": min(y1, year_to) if year_to is not None else y1,
                    "date_from": span["d0"], "date_to": last["d1"], "levels": sorted(last["levels"])})
    return out


def get_reference(ref_id: str, reg_id: str | None = None) -> dict | None:
    row = fetch_one(f"SELECT {REF_COLUMNS} FROM ref.reference r WHERE r.ref_id = %s", (ref_id,))
    if not row:
        return None
    sql = f"""SELECT count(*) AS items, min(i.year_ini) AS min_year,
                     max(COALESCE(i.year_end, i.year_ini)) AS max_year,
                     array_agg(DISTINCT length(i.geogra_id) / 5 - 1) AS levels
              {ITEMS_FROM} WHERE i.ref_id = %s"""
    params: list = [ref_id]
    if reg_id:
        sql += " AND l.reg_id = %s"
        params.append(reg_id)
    row["coverage"] = fetch_one(sql, params)
    if (periods := series_coverage(ref_id))["values"]:  # values per period (ref.ref_series)
        row["series_coverage"] = periods
    row["children"] = fetch_all("SELECT ref_id, name FROM ref.reference WHERE parent_id = %s ORDER BY name", (ref_id,))
    return row


def items(
    ref_id: str,
    reg_id: str,
    year: int | None = None,
    geo_id: str | None = None,
    level: int | None = None,
    limit: int = 10000,
) -> list[dict]:
    where = ["i.ref_id = %s", "l.reg_id = %s"]
    params: list = [ref_id, reg_id]
    if year is not None:
        where.append("%s BETWEEN i.year_ini AND COALESCE(i.year_end, i.year_ini)")
        params.append(year)
    if geo_id:
        where.append("i.geogra_id = %s")
        params.append(geo_id)
    if level is not None:
        where.append("length(i.geogra_id) = %s")
        params.append((level + 1) * 5)
    return fetch_all(
        f"""SELECT i.geogra_id AS geo_id, COALESCE(ld.label, ld.fullname, ld.name) AS geo_name,
                   length(i.geogra_id) / 5 - 1 AS level, i.year_ini, i.year_end, i.months, i.value, i.categories
            {ITEMS_FROM} WHERE {' AND '.join(where)}
            ORDER BY i.year_ini, i.geogra_id LIMIT %s""",
        params + [limit],
    )


def value_best_fit(ref_id: str, geo_id: str, year: int) -> dict | None:
    """
    DIX_4's best fit: climb from geo_id to its ancestors until the reference
    has data there, then take the row covering `year`, else the nearest year.
    """
    candidate = geo_id
    while candidate:
        if fetch_one("SELECT 1 FROM ref.ref_items WHERE ref_id = %s AND geogra_id = %s LIMIT 1", (ref_id, candidate)):
            break
        candidate = candidate[:-5] if len(candidate) > 5 else ""
    if not candidate:
        return None
    row = fetch_one(
        """SELECT geogra_id AS geo_id, year_ini, year_end, value, 'exact' AS year_match
           FROM ref.ref_items
           WHERE ref_id = %s AND geogra_id = %s AND %s BETWEEN year_ini AND COALESCE(year_end, year_ini)
           LIMIT 1""",
        (ref_id, candidate, year),
    ) or fetch_one(
        """SELECT geogra_id AS geo_id, year_ini, year_end, value, 'nearest' AS year_match
           FROM ref.ref_items WHERE ref_id = %s AND geogra_id = %s
           ORDER BY abs(year_ini - %s) LIMIT 1""",
        (ref_id, candidate, year),
    )
    if row:
        row["requested_geo_id"] = geo_id
        row["requested_year"] = year
        row["geo_match"] = "exact" if candidate == geo_id else "ancestor"
    return row


def aggregate(ref_id: str, reg_id: str, level: int, year: int) -> dict:
    """
    One value per admin unit at `level` for `year`:
    direct rows at that level win; otherwise deeper rows are combined with the
    reference's aggre_function; otherwise, if disagg_function copies down
    (e.g. 'equal'), the nearest ancestor's value is used.
    """
    ref = fetch_one("SELECT aggre_function, disagg_function FROM ref.reference WHERE ref_id = %s", (ref_id,))
    if not ref:
        return {"ref_id": ref_id, "error": "not found", "units": []}
    agg = AGG_SQL.get((ref["aggre_function"] or "").lower())
    copy_down = (ref["disagg_function"] or "").lower() in COPY_DOWN
    n = (level + 1) * 5
    # Only the shallowest deeper level per unit is combined: a dataset with both
    # level 1 and level 2 values must not count its population twice.
    rolled = (
        f"""SELECT unit, {agg} AS value, count(*) AS n_items
            FROM (SELECT left(geogra_id, %(n)s) AS unit, geogra_id, value,
                         length(geogra_id) = min(length(geogra_id)) OVER (PARTITION BY left(geogra_id, %(n)s)) AS shallowest
                  FROM items WHERE length(geogra_id) > %(n)s) d
            WHERE shallowest GROUP BY unit"""
        if agg else "SELECT NULL::varchar AS unit, NULL::float8 AS value, 0::bigint AS n_items WHERE false"
    )
    parent = (
        """SELECT DISTINCT ON (u.guuid) u.guuid AS unit, it.value
           FROM units u JOIN items it ON length(it.geogra_id) < %(n)s AND u.guuid LIKE it.geogra_id || '%%'
           ORDER BY u.guuid, length(it.geogra_id) DESC"""
        if copy_down else "SELECT NULL::varchar AS unit, NULL::float8 AS value WHERE false"
    )
    rows = fetch_all(
        f"""WITH items AS (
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
            ORDER BY u.geo_name""",
        {"ref": ref_id, "reg": reg_id, "year": year, "level": level, "n": n},
    )
    return {
        "ref_id": ref_id,
        "reg_id": reg_id,
        "level": level,
        "year": year,
        "aggre_function": ref["aggre_function"],
        "disagg_function": ref["disagg_function"],
        "units": rows,
    }


def series(ref_id: str, geo_id: str) -> list[dict]:
    """
    One place's values over the years, with the same rules as aggregate():
    its own rows, else its shallowest deeper level combined with
    aggre_function, else (disagg 'equal') the nearest ancestor's value.
    """
    ref = fetch_one("SELECT aggre_function, disagg_function FROM ref.reference WHERE ref_id = %s", (ref_id,))
    if not ref:
        return []
    agg = AGG_SQL.get((ref["aggre_function"] or "").lower())
    copy_down = (ref["disagg_function"] or "").lower() in COPY_DOWN
    parts = ["SELECT year_ini, year_end, value, 'direct' AS source, NULL::bigint AS n_items FROM it WHERE geogra_id = %(geo)s"]
    if agg:
        parts.append(
            f"""SELECT year_ini, NULL::int, {agg}, 'aggregated', count(*)
                FROM (SELECT year_ini, geogra_id, value,
                             length(geogra_id) = min(length(geogra_id)) OVER (PARTITION BY year_ini) AS shallowest
                      FROM it WHERE length(geogra_id) > length(%(geo)s)) d
                WHERE shallowest AND year_ini NOT IN (SELECT year_ini FROM it WHERE geogra_id = %(geo)s)
                GROUP BY year_ini"""
        )
    if copy_down:
        parts.append(
            """SELECT * FROM (SELECT DISTINCT ON (year_ini) year_ini, year_end, value, 'from_parent', NULL::bigint
                              FROM it WHERE length(geogra_id) < length(%(geo)s)
                              ORDER BY year_ini, length(geogra_id) DESC) p
               WHERE year_ini NOT IN (SELECT year_ini FROM it WHERE length(geogra_id) """
            + (">=" if agg else "=") + " length(%(geo)s))"
        )
    return fetch_all(
        f"""WITH it AS (SELECT geogra_id, year_ini, year_end, value FROM ref.ref_items
                        WHERE ref_id = %(ref)s AND value IS NOT NULL
                          AND (geogra_id LIKE %(geo)s || '%%' OR %(geo)s LIKE geogra_id || '%%'))
            {' UNION ALL '.join(parts)} ORDER BY 1""",
        {"ref": ref_id, "geo": geo_id},
    )


# -------------------------------------------------------------- writes

def upsert_reference(ref_id: str, body: dict) -> dict:
    cols = ["name", "description", "reftype", "citation", "status", "metric", "aggre_function",
            "disagg_function", "update_frequency", "parent_id"]
    values = [None if c.endswith("_function") and body.get(c) == "none" else body.get(c) for c in cols]
    with transaction() as cur:
        cur.execute(
            f"""INSERT INTO ref.reference (ref_id, {', '.join(cols)}) VALUES (%s, {', '.join(['%s'] * len(cols))})
                ON CONFLICT (ref_id) DO UPDATE SET {', '.join(f'{c} = EXCLUDED.{c}' for c in cols)}""",
            [ref_id] + values,
        )
        if "regions" in body:
            cur.execute("DELETE FROM ref.ref_regions WHERE ref_id = %s", (ref_id,))
            for region in body.get("regions") or []:
                cur.execute("INSERT INTO ref.ref_regions (ref_id, region_id) VALUES (%s, %s)", (ref_id, region))
    return get_reference(ref_id)


def unknown_geo_ids(geo_ids: list[str]) -> list[str]:
    found = {r["guuid"] for r in fetch_all("SELECT guuid FROM geo.layer_data WHERE guuid = ANY(%s)", (geo_ids,))}
    return sorted(set(geo_ids) - found)


def replace_items(ref_id: str, rows: list[dict], years: list[int] | None = None) -> int:
    """Replace a reference's values (all, or only the given years) with `rows` (optional `categories` dict)."""
    with transaction() as cur:
        if years:
            cur.execute("DELETE FROM ref.ref_items WHERE ref_id = %s AND year_ini = ANY(%s)", (ref_id, years))
        else:
            cur.execute("DELETE FROM ref.ref_items WHERE ref_id = %s", (ref_id,))
        cur.executemany(
            """INSERT INTO ref.ref_items (refit_id, ref_id, geogra_id, year_ini, year_end, months, value, categories)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s)""",
            [
                (str(uuid.uuid4()), ref_id, r["geo_id"], r["year_ini"], r.get("year_end"), r.get("months"), r["value"],
                 Json(r["categories"]) if r.get("categories") is not None else None)
                for r in rows
            ],
        )
    return len(rows)


def set_reference_source(ref_id: str, ext_reference: dict | None, options: dict | None) -> None:
    """Where an imported reference comes from (ext_reference) and its import options."""
    with transaction() as cur:
        cur.execute(
            "UPDATE ref.reference SET ext_reference = %s, options = %s WHERE ref_id = %s",
            (Json(ext_reference) if ext_reference is not None else None,
             Json(options) if options is not None else None, ref_id),
        )


def country_units() -> dict[str, str]:
    """region_id -> geo_id of the region's country unit (<REG>_country layer)."""
    return {
        r["region_id"]: r["guuid"]
        for r in fetch_all(
            """SELECT r.region_id, min(ld.guuid) AS guuid
               FROM geo.region r JOIN geo.layer_data ld ON ld.lay_id = r.region_id || '_country'
               GROUP BY r.region_id"""
        )
    }


def new_ref_id(name: str) -> str:
    """A readable id from the name ('Population 2024' -> 'population_2024'), made unique."""
    base = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode().lower()
    base = re.sub(r"[^a-z0-9]+", "_", base).strip("_")[:40] or "ref"
    taken = {r["ref_id"] for r in fetch_all("SELECT ref_id FROM ref.reference WHERE ref_id LIKE %s", (base + "%",))}
    ref_id, n = base, 2
    while ref_id in taken:
        ref_id, n = f"{base}_{n}", n + 1
    return ref_id


def delete_reference(ref_id: str) -> int:
    """
    Deletes a reference and its values (ref_regions cascade); returns the
    number of values deleted. Raises psycopg.errors.ForeignKeyViolation when
    a child reference or a Reports scenario/function input still uses it.
    """
    with transaction() as cur:
        cur.execute("DELETE FROM ref.ref_items WHERE ref_id = %s", (ref_id,))
        n = cur.rowcount
        cur.execute("DELETE FROM ref.reference WHERE ref_id = %s", (ref_id,))
    return n


def region_units(reg_id: str) -> list[dict]:
    """Every admin unit of a region, for matching CSV place values."""
    return fetch_all(
        f"""SELECT ld.guuid AS geo_id, {LEVEL_EXPR} AS level, ld.code, ld.iso_code, ld.name, ld.label,
                   ld.fullname, ld.lay_id
            FROM geo.layer_data ld JOIN geo.layers l ON l.lay_id = ld.lay_id
            WHERE l.reg_id = %s AND l.laytype_id = 'admin'""",
        (reg_id,),
    )


def region_unit_shapes(reg_id: str, levels: list[int]) -> list[dict]:
    """Admin units of a region with a boundary, for summing gridded values (WGS84 GeoJSON,
    area in square degrees, and a point inside the unit for units smaller than a grid cell)."""
    return fetch_all(
        f"""SELECT * FROM (
              SELECT ld.guuid AS geo_id, {LEVEL_EXPR} AS level, ST_AsGeoJSON(ld.geom) AS geojson,
                     ST_Area(ld.geom) AS area, ST_X(ST_PointOnSurface(ld.geom)) AS x,
                     ST_Y(ST_PointOnSurface(ld.geom)) AS y
              FROM geo.layer_data ld JOIN geo.layers l ON l.lay_id = ld.lay_id
              WHERE l.reg_id = %s AND l.laytype_id = 'admin' AND ld.geom IS NOT NULL
                AND NOT ST_IsEmpty(ld.geom)) u
            WHERE u.level = ANY(%s) ORDER BY u.level, u.geo_id""",
        (reg_id, levels),
    )


def regions_with_boundaries() -> list[str]:
    """Region ids having at least one admin unit with a boundary."""
    return [r["reg_id"] for r in fetch_all(
        """SELECT DISTINCT l.reg_id FROM geo.layers l
           WHERE l.laytype_id = 'admin' AND EXISTS (
             SELECT 1 FROM geo.layer_data ld WHERE ld.lay_id = l.lay_id AND ld.geom IS NOT NULL)
           ORDER BY l.reg_id""")]


def regions() -> list[dict]:
    """Regions with admin layers and their levels (for region and level pickers)."""
    return fetch_all(
        f"""SELECT r.region_id, r.name,
                   array_agg(DISTINCT {LEVEL_EXPR} ORDER BY {LEVEL_EXPR}) FILTER (WHERE {LEVEL_EXPR} IS NOT NULL) AS levels
            FROM geo.region r JOIN geo.layers l ON l.reg_id = r.region_id AND l.laytype_id = 'admin'
            GROUP BY r.region_id, r.name ORDER BY r.name"""
    )


def top_values(ref_id: str, reg_id: str, limit: int = 20, ascending: bool = False) -> list[dict]:
    """Extreme values across every year (DIX_4's 'Top 20 values (all years)')."""
    return fetch_all(
        f"""SELECT i.geogra_id AS geo_id, COALESCE(ld.label, ld.fullname, ld.name) AS geo_name,
                   length(i.geogra_id) / 5 - 1 AS level, i.year_ini, i.year_end, i.value
            {ITEMS_FROM}
            WHERE i.ref_id = %s AND l.reg_id = %s AND i.value IS NOT NULL
            ORDER BY i.value {'ASC' if ascending else 'DESC'}, i.year_ini DESC LIMIT %s""",
        (ref_id, reg_id, limit),
    )


def merge_items(ref_id: str, rows: list[dict], mode: str = "merge", dry_run: bool = False) -> dict:
    """
    Writes imported values. mode 'merge' replaces only the existing values
    with the same place and years as an imported row; 'replace_all' first
    deletes every value of the reference. With dry_run nothing is written
    and the counts say what would happen.
    """
    with transaction() as cur:
        if mode == "replace_all":
            cur.execute("SELECT count(*) AS n FROM ref.ref_items WHERE ref_id = %s", (ref_id,))
        else:
            cur.execute(
                """SELECT count(*) AS n FROM ref.ref_items i
                   JOIN unnest(%s::varchar[], %s::int[], %s::int[]) AS t(geo_id, year_ini, year_end)
                     ON i.geogra_id = t.geo_id AND i.year_ini = t.year_ini
                    AND COALESCE(NULLIF(i.year_end, i.year_ini), -1) = COALESCE(t.year_end, -1)
                   WHERE i.ref_id = %s""",
                ([r["geo_id"] for r in rows], [r["year_ini"] for r in rows], [r["year_end"] for r in rows], ref_id),
            )
        replaced = cur.fetchone()["n"]
        if not dry_run:
            if mode == "replace_all":
                cur.execute("DELETE FROM ref.ref_items WHERE ref_id = %s", (ref_id,))
            else:
                cur.execute(
                    """DELETE FROM ref.ref_items i
                       USING unnest(%s::varchar[], %s::int[], %s::int[]) AS t(geo_id, year_ini, year_end)
                       WHERE i.ref_id = %s AND i.geogra_id = t.geo_id AND i.year_ini = t.year_ini
                         AND COALESCE(NULLIF(i.year_end, i.year_ini), -1) = COALESCE(t.year_end, -1)""",
                    ([r["geo_id"] for r in rows], [r["year_ini"] for r in rows], [r["year_end"] for r in rows],
                     ref_id),
                )
            cur.executemany(
                """INSERT INTO ref.ref_items (refit_id, ref_id, geogra_id, year_ini, year_end, months, value, categories)
                   VALUES (%s, %s, %s, %s, %s, %s, %s, %s)""",
                [(str(uuid.uuid4()), ref_id, r["geo_id"], r["year_ini"], r["year_end"], r["months"], r["value"],
                  Json(r["categories"]) if r.get("categories") is not None else None)
                 for r in rows],
            )
    return {"imported": len(rows), "replaced": replaced, "dry_run": dry_run}


# ---------------------------------------------- sub-yearly series (ref_series)

def replace_series(ref_id: str, rows: list[dict], geo_ids: list[str], date_from, date_to) -> int:
    """Replace a reference's period values of these places between two dates (inclusive) with `rows`
    ({geo_id, date_ini, days, value})."""
    with transaction() as cur:
        cur.execute(
            """DELETE FROM ref.ref_series WHERE ref_id = %s AND geogra_id = ANY(%s)
                 AND date_ini BETWEEN %s AND %s""", (ref_id, geo_ids, date_from, date_to))
        with cur.copy("COPY ref.ref_series (ref_id, geogra_id, date_ini, days, value) FROM STDIN") as cp:
            for r in rows:
                cp.write_row((ref_id, r["geo_id"], r["date_ini"], r["days"], r["value"]))
    return len(rows)


def series_coverage(ref_id: str, geo_ids: list[str] | None = None) -> dict:
    """Periods, places and dates of a reference's series (optionally for some places)."""
    return fetch_one(
        """SELECT count(*) AS values, count(DISTINCT geogra_id) AS units, count(DISTINCT date_ini) AS periods,
                  min(date_ini) AS date_from, max(date_ini + days - 1) AS date_to
           FROM ref.ref_series WHERE ref_id = %(ref)s AND (%(geo)s::varchar[] IS NULL OR geogra_id = ANY(%(geo)s))""",
        {"ref": ref_id, "geo": geo_ids})


def series_complete_years(ref_id: str, geo_ids: list[str], periods_per_year: int) -> list[int]:
    """Years in which every one of these places has all its periods."""
    return [r["year"] for r in fetch_all(
        """SELECT year FROM (SELECT geogra_id, extract(year FROM date_ini)::int AS year, count(*) AS n
                             FROM ref.ref_series WHERE ref_id = %s AND geogra_id = ANY(%s) GROUP BY 1, 2) c
           GROUP BY year HAVING count(*) FILTER (WHERE n >= %s) = %s ORDER BY year""",
        (ref_id, geo_ids, periods_per_year, len(geo_ids)))]


def series_year_stats(ref_id: str, geo_ids: list[str], year: int, base_from: int, base_to: int,
                      lo: float, hi: float) -> list[dict]:
    """
    Per place, one year of a period series: periods, total, highest period and, against the base years
    (complete only), the mean yearly total and how many periods fell below the `lo` / above the `hi`
    percentile of the same calendar period (e.g. the 3rd pentad of March) in the base years.
    """
    return fetch_all(
        """WITH y AS (SELECT geogra_id, date_ini, value FROM ref.ref_series
                      WHERE ref_id = %(ref)s AND geogra_id = ANY(%(geo)s) AND value IS NOT NULL
                        AND date_ini >= make_date(%(year)s, 1, 1) AND date_ini < make_date(%(year)s + 1, 1, 1)),
                b AS (SELECT geogra_id, extract(month FROM date_ini)::int AS m, extract(day FROM date_ini)::int AS d,
                             extract(year FROM date_ini)::int AS yr, value FROM ref.ref_series
                      WHERE ref_id = %(ref)s AND geogra_id = ANY(%(geo)s) AND value IS NOT NULL
                        AND date_ini >= make_date(%(b0)s, 1, 1) AND date_ini < make_date(%(b1)s + 1, 1, 1)),
                bq AS (SELECT geogra_id, m, d, count(*) AS n,
                              percentile_cont(%(lo)s) WITHIN GROUP (ORDER BY value) AS p_lo,
                              percentile_cont(%(hi)s) WITHIN GROUP (ORDER BY value) AS p_hi
                       FROM b GROUP BY 1, 2, 3),
                ba AS (SELECT geogra_id, count(*) AS n, count(DISTINCT yr) AS years, sum(value) AS total FROM b GROUP BY 1)
           SELECT y.geogra_id AS geo_id, count(*) AS periods, sum(y.value) AS total, max(y.value) AS highest,
                  ba.total / NULLIF(ba.years, 0) AS base_mean, COALESCE(ba.years, 0) AS base_years,
                  bool_and(COALESCE(bq.n, 0) >= %(nb)s) AS base_complete,
                  count(*) FILTER (WHERE y.value > bq.p_hi) AS above,
                  count(*) FILTER (WHERE y.value < bq.p_lo) AS below
           FROM y LEFT JOIN bq ON bq.geogra_id = y.geogra_id AND bq.m = extract(month FROM y.date_ini)
                              AND bq.d = extract(day FROM y.date_ini)
                  LEFT JOIN ba ON ba.geogra_id = y.geogra_id
           GROUP BY y.geogra_id, ba.total, ba.years ORDER BY 1""",
        {"ref": ref_id, "geo": geo_ids, "year": year, "b0": base_from, "b1": base_to, "lo": lo, "hi": hi,
         "nb": base_to - base_from + 1})


def periods(ref_id: str, geo_id: str, date_from=None, date_to=None) -> dict:
    """
    One place's period values (ref_series): its own, else its stored descendants combined with the
    reference's aggre_function ('average' weighted by area, or 'sum'), period by period.
    """
    ref = fetch_one("SELECT aggre_function FROM ref.reference WHERE ref_id = %s", (ref_id,))
    if not ref:
        return {"ref_id": ref_id, "geo_id": geo_id, "source": None, "periods": []}
    params = {"ref": ref_id, "geo": geo_id, "d0": date_from, "d1": date_to, "span": MAX_PERIOD_DAYS}
    # The second line is the index bound of the first: a period lasts well under MAX_PERIOD_DAYS, so
    # one that reaches d0 cannot start earlier than that (without it every unit's whole past was read).
    dates = """AND (%(d0)s::date IS NULL OR date_ini + days - 1 >= %(d0)s::date)
               AND (%(d0)s::date IS NULL OR date_ini > %(d0)s::date - %(span)s)
               AND (%(d1)s::date IS NULL OR date_ini <= %(d1)s::date)"""
    rows = fetch_all(
        f"""SELECT date_ini, days, value FROM ref.ref_series
            WHERE ref_id = %(ref)s AND geogra_id = %(geo)s {dates} ORDER BY date_ini""", params)
    if rows:
        return {"ref_id": ref_id, "geo_id": geo_id, "source": "direct", "periods": rows}
    agg = (ref["aggre_function"] or "").lower()
    if agg not in ("average", "avg", "sum"):
        return {"ref_id": ref_id, "geo_id": geo_id, "source": None, "periods": []}
    combine = "sum(s.value)" if agg == "sum" else "sum(s.value * w.area) / NULLIF(sum(w.area), 0)"
    combine = f"round(({combine})::numeric, 2)::float8"
    rows = fetch_all(
        # u: the place's units that have values - a primary-key probe per unit below the place
        # (the prefix range, as in region_series_references), not a DISTINCT over the whole series
        f"""WITH u AS (SELECT d.guuid AS geogra_id FROM geo.layer_data d
                       WHERE d.guuid > %(geo)s AND d.guuid < %(geo)s || 'Z'
                         AND EXISTS (SELECT 1 FROM ref.ref_series x
                                     WHERE x.ref_id = %(ref)s AND x.geogra_id = d.guuid)),
                w AS MATERIALIZED (SELECT ld.guuid, ST_Area(ld.geom::geography) AS area  -- once per unit
                      FROM geo.layer_data ld JOIN u ON u.geogra_id = ld.guuid)
            SELECT s.date_ini, max(s.days) AS days, {combine} AS value, count(*) AS n_units
            FROM ref.ref_series s JOIN w ON w.guuid = s.geogra_id
            WHERE s.ref_id = %(ref)s AND s.value IS NOT NULL {dates.replace('date_ini', 's.date_ini').replace('days', 's.days')}
            GROUP BY s.date_ini ORDER BY s.date_ini""", params)
    return {"ref_id": ref_id, "geo_id": geo_id, "source": "aggregated" if rows else None, "periods": rows}


# ---------------------------------------------------------------- dasymetric (dasymetric.py)

def reference_head(ref_id: str) -> dict | None:
    """Name and functions of a reference, without its coverage (cheap)."""
    return fetch_one("SELECT ref_id, name, metric, aggre_function, disagg_function FROM ref.reference WHERE ref_id = %s",
                     (ref_id,))


def layer_footprints(lay_id: str, geo_ids: list[str] | None = None) -> list[dict]:
    """Features of a geo layer with a geometry (basins, hazard event footprints, admin units...) as
    footprints {id, name, geojson} for the dasymetric estimate."""
    sql = """SELECT ld.guuid AS id, COALESCE(ld.label, ld.fullname, ld.name) AS name, ST_AsGeoJSON(ld.geom) AS geojson
             FROM geo.layer_data ld
             WHERE ld.lay_id = %s AND ld.geom IS NOT NULL AND NOT ST_IsEmpty(ld.geom)
               AND ST_Dimension(ld.geom) = 2"""
    params: list = [lay_id]
    if geo_ids:
        sql += " AND ld.guuid = ANY(%s)"
        params.append(geo_ids)
    return fetch_all(sql + " ORDER BY ld.guuid", params)


def deepest_level(ref_id: str, reg_id: str, year: int) -> int | None:
    """Deepest admin level at which a reference has values in a region for a year (smaller units,
    better dasymetric estimates)."""
    row = fetch_one(
        f"""SELECT max(length(i.geogra_id) / 5 - 1) AS level {ITEMS_FROM}
            WHERE i.ref_id = %s AND l.reg_id = %s AND l.laytype_id = 'admin'
              AND %s BETWEEN i.year_ini AND COALESCE(i.year_end, i.year_ini)""",
        (ref_id, reg_id, year),
    )
    return row["level"] if row else None


def units_intersecting(reg_id: str, level: int, geojsons: list[str]) -> list[dict]:
    """Admin units of a region at one level whose boundary touches any of the footprints (WGS84 GeoJSON)."""
    return fetch_all(
        f"""WITH f AS (SELECT ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON(g), 4326)) AS geom
                       FROM unnest(%s::text[]) AS g)
            SELECT ld.guuid AS geo_id, COALESCE(ld.label, ld.fullname, ld.name) AS geo_name,
                   ST_AsGeoJSON(ld.geom) AS geojson
            FROM geo.layer_data ld JOIN geo.layers l ON l.lay_id = ld.lay_id
            WHERE l.reg_id = %s AND l.laytype_id = 'admin' AND ld.geom IS NOT NULL
              AND {LEVEL_EXPR} = %s
              AND EXISTS (SELECT 1 FROM f WHERE f.geom && ld.geom AND ST_Intersects(f.geom, ld.geom))
            ORDER BY ld.guuid""",
        (geojsons, reg_id, level),
    )
