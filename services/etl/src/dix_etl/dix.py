# Copyright UNDRR 2026. Delta importation middleware. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: DIX_ETL's own access to the DIX database (schemas geo and
# dmg), so it runs with no other DIX service started: regions, admin units
# by level and their geometries (guuid = parent guuid + 5 digits, generated
# here under the same advisory lock Geography takes), effect dimensions and
# region links, HIPs rules, records with their children, hazard links and
# the refresh of dmg.record_impacts. Every write keeps the checks and the
# SQL of the Geography and Damages write endpoints it replaces; a refused
# write raises DixError.

import json

import psycopg
from dix_common.db import execute, fetch_all, fetch_one, transaction
from dix_common.sql import EVENT_DATE_EXPR

from dix_etl.config import settings


class DixError(Exception):
    """A write DIX refuses (unknown region, id or parent, invalid geometry); `detail` is kept for reports."""

    def __init__(self, detail):
        self.detail = detail
        super().__init__(str(detail))


# ============================================================== geography

# Level of an admin layer from DIX's lay_id convention: <REG>_country = 0, <REG>_levN = N.
LEVEL_EXPR = """CASE
    WHEN l.lay_id = l.reg_id || '_country' THEN 0
    WHEN l.lay_id ~ ('^' || l.reg_id || '_lev[0-9]+$') THEN substring(l.lay_id FROM '_lev([0-9]+)$')::int
    ELSE NULL END"""

GEO_COLUMNS = f"""ld.guuid AS geo_id, ld.guuid_parent AS parent_id, ld.lay_id, l.reg_id,
    {LEVEL_EXPR} AS level, ld.code, ld.iso_code, ld.name, ld.label, ld.fullname,
    (ld.geom IS NOT NULL) AS has_geometry"""

GEO_FROM = "FROM geo.layer_data ld JOIN geo.layers l ON l.lay_id = ld.lay_id"

LEVEL_NAMES = {0: ("Country", "National Layer"), 1: ("Level 1", "First Subnational Layer"),
               2: ("Level 2", "Second Subnational Layer"), 3: ("Level 3", "Third Subnational Layer")}


def level_lay_id(reg_id: str, level: int) -> str:
    return f"{reg_id}_country" if level == 0 else f"{reg_id}_lev{level}"


def region_exists(reg_id: str) -> bool:
    return fetch_one("SELECT 1 FROM geo.region WHERE region_id = %s", (reg_id,)) is not None


def put_region(reg_id: str, name: str | None = None, sources: str | None = None, lang: str | None = None) -> None:
    """Creates the region when missing (named after its id) and sets the fields given."""
    fields = {k: v for k, v in (("name", name), ("sources", sources), ("lang", lang)) if v is not None}
    with transaction() as cur:
        cur.execute("""INSERT INTO geo.region (region_id, name, created, updated) VALUES (%s, %s, now(), now())
                       ON CONFLICT (region_id) DO NOTHING""", (reg_id, name or reg_id))
        if fields:
            cur.execute(f"UPDATE geo.region SET {', '.join(f'{c} = %s' for c in fields)}, updated = now() "
                        "WHERE region_id = %s", [*fields.values(), reg_id])


def unit_by_code(reg_id: str, code: str) -> dict | None:
    """The region's admin unit with this code, at any level (an extra source's --map target)."""
    return fetch_one("""SELECT ld.guuid AS geo_id, ld.lay_id, ld.name FROM geo.layer_data ld
                        JOIN geo.layers l ON l.lay_id = ld.lay_id
                        WHERE l.reg_id = %s AND l.laytype_id = 'admin' AND ld.code = %s
                        ORDER BY ld.lay_id LIMIT 1""", (reg_id, str(code)))


def level_units(reg_id: str, level: int) -> list[dict]:
    """The region's admin units at one level (0 = country); none when the level does not exist."""
    return fetch_all(f"SELECT {GEO_COLUMNS} {GEO_FROM} WHERE ld.lay_id = %s ORDER BY ld.guuid",
                     (level_lay_id(reg_id, level),))


def get_unit(geo_id: str) -> dict | None:
    return fetch_one(f"SELECT {GEO_COLUMNS} {GEO_FROM} WHERE ld.guuid = %s", (geo_id,))


def unit_geometries(geo_ids: list[str]) -> dict[str, dict]:
    """geo_id -> GeoJSON geometry (6 decimals) of the units that have one."""
    out = {}
    for i in range(0, len(geo_ids), 250):  # batches keep each result reasonable
        rows = fetch_all("""SELECT guuid, ST_AsGeoJSON(geom, 6) AS geometry FROM geo.layer_data
                            WHERE guuid = ANY(%s) AND geom IS NOT NULL""", (geo_ids[i:i + 250],))
        out.update({r["guuid"]: json.loads(r["geometry"]) for r in rows})
    return out


def _next_guuid(cur, parent: str | None) -> str:
    """Next child id under parent (parent + 5 digits), or the next root id: max sibling + 1."""
    if parent:
        cur.execute("SELECT max(right(guuid, 5)::int) AS n FROM geo.layer_data WHERE guuid_parent = %s AND guuid ~ '^[0-9]+$'",
                    (parent,))
    else:
        cur.execute("SELECT max(guuid::int) AS n FROM geo.layer_data WHERE length(guuid) = 5 AND guuid ~ '^[0-9]{5}$'")
    n = (cur.fetchone()["n"] or 0) + 1
    if n > 99999:
        raise DixError(f"no free guuid under {parent or 'the root'}")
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
    if not 0 <= level <= 6:
        raise DixError("level must be 0..6")
    if not region_exists(reg_id):
        raise DixError(f"Region '{reg_id}' not found")
    if level == 0 and len(units) != 1:
        raise DixError("level 0 takes exactly one unit (the country)")
    bad = [u for u in units if not str(u.get("code") or "") or not u.get("name")]
    if bad:
        raise DixError(f"{len(bad)} unit(s) of level {level} without a code or a name (e.g. {bad[0]})")
    lay_id = level_lay_id(reg_id, level)
    created, updated, missing_parent = [], [], []
    with transaction() as cur:
        cur.execute("SELECT pg_advisory_xact_lock(hashtext('geo.layer_data guuid'))")  # Geography's own lock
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
    """Sets the geometry (GeoJSON in EPSG:4326, stored as a 2D multi-geometry) of units by code."""
    lay_id = level_lay_id(reg_id, level)
    done, unknown = 0, []
    try:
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
    except psycopg.Error as e:  # invalid GeoJSON: nothing of the batch is stored
        raise DixError(f"invalid geometry: {str(e).splitlines()[0]}") from None
    return {"lay_id": lay_id, "updated": done, "unknown_codes": unknown}


# ================================================================ effects

ASSET_COLS = ["name", "description", "sector_id", "parent_id", "codeqt_tot", "codeqt_dst", "codeqt_dmg",
              "codeqt_eco", "measure", "extid", "code", "kind"]
ASSET_KINDS = ("asset", "metadata", "money", "indicator", "people", "relief", "response")
HUMANEFF_COLS = ["name", "description", "type", "codeqt", "codeql"]
HUMAN_TYPES = ("deaths", "missing", "injured", "directaffected", "indirectaffected",
               "evacuated", "relocated", "otherhuman", "displaced")


def effects_catalog(reg_id: str | None = None) -> dict:
    """Every effect dimension with its source codes (=var or =a||=b), and the region's links."""
    out = {
        "human_effects": fetch_all("SELECT id, name, description, type::text AS type, codeqt, codeql FROM dmg.humaneff ORDER BY id"),
        "assets": fetch_all(f"SELECT id, {', '.join(ASSET_COLS)} FROM dmg.assets ORDER BY id"),
        "sectors": fetch_all("SELECT id, name, description, parent_id, codeql, extid FROM dmg.sectors ORDER BY id"),
    }
    if reg_id:
        out["links"] = fetch_all(
            "SELECT humaneff_id, sector_id, asset_id, extid FROM dmg.regeffects WHERE reg_id = %s", (reg_id,))
    return out


def put_asset(asset_id: str, body: dict) -> None:
    if not body.get("name"):
        raise DixError(f"asset '{asset_id}' has no name")
    body = {"kind": "asset", **body}
    if body["kind"] not in ASSET_KINDS:
        raise DixError(f"asset '{asset_id}': unknown kind '{body['kind']}'")
    for key, table in (("sector_id", "sectors"), ("parent_id", "assets")):
        value = body.get(key)
        if value and not fetch_one(f"SELECT 1 FROM dmg.{table} WHERE id = %s", (value,)):
            raise DixError(f"asset '{asset_id}': unknown {key} '{value}'")
    execute(
        f"""INSERT INTO dmg.assets (id, {', '.join(ASSET_COLS)}) VALUES (%s, {', '.join(['%s'] * len(ASSET_COLS))})
            ON CONFLICT (id) DO UPDATE SET {', '.join(f'{c} = EXCLUDED.{c}' for c in ASSET_COLS)}""",
        [asset_id] + [body.get(c) for c in ASSET_COLS],
    )


def put_human_effect(humaneff_id: str, body: dict) -> None:
    if body.get("type") not in HUMAN_TYPES:
        raise DixError(f"human effect '{humaneff_id}': unknown type '{body.get('type')}'")
    execute(
        f"""INSERT INTO dmg.humaneff (id, {', '.join(HUMANEFF_COLS)}) VALUES (%s, {', '.join(['%s'] * len(HUMANEFF_COLS))})
            ON CONFLICT (id) DO UPDATE SET {', '.join(f'{c} = EXCLUDED.{c}' for c in HUMANEFF_COLS)}""",
        [humaneff_id] + [body.get(c) for c in HUMANEFF_COLS],
    )


def delete_effect(kind: str, effect_id: str) -> bool:
    """Deletes an asset or human effect that no record and no region uses; False when in use or missing."""
    table, data, col = {"asset": ("assets", "damages", "asset_id"), "human": ("humaneff", "human", "humaneff_id")}[kind]
    return execute(
        f"""DELETE FROM dmg.{table} t WHERE t.id = %s
            AND NOT EXISTS (SELECT 1 FROM dmg.{data} x WHERE x.{col} = t.id)
            AND NOT EXISTS (SELECT 1 FROM dmg.regeffects e WHERE e.{col} = t.id)""",
        (effect_id,),
    ) > 0


def set_region_links(reg_id: str, links: list[dict]) -> dict:
    """
    Replaces the region's effect links with `links` (each names exactly one
    known human effect, sector or asset); a link left out whose effect still
    has data in the region is kept (and reported).
    """
    if not region_exists(reg_id):
        raise DixError(f"Region '{reg_id}' not found")
    keys = ("humaneff_id", "sector_id", "asset_id")
    if any(sum(1 for k in keys if l.get(k)) != 1 for l in links):
        raise DixError("each link names exactly one of humaneff_id, sector_id, asset_id")
    known = {"humaneff_id": "humaneff", "sector_id": "sectors", "asset_id": "assets"}
    known = {k: {r["id"] for r in fetch_all(f"SELECT id FROM dmg.{t}")} for k, t in known.items()}
    unknown = [f"{k} '{l[k]}'" for l in links for k in keys if l.get(k) and l[k] not in known[k]]
    if unknown:
        raise DixError({"error": "unknown effects", "effects": unknown[:50]})
    wanted = {tuple(l.get(k) for k in keys): l for l in links}
    kept, removed = [], 0
    with transaction() as cur:
        cur.execute("SELECT humaneff_id, sector_id, asset_id FROM dmg.regeffects WHERE reg_id = %s", (reg_id,))
        for r in cur.fetchall():
            key = (r["humaneff_id"], r["sector_id"], r["asset_id"])
            if key in wanted:
                continue
            cur.execute(
                """SELECT 1 FROM dmg.records rr WHERE rr.reg_id = %(reg)s AND (
                       EXISTS (SELECT 1 FROM dmg.damages d WHERE d.record_id = rr.rec_uuid AND d.asset_id = %(a)s)
                    OR EXISTS (SELECT 1 FROM dmg.human h WHERE h.record_id = rr.rec_uuid AND h.humaneff_id = %(h)s)
                    OR EXISTS (SELECT 1 FROM dmg.disruptions x WHERE x.record_id = rr.rec_uuid AND x.sector_id = %(s)s))
                   LIMIT 1""",
                {"reg": reg_id, "a": r["asset_id"], "h": r["humaneff_id"], "s": r["sector_id"]},
            )
            if cur.fetchone():
                kept.append({k: v for k, v in r.items() if v})
                continue
            cur.execute(
                """DELETE FROM dmg.regeffects WHERE reg_id = %s AND humaneff_id IS NOT DISTINCT FROM %s
                   AND sector_id IS NOT DISTINCT FROM %s AND asset_id IS NOT DISTINCT FROM %s""",
                (reg_id, *key),
            )
            removed += cur.rowcount
        cur.execute("SELECT humaneff_id, sector_id, asset_id FROM dmg.regeffects WHERE reg_id = %s", (reg_id,))
        have = {(r["humaneff_id"], r["sector_id"], r["asset_id"]) for r in cur.fetchall()}
        added = [l for key, l in wanted.items() if key not in have]
        if added:
            cur.executemany(
                "INSERT INTO dmg.regeffects (reg_id, humaneff_id, sector_id, asset_id, extid) VALUES (%s, %s, %s, %s, %s)",
                [(reg_id, l.get("humaneff_id"), l.get("sector_id"), l.get("asset_id"), l.get("extid")) for l in added],
            )
    return {"reg_id": reg_id, "links": len(wanted) + len(kept), "added": len(added), "removed": removed,
            "kept_with_data": kept}


# =================================================================== HIPs

def hips_rules() -> list[dict]:
    """The current catalogue with the fields source hazards are matched on, and DELTA ids (extid)."""
    return fetch_all(
        """SELECT id, code, name, fullname, description, parent_id, level, join_rules, keywords, extid
           FROM dmg.groups WHERE cat_id = %s ORDER BY level, code""",
        (settings.hips_catalogue,),
    )


def add_join_rule(hip_id: str, rule: str) -> bool:
    """Appends a rule ("REG=label") to a hazard's join_rules; False when it was already there."""
    rule = rule.strip()
    if not fetch_one("SELECT 1 FROM dmg.groups WHERE cat_id = %s AND id = %s", (settings.hips_catalogue, hip_id)):
        raise DixError(f"HIP '{hip_id}' not found in {settings.hips_catalogue}")
    return execute(
        """UPDATE dmg.groups SET join_rules = concat_ws('|', NULLIF(join_rules, ''), %s::text)
           WHERE cat_id = %s AND id = %s
             AND NOT (%s::text = ANY(string_to_array(COALESCE(join_rules, ''), '|')))""",
        (rule, settings.hips_catalogue, hip_id, rule),
    ) > 0


def hazard_links(reg_id: str) -> list[dict]:
    """Every record's HIPs link in a region, with the source event and cause it was matched on (grp_info)."""
    return fetch_all(
        """SELECT gr.record_id, gr.grp_id, gr.grp_info
           FROM dmg.groupsrecord gr
           JOIN dmg.records r ON r.rec_uuid = gr.record_id
           JOIN dmg.groups g ON g.id = gr.grp_id AND g.cat_id = %s
           WHERE r.reg_id = %s""",
        (settings.hips_catalogue, reg_id),
    )


def set_hazard_links(reg_id: str, links: list[dict]) -> dict:
    """
    Moves records of a region from one HIP to another (a reclassification):
    each link names the record, the HIP it has now and the new one, and may
    replace grp_info. Links whose record or current HIP do not match are skipped.
    """
    catalogue = {r["id"] for r in fetch_all("SELECT id FROM dmg.groups WHERE cat_id = %s", (settings.hips_catalogue,))}
    bad = sorted({l["grp_id"] for l in links if l["grp_id"] not in catalogue})
    if bad:
        raise DixError(f"not in {settings.hips_catalogue}: {', '.join(bad[:20])}")
    with transaction() as cur:
        cur.execute(
            """UPDATE dmg.groupsrecord gr
               SET grp_id = t.grp_id, grp_info = COALESCE(t.grp_info, gr.grp_info)
               FROM unnest(%s::varchar[], %s::varchar[], %s::varchar[], %s::text[]) AS t(record_id, old_grp_id, grp_id, grp_info),
                    dmg.records r
               WHERE gr.record_id = t.record_id AND gr.grp_id = t.old_grp_id
                 AND r.rec_uuid = gr.record_id AND r.reg_id = %s
               RETURNING gr.record_id, t.old_grp_id <> t.grp_id AS moved""",
            ([l["record_id"] for l in links], [l["old_grp_id"] for l in links], [l["grp_id"] for l in links],
             [l.get("grp_info") for l in links], reg_id),
        )
        rows = cur.fetchall()
        moved = [r["record_id"] for r in rows if r["moved"]]
        if moved:  # only a new hazard is a change of the record (grp_info alone is bookkeeping)
            cur.execute("UPDATE dmg.records SET updated = now() WHERE rec_uuid = ANY(%s)", (moved,))
    return {"reg_id": reg_id, "requested": len(links), "updated": len(rows), "moved": len(moved)}


# ================================================================ records

REC_STATUS = ("published", "draft", "revision")
RECORD_COLS = ["reg_id", "serial", "year", "month", "day", "sources", "card_usereff", "status", "eff_econusd",
               "eff_econlcu", "eff_other", "eff_withother", "card_version", "duration", "extid", "card_userdate",
               "comments"]
RECORD_CHILDREN = {
    "damages": ("asset_id", "total", "destroyed", "damaged", "economic", "extid"),
    "disruptions": ("sector_id", "disruptnum", "extid"),
    "human": ("humaneff_id", "value", "withaffect"),
    "georecord": ("geogra_id", "location"),
    "groupsrecord": ("grp_id", "grp_info"),
}


def record_ids(reg_id: str) -> set[str]:
    """The ids of every record of the region, whatever its status."""
    return {r["rec_uuid"] for r in fetch_all("SELECT rec_uuid FROM dmg.records WHERE reg_id = %s", (reg_id,))}


def published_records(reg_id: str) -> list[dict]:
    """rec_uuid, serial and (cleaned) event date of the region's published records."""
    return fetch_all(
        f"""SELECT r.rec_uuid, r.serial, {EVENT_DATE_EXPR} AS event_date FROM dmg.records r
            WHERE r.reg_id = %s AND r.status = 'published'""", (reg_id,))


def get_record(rec_uuid: str) -> dict | None:
    """A record with its damages, disruptions, human effects, places and hazards."""
    rec = fetch_one("SELECT r.*, r.status::text AS status FROM dmg.records r WHERE r.rec_uuid = %s", (rec_uuid,))
    if not rec:
        return None
    rec["damages"] = fetch_all(
        "SELECT asset_id, total, destroyed, damaged, economic, extid FROM dmg.damages WHERE record_id = %s", (rec_uuid,))
    rec["disruptions"] = fetch_all(
        "SELECT sector_id, disruptnum, extid FROM dmg.disruptions WHERE record_id = %s", (rec_uuid,))
    rec["human"] = fetch_all(
        """SELECT h.humaneff_id, he.type::text AS type, he.name, h.value, h.withaffect
           FROM dmg.human h JOIN dmg.humaneff he ON he.id = h.humaneff_id WHERE h.record_id = %s""", (rec_uuid,))
    rec["georecord"] = fetch_all("SELECT geogra_id, location FROM dmg.georecord WHERE record_id = %s", (rec_uuid,))
    rec["groupsrecord"] = fetch_all("SELECT grp_id, grp_info FROM dmg.groupsrecord WHERE record_id = %s", (rec_uuid,))
    return rec


def validate_record(body: dict, hip_ids) -> list[str]:
    """Checks a record against Geography, the HIPs catalogue and the effect dimensions (several FKs are NOT VALID)."""
    errors = [f"{k} is required" for k in ("reg_id", "serial", "year", "card_version") if body.get(k) is None]
    if body.get("status") is not None and body["status"] not in REC_STATUS:
        errors.append(f"unknown status '{body['status']}'")
    if errors:
        return errors
    if not region_exists(body["reg_id"]):
        errors.append(f"unknown reg_id '{body['reg_id']}' (not in Geography)")
    geo_ids = [g["geogra_id"] for g in body.get("georecord") or []]
    if geo_ids:
        found = {r["guuid"] for r in fetch_all("SELECT guuid FROM geo.layer_data WHERE guuid = ANY(%s)", (geo_ids,))}
        errors += [f"unknown geogra_id '{g}' (not in Geography)" for g in geo_ids if g not in found]
    errors += [f"grp_id '{g['grp_id']}' is not in {settings.hips_catalogue}"
               for g in body.get("groupsrecord") or [] if g["grp_id"] not in hip_ids]
    for key, table, label in (("damages", "assets", "asset_id"), ("human", "humaneff", "humaneff_id"),
                              ("disruptions", "sectors", "sector_id")):
        ids = [d[label] for d in body.get(key) or []]
        if ids:
            found = {r["id"] for r in fetch_all(f"SELECT id FROM dmg.{table} WHERE id = ANY(%s)", (ids,))}
            errors += [f"unknown {label} '{i}'" for i in ids if i not in found]
    return errors


def put_record(rec_uuid: str, body: dict, hip_ids) -> None:
    """
    Writes a record and its children in one transaction after validating it
    (`hip_ids`: the ids of the current HIPs catalogue). A child list present
    in the body (even []) replaces that table's rows; None leaves them.
    """
    errors = validate_record(body, hip_ids)
    if errors:
        raise DixError({"errors": errors})
    try:
        with transaction() as cur:
            cur.execute(
                f"""INSERT INTO dmg.records (rec_uuid, {', '.join(RECORD_COLS)}, created, updated)
                    VALUES (%s, {', '.join(['%s'] * len(RECORD_COLS))}, now(), now())
                    ON CONFLICT (rec_uuid) DO UPDATE SET
                    {', '.join(f'{c} = EXCLUDED.{c}' for c in RECORD_COLS)}, updated = now()""",
                [rec_uuid] + [body.get(c) for c in RECORD_COLS],
            )
            for table, cols in RECORD_CHILDREN.items():
                if body.get(table) is None:
                    continue
                cur.execute(f"DELETE FROM dmg.{table} WHERE record_id = %s", (rec_uuid,))
                if body[table]:
                    cur.executemany(
                        f"INSERT INTO dmg.{table} (record_id, {', '.join(cols)}) VALUES (%s, {', '.join(['%s'] * len(cols))})",
                        [[rec_uuid] + [row.get(c) for c in cols] for row in body[table]],
                    )
    except psycopg.Error as e:  # the record is left as it was
        raise DixError({"errors": [f"database: {str(e).splitlines()[0]}"]}) from None


def refresh_views() -> list[str]:
    """Refreshes dmg.record_impacts (headline totals), dmg.record_dsi (DSI indicators) and the planner statistics; run after records change."""
    execute("REFRESH MATERIALIZED VIEW CONCURRENTLY dmg.record_impacts")
    execute("REFRESH MATERIALIZED VIEW CONCURRENTLY dmg.record_dsi")  # DSI indicators (migration 016)
    # analysis plans depend on the event-date statistics (migration 006) being current
    for table in ("dmg.records", "dmg.damages", "dmg.human", "dmg.georecord", "dmg.groupsrecord"):
        execute(f"ANALYZE {table}")
    return ["dmg.record_impacts", "dmg.record_dsi", "statistics"]
