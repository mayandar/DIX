# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Damages SQL (schema dmg; geography read from geo). HIPs
# catalogue (latest version only), impact dimensions, records with their
# nested effects, record upsert, and impact summaries by year, hazard or
# admin unit. Records without geography are kept ("location not
# specified") instead of disappearing as they did in DIX_4. Writes for the
# ETL: effect dimensions with their source codes, region links, HIPs join
# rules and per-region record versions.

import time

from dix_common import i18n
from dix_common.db import fetch_all, fetch_one, transaction
from dix_common.sql import EVENT_DATE_EXPR
from psycopg.types.json import Json

from dix_dmg.config import settings

HUMAN_TYPES = ("deaths", "missing", "injured", "directaffected", "indirectaffected",
               "evacuated", "relocated", "displaced", "otherhuman")
# Columns of the dmg.record_impacts materialized view (migration 004).
IMPACT_COLUMNS = HUMAN_TYPES + ("assets_destroyed", "assets_damaged", "economic_assets", "economic_usd")
REC_STATUS = ("published", "draft", "revision")

# ------------------------------------------------------------------ HIPs

_hips_cache: tuple[float, dict] = (0.0, {})


def hips_index() -> dict[str, dict]:
    """All HIPs of the configured catalogue by id (cached 5 minutes)."""
    global _hips_cache
    if time.monotonic() - _hips_cache[0] < 300 and _hips_cache[1]:
        return _hips_cache[1]
    rows = fetch_all(
        """SELECT id, code, name, fullname, description, parent_id, level, keywords, reference
           FROM dmg.groups WHERE cat_id = %s ORDER BY level, code""",
        (settings.hips_catalogue,),
    )
    _hips_cache = (time.monotonic(), {r["id"]: r for r in rows})
    return _hips_cache[1]


def hip_path(hip_id: str) -> list[dict]:
    idx, path = hips_index(), []
    cur = idx.get(hip_id)
    while cur:
        path.insert(0, {"id": cur["id"], "code": cur["code"], "name": cur["fullname"] or cur["name"], "level": cur["level"]})
        cur = idx.get(cur["parent_id"]) if cur["parent_id"] else None
    return path


def hip_descendants(hip_id: str) -> list[str]:
    idx = hips_index()
    children: dict[str, list[str]] = {}
    for h in idx.values():
        if h["parent_id"]:
            children.setdefault(h["parent_id"], []).append(h["id"])
    out, stack = [], [hip_id]
    while stack:
        h = stack.pop()
        out.append(h)
        stack.extend(children.get(h, []))
    return out


def hip_ancestor_at(hip_id: str, level: int) -> str | None:
    for step in hip_path(hip_id):
        if step["level"] == level:
            return step["id"]
    return hip_id if hip_path(hip_id) else None


def get_hip(hip_id: str) -> dict | None:
    hip = hips_index().get(hip_id)
    if not hip:
        return None
    related = fetch_all(
        """SELECT e.target AS id, g.name, g.fullname, e.weight FROM dmg.groups_edges e
           JOIN dmg.groups g ON g.id = e.target WHERE e.source = %s
           UNION
           SELECT e.source, g.name, g.fullname, e.weight FROM dmg.groups_edges e
           JOIN dmg.groups g ON g.id = e.source WHERE e.target = %s""",
        (hip_id, hip_id),
    )
    children = [h for h in hips_index().values() if h["parent_id"] == hip_id]
    return hip | {"catalogue": settings.hips_catalogue, "path": hip_path(hip_id),
                  "children": [{"id": c["id"], "code": c["code"], "name": c["fullname"] or c["name"]} for c in children],
                  "related": related}


def hips_network() -> dict:
    """
    The causal network of the catalogue's specific hazards (dmg.groups_edges: source causes
    target), for multi-hazard analysis: each node with its type and cluster, each edge once.
    """
    idx = hips_index()

    def ancestor(h: dict, level: int) -> dict | None:
        cur = h
        while cur and cur["level"] > level:
            cur = idx.get(cur["parent_id"]) if cur["parent_id"] else None
        return cur if cur and cur["level"] == level else None

    edges = fetch_all(
        """SELECT e.source, e.target, max(e.weight) AS weight FROM dmg.groups_edges e
           JOIN dmg.groups s ON s.id = e.source AND s.cat_id = %s
           JOIN dmg.groups g ON g.id = e.target AND g.cat_id = %s
           WHERE e.source <> e.target GROUP BY e.source, e.target ORDER BY e.source, e.target""",
        (settings.hips_catalogue, settings.hips_catalogue),
    )
    linked = {e["source"] for e in edges} | {e["target"] for e in edges}
    leaf = max((h["level"] for h in idx.values()), default=0)
    nodes = []
    for h in idx.values():
        if h["level"] != leaf and h["id"] not in linked:
            continue
        typ, cluster = ancestor(h, 1), ancestor(h, 2)
        nodes.append({"id": h["id"], "code": h["code"], "name": h["name"], "level": h["level"],
                      "type_id": typ["id"] if typ else None, "type": typ["name"] if typ else None,
                      "cluster_id": cluster["id"] if cluster else None, "cluster": cluster["name"] if cluster else None})
    return {"catalogue": settings.hips_catalogue, "nodes": nodes, "edges": edges}


def search_hips(q: str, limit: int = 20) -> list[dict]:
    like = f"%{q.strip()}%"
    return fetch_all(
        """SELECT id, code, name, fullname, level, parent_id FROM dmg.groups
           WHERE cat_id = %s AND (code ILIKE %s OR name ILIKE %s OR fullname ILIKE %s OR keywords ILIKE %s)
           ORDER BY level, name LIMIT %s""",
        (settings.hips_catalogue, like, like, like, like, limit),
    )


def regions_of(reg_id) -> list[str]:
    """One region id, a comma separated list ('ETH,KEN') or a list -> ['ETH', 'KEN'], in order, no repeats."""
    items = reg_id if isinstance(reg_id, (list, tuple)) else str(reg_id or "").split(",")
    return list(dict.fromkeys(r.strip() for r in items if r and r.strip()))


def hips_tree(reg_id: str | None = None) -> list[dict]:
    """HIPs as a tree; with reg_id (one or several regions), each node carries the number of
    published records using it (own + descendants)."""
    counts: dict[str, int] = {}
    if reg_id:
        for r in fetch_all(
            """SELECT gr.grp_id, count(DISTINCT r.rec_uuid) AS n FROM dmg.records r
               JOIN dmg.groupsrecord gr ON gr.record_id = r.rec_uuid
               WHERE r.reg_id = ANY(%s) AND r.status = 'published' GROUP BY 1""",
            (regions_of(reg_id),),
        ):
            counts[r["grp_id"]] = r["n"]
    idx = hips_index()
    nodes = {h["id"]: {"id": h["id"], "code": h["code"], "label": h["fullname"] or h["name"] or h["code"],
                       "level": h["level"], "records": counts.get(h["id"], 0), "children": []} for h in idx.values()}
    roots = []
    for h in idx.values():
        parent = nodes.get(h["parent_id"]) if h["parent_id"] else None
        (parent["children"] if parent else roots).append(nodes[h["id"]])

    def total(n):
        n["records_total"] = n["records"] + sum(total(c) for c in n["children"])
        return n["records_total"]

    for r in roots:
        total(r)
    return roots


# ------------------------------------------------------------ dimensions

def regions_with_records() -> list[dict]:
    """Regions that have published records (the dashboard's region switcher)."""
    return fetch_all(
        """SELECT g.region_id, g.name, x.records FROM geo.region g
           JOIN (SELECT reg_id, count(*) AS records FROM dmg.records WHERE status = 'published' GROUP BY reg_id) x
             ON x.reg_id = g.region_id
           ORDER BY g.name"""
    )


def sectors(reg_id: str | None = None, lang: str | None = None) -> list[dict]:
    """All sectors; with reg_id only those whose assets have damages in the region(s), plus their ancestors.
    Names in `lang` when translated (migration 017)."""
    if not reg_id:
        return translate_rows(fetch_all("SELECT id, name, description, parent_id, codeql FROM dmg.sectors ORDER BY id"), lang)
    return translate_rows(fetch_all(
        """WITH RECURSIVE used AS (
               SELECT DISTINCT a.sector_id AS id FROM dmg.damages d
               JOIN dmg.records r ON r.rec_uuid = d.record_id AND r.reg_id = ANY(%s)
               JOIN dmg.assets a ON a.id = d.asset_id
               UNION
               SELECT s.parent_id FROM dmg.sectors s JOIN used u ON s.id = u.id WHERE s.parent_id IS NOT NULL)
           SELECT id, name, description, parent_id, codeql FROM dmg.sectors WHERE id IN (SELECT id FROM used) ORDER BY id""",
        (regions_of(reg_id),),
    ), lang)


def assets(sector_ids: list[str] | None = None, reg_id: str | None = None, lang: str | None = None) -> list[dict]:
    """Assets (with their sector name), optionally of some sectors and only those with damages in the region(s).
    Names in `lang` when translated (migration 017), sorted in that language."""
    where, params = [], []
    if sector_ids:
        where.append("a.sector_id = ANY(%s)")
        params.append(sector_ids)
    if reg_id:
        where.append("""EXISTS (SELECT 1 FROM dmg.damages d JOIN dmg.records r ON r.rec_uuid = d.record_id
                               WHERE d.asset_id = a.id AND r.reg_id = ANY(%s))""")
        params.append(regions_of(reg_id))
    rows = fetch_all(
        f"""SELECT a.id, a.code, a.name, a.description, a.measure, a.sector_id, s.name AS sector_name, a.parent_id
            FROM dmg.assets a LEFT JOIN dmg.sectors s ON s.id = a.sector_id
            {'WHERE ' + ' AND '.join(where) if where else ''}
            ORDER BY s.name NULLS LAST, a.name""",
        params,
    )
    if i18n.normalize_lang(lang):
        translate_rows(rows, lang)
        rows.sort(key=lambda r: (r["sector_name"] is None, r["sector_name"] or "", r["name"] or ""))
    return rows


# Translated names (migration 017): dmg.translation, ?lang=xx, the stored name as fallback.
SECTOR_NAMES = i18n.Names("SELECT id, name FROM dmg.translation WHERE entity = 'sector' AND lang = %s")
ASSET_NAMES = i18n.Names("SELECT id, name FROM dmg.translation WHERE entity = 'asset' AND lang = %s")
HAZARD_NAMES = i18n.Names("SELECT id, name FROM dmg.translation WHERE entity = 'hazard' AND lang = %s")
# (id field, name field) pairs that name a hazard (migration 018)
HAZARD_FIELDS = (("hips_id", "hips_name"), ("id", "name"), ("id", "label"), ("id", "fullname"),
                 ("grp_id", "hip_name"), ("hip_id", "hip_name"), ("type_id", "type"), ("cluster_id", "cluster"),
                 ("key", "label"))  # summarize_impacts groups (only when key is a hazard id)


def hazard_namer(lang: str | None):
    """(hip_id, stored text) -> the hazard's name in `lang`, or None: the short name, or the whole
    "Type/Cluster/Hazard" path (translated names of the hazard and its ancestors) when the stored
    text is a path."""
    short = HAZARD_NAMES.get(lang)
    if not short:
        return None
    idx = hips_index()

    def name(hip_id, stored):
        h = idx.get(hip_id) if isinstance(hip_id, str) else None
        if not h or hip_id not in short:
            return None
        if not (isinstance(stored, str) and "/" in stored):
            return short[hip_id]
        parts, cur = [], h
        while cur:
            parts.insert(0, short.get(cur["id"], cur["name"]))
            cur = idx.get(cur["parent_id"]) if cur["parent_id"] else None
        return "/".join(parts)

    return name


def translate_rows(obj, lang: str | None):
    """Sector, asset and hazard names in `lang` wherever a response carries them: lists of sectors
    ({id, name, parent_id}) or assets ({id, name, sector_id, sector_name}), analysis rows
    ({asset_id, asset}: an asset, or a sector for the sectors target; {sector_id, sector};
    {hips_id, hips_name}), HIPs lists, trees and networks, the hazards of records and the HIPS
    column of the analysis table."""
    if not i18n.normalize_lang(lang):
        return obj
    sectors, assets_, hazard = SECTOR_NAMES.get(lang), ASSET_NAMES.get(lang), hazard_namer(lang)
    if not sectors and not assets_ and not hazard:
        return obj

    def one(r: dict) -> None:
        if hazard:
            for id_key, name_key in HAZARD_FIELDS:
                if id_key in r and name_key in r:
                    name = hazard(r[id_key], r[name_key])
                    if name:
                        r[name_key] = name
            if isinstance(r.get("hazard_ids"), list) and "hazards" in r:  # records list
                stored = hips_index()
                r["hazards"] = "; ".join(hazard(i, None) or (stored.get(i) or {}).get("name") or i
                                         for i in r["hazard_ids"]) or r["hazards"]
            cols = r.get("columns")
            if isinstance(cols, list) and "HIPS" in cols and isinstance(r.get("rows"), list):  # analysis table
                k = cols.index("HIPS")
                for row in r["rows"]:
                    if isinstance(row, dict) and len(row.get("ids") or []) > k:
                        row["parts"][k] = hazard(row["ids"][k], row["parts"][k]) or row["parts"][k]
        if "sector_id" in r:
            name = sectors.get(r["sector_id"])
            if name:
                for k in ("sector", "sector_name"):
                    if k in r:
                        r[k] = name
        if "asset_id" in r and "asset" in r:
            name = assets_.get(r["asset_id"]) or sectors.get(r["asset_id"])
            if name:
                r["asset"] = name
        if "id" in r and "name" in r and ("codeql" in r or "measure" in r):  # a sector or an asset of the lists
            name = (sectors if "codeql" in r else assets_).get(r["id"])
            if name:
                r["name"] = name

    return i18n.walk(obj, one)


def human_effects(reg_id: str) -> list[dict]:
    """Global effects (no '=' in id) plus the region's (or regions') extensions ('<REG>=...')."""
    return fetch_all(
        """SELECT id, type::text AS type, name, description FROM dmg.humaneff
           WHERE id NOT LIKE '%%=%%' OR id LIKE ANY(%s) ORDER BY type, id""",
        ([f"{r}=%" for r in regions_of(reg_id)],),
    )


# --------------------------------------------------------------- records

def get_record(rec_uuid: str) -> dict | None:
    rec = fetch_one(
        f"SELECT r.*, r.status::text AS status, {EVENT_DATE_EXPR} AS event_date FROM dmg.records r WHERE r.rec_uuid = %s",
        (rec_uuid,),
    )
    if not rec:
        return None
    rec["damages"] = fetch_all(
        """SELECT d.asset_id, a.name AS asset_name, d.total, d.destroyed, d.damaged, d.economic, d.extid
           FROM dmg.damages d LEFT JOIN dmg.assets a ON a.id = d.asset_id WHERE d.record_id = %s""", (rec_uuid,))
    rec["disruptions"] = fetch_all(
        "SELECT sector_id, disruptnum, extid FROM dmg.disruptions WHERE record_id = %s", (rec_uuid,))
    rec["human"] = fetch_all(
        """SELECT h.humaneff_id, he.type::text AS type, he.name, h.value, h.withaffect
           FROM dmg.human h JOIN dmg.humaneff he ON he.id = h.humaneff_id WHERE h.record_id = %s""", (rec_uuid,))
    rec["georecord"] = fetch_all(
        """SELECT g.geogra_id, g.location, COALESCE(ld.fullname, ld.label, ld.name) AS geo_name
           FROM dmg.georecord g LEFT JOIN geo.layer_data ld ON ld.guuid = g.geogra_id WHERE g.record_id = %s""",
        (rec_uuid,))
    rec["groupsrecord"] = fetch_all(
        """SELECT gr.grp_id, gr.grp_info, g.code, COALESCE(g.fullname, g.name) AS hip_name
           FROM dmg.groupsrecord gr LEFT JOIN dmg.groups g ON g.id = gr.grp_id WHERE gr.record_id = %s""",
        (rec_uuid,))
    return rec


def _record_filters(reg_id: str, year_from=None, year_to=None, hip_id=None, geo_id=None, status="published"):
    where = ["r.reg_id = %s"]
    params: list = [reg_id]
    if status:
        where.append("r.status = %s::dmg.rec_status")
        params.append(status)
    if year_from is not None:
        where.append("r.year >= %s")
        params.append(year_from)
    if year_to is not None:
        where.append("r.year <= %s")
        params.append(year_to)
    if hip_id:
        where.append("EXISTS (SELECT 1 FROM dmg.groupsrecord gr WHERE gr.record_id = r.rec_uuid AND gr.grp_id = ANY(%s))")
        params.append(hip_descendants(hip_id))
    if geo_id:
        where.append("EXISTS (SELECT 1 FROM dmg.georecord g WHERE g.record_id = r.rec_uuid AND g.geogra_id LIKE %s)")
        params.append(geo_id + "%")
    return " AND ".join(where), params


def list_records(reg_id: str, year_from=None, year_to=None, hip_id=None, geo_id=None,
                 status: str | None = "published", limit: int = 100, offset: int = 0) -> dict:
    where, params = _record_filters(reg_id, year_from, year_to, hip_id, geo_id, status)
    total = fetch_one(f"SELECT count(*) AS n FROM dmg.records r WHERE {where}", params)["n"]
    rows = fetch_all(
        f"""SELECT r.rec_uuid, r.serial, {EVENT_DATE_EXPR} AS event_date, r.status::text AS status, r.duration,
                   (SELECT string_agg(COALESCE(g.fullname, g.name), '; ') FROM dmg.groupsrecord gr
                      JOIN dmg.groups g ON g.id = gr.grp_id WHERE gr.record_id = r.rec_uuid) AS hazards,
                   (SELECT string_agg(COALESCE(ld.fullname, ld.label), '; ') FROM dmg.georecord gg
                      JOIN geo.layer_data ld ON ld.guuid = gg.geogra_id WHERE gg.record_id = r.rec_uuid) AS places
            FROM dmg.records r WHERE {where}
            ORDER BY event_date DESC, r.serial LIMIT %s OFFSET %s""",
        params + [limit, offset],
    )
    return {"total": total, "limit": limit, "offset": offset, "records": rows}


def summary(reg_id: str, group_by: str = "year", year_from=None, year_to=None, hip_id=None, geo_id=None,
            level: int = 1) -> dict:
    """
    Published records and human-effect totals grouped by year, hazard (HIPs at `level`)
    or admin unit (Geography level `level`; 'not specified' for records without geography).
    """
    where, params = _record_filters(reg_id, year_from, year_to, hip_id, geo_id, "published")
    sums = ", ".join(f"COALESCE(sum(i.{c}), 0)::float8 AS {c}" for c in IMPACT_COLUMNS)
    if group_by == "year":
        key_sql, join = f"extract(year FROM {EVENT_DATE_EXPR})::int", ""
    elif group_by == "hazard":
        # Map every HIP to its ancestor at `level` in SQL, so DISTINCT (key, record) never double counts
        # a record linked to several sub-hazards of the same parent.
        mapping = {h: hip_ancestor_at(h, level) for h in hips_index()}
        key_sql = "m.anc"
        join = """LEFT JOIN dmg.groupsrecord gr ON gr.record_id = r.rec_uuid
                  LEFT JOIN unnest(%s::varchar[], %s::varchar[]) AS m(hip, anc) ON m.hip = gr.grp_id"""
        params = [list(mapping.keys()), list(mapping.values())] + params
    elif group_by == "geography":
        key_sql = "left(g.geogra_id, %s)"
        join = "LEFT JOIN dmg.georecord g ON g.record_id = r.rec_uuid"
        params = [(level + 1) * 5] + params
    else:
        raise ValueError("group_by must be year, hazard or geography")
    rows = fetch_all(
        f"""WITH rk AS (
                SELECT DISTINCT {key_sql} AS key, r.rec_uuid
                FROM dmg.records r {join} WHERE {where}
            )
            SELECT rk.key, count(*) AS records, {sums}
            FROM rk LEFT JOIN dmg.record_impacts i ON i.record_id = rk.rec_uuid
            GROUP BY 1 ORDER BY 1 NULLS LAST""",
        params,
    )
    if group_by == "hazard":
        idx = hips_index()
        for r in rows:
            h = idx.get(r["key"]) if r["key"] else None
            r["label"] = (h["fullname"] or h["name"]) if h else "hazard not specified"
        rows.sort(key=lambda r: -r["records"])
    elif group_by == "geography":
        names = {r["guuid"]: r["name"] for r in fetch_all(
            "SELECT guuid, COALESCE(label, fullname, name) AS name FROM geo.layer_data WHERE guuid = ANY(%s)",
            ([r["key"] for r in rows if r["key"]],))}
        for r in rows:
            r["label"] = names.get(r["key"], "location not specified" if r["key"] is None else r["key"])
    return {"reg_id": reg_id, "group_by": group_by, "level": level, "rows": rows}


def refresh_views() -> list[str]:
    """Refresh Damages materialized views (record_impacts, record_dsi) and planner statistics (call after imports)."""
    from dix_common.db import execute
    execute("REFRESH MATERIALIZED VIEW CONCURRENTLY dmg.record_impacts")
    execute("REFRESH MATERIALIZED VIEW CONCURRENTLY dmg.record_dsi")  # DSI indicators (migration 016)
    # analysis plans depend on the event-date statistics (migration 006) being current
    for table in ("dmg.records", "dmg.damages", "dmg.human", "dmg.georecord", "dmg.groupsrecord"):
        execute(f"ANALYZE {table}")
    return ["dmg.record_impacts", "dmg.record_dsi", "statistics"]


# ----------------------------------------------------------------- writes

def validate_record(body: dict) -> list[str]:
    """Checks against Geography and the HIPs catalogue before writing (several FKs are NOT VALID in the DB)."""
    errors = []
    if not fetch_one("SELECT 1 FROM geo.region WHERE region_id = %s", (body["reg_id"],)):
        errors.append(f"unknown reg_id '{body['reg_id']}' (not in Geography)")
    geo_ids = [g["geogra_id"] for g in body.get("georecord") or []]
    if geo_ids:
        found = {r["guuid"] for r in fetch_all("SELECT guuid FROM geo.layer_data WHERE guuid = ANY(%s)", (geo_ids,))}
        errors += [f"unknown geogra_id '{g}' (not in Geography)" for g in geo_ids if g not in found]
    idx = hips_index()
    errors += [f"grp_id '{g['grp_id']}' is not in {settings.hips_catalogue}"
               for g in body.get("groupsrecord") or [] if g["grp_id"] not in idx]
    for key, table, label in (("damages", "assets", "asset_id"), ("human", "humaneff", "humaneff_id"),
                              ("disruptions", "sectors", "sector_id")):
        ids = [d[label] for d in body.get(key) or []]
        if ids:
            found = {r["id"] for r in fetch_all(f"SELECT id FROM dmg.{table} WHERE id = ANY(%s)", (ids,))}
            errors += [f"unknown {label} '{i}'" for i in ids if i not in found]
    return errors


RECORD_COLS = ["reg_id", "serial", "year", "month", "day", "sources", "card_usereff", "status", "eff_econusd",
               "eff_econlcu", "eff_other", "eff_withother", "card_version", "duration", "extid", "card_userdate",
               "comments"]


def upsert_record(rec_uuid: str, body: dict) -> dict:
    """Same contract as DIX_4: a child list present in the body (even []) replaces that table's rows."""
    with transaction() as cur:
        cur.execute(
            f"""INSERT INTO dmg.records (rec_uuid, {', '.join(RECORD_COLS)}, created, updated)
                VALUES (%s, {', '.join(['%s'] * len(RECORD_COLS))}, now(), now())
                ON CONFLICT (rec_uuid) DO UPDATE SET
                {', '.join(f'{c} = EXCLUDED.{c}' for c in RECORD_COLS)}, updated = now()""",
            [rec_uuid] + [body.get(c) for c in RECORD_COLS],
        )
        children = {
            "damages": ("asset_id", "total", "destroyed", "damaged", "economic", "extid"),
            "disruptions": ("sector_id", "disruptnum", "extid"),
            "human": ("humaneff_id", "value", "withaffect"),
            "georecord": ("geogra_id", "location"),
            "groupsrecord": ("grp_id", "grp_info"),
        }
        for table, cols in children.items():
            if body.get(table) is None:
                continue
            cur.execute(f"DELETE FROM dmg.{table} WHERE record_id = %s", (rec_uuid,))
            if body[table]:
                cur.executemany(
                    f"INSERT INTO dmg.{table} (record_id, {', '.join(cols)}) VALUES (%s, {', '.join(['%s'] * len(cols))})",
                    [[rec_uuid] + [row.get(c) for c in cols] for row in body[table]],
                )
    return get_record(rec_uuid)


# ------------------------------------------------- ETL: dimensions and links

ASSET_COLS = ["name", "description", "sector_id", "parent_id", "codeqt_tot", "codeqt_dst", "codeqt_dmg",
              "codeqt_eco", "measure", "extid", "code", "kind"]
HUMANEFF_COLS = ["name", "description", "type", "codeqt", "codeql"]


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


def upsert_asset(asset_id: str, body: dict) -> dict:
    with transaction() as cur:
        cur.execute(
            f"""INSERT INTO dmg.assets (id, {', '.join(ASSET_COLS)}) VALUES (%s, {', '.join(['%s'] * len(ASSET_COLS))})
                ON CONFLICT (id) DO UPDATE SET {', '.join(f'{c} = EXCLUDED.{c}' for c in ASSET_COLS)}""",
            [asset_id] + [body.get(c) for c in ASSET_COLS],
        )
    return fetch_one(f"SELECT id, {', '.join(ASSET_COLS)} FROM dmg.assets WHERE id = %s", (asset_id,))


def upsert_human_effect(humaneff_id: str, body: dict) -> dict:
    with transaction() as cur:
        cur.execute(
            f"""INSERT INTO dmg.humaneff (id, {', '.join(HUMANEFF_COLS)}) VALUES (%s, {', '.join(['%s'] * len(HUMANEFF_COLS))})
                ON CONFLICT (id) DO UPDATE SET {', '.join(f'{c} = EXCLUDED.{c}' for c in HUMANEFF_COLS)}""",
            [humaneff_id] + [body.get(c) for c in HUMANEFF_COLS],
        )
    return fetch_one("SELECT id, name, description, type::text AS type, codeqt, codeql FROM dmg.humaneff WHERE id = %s",
                     (humaneff_id,))


def delete_effect(kind: str, effect_id: str) -> bool:
    """Deletes a region-defined asset or human effect that no record and no region uses; False when in use."""
    table, data, col = {"asset": ("assets", "damages", "asset_id"), "human": ("humaneff", "human", "humaneff_id")}[kind]
    with transaction() as cur:
        cur.execute(
            f"""DELETE FROM dmg.{table} t WHERE t.id = %s
                AND NOT EXISTS (SELECT 1 FROM dmg.{data} x WHERE x.{col} = t.id)
                AND NOT EXISTS (SELECT 1 FROM dmg.regeffects e WHERE e.{col} = t.id)""",
            (effect_id,),
        )
        return cur.rowcount > 0


def set_region_links(reg_id: str, links: list[dict]) -> dict:
    """
    Replaces the region's effect links with `links`; a link left out whose
    effect still has data in the region is kept (and reported).
    """
    wanted = {(l.get("humaneff_id"), l.get("sector_id"), l.get("asset_id")): l for l in links}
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
        cur.executemany(
            "INSERT INTO dmg.regeffects (reg_id, humaneff_id, sector_id, asset_id, extid) VALUES (%s, %s, %s, %s, %s)",
            [(reg_id, l.get("humaneff_id"), l.get("sector_id"), l.get("asset_id"), l.get("extid")) for l in added],
        )
    return {"reg_id": reg_id, "links": len(wanted) + len(kept), "added": len(added), "removed": removed,
            "kept_with_data": kept}


def hips_rules() -> list[dict]:
    """The current catalogue with the fields the ETL matches source hazards on, and DELTA ids (extid)."""
    return fetch_all(
        """SELECT id, code, name, fullname, description, parent_id, level, join_rules, keywords, extid
           FROM dmg.groups WHERE cat_id = %s ORDER BY level, code""",
        (settings.hips_catalogue,),
    )


def add_join_rule(hip_id: str, rule: str) -> dict | None:
    """Appends a rule ("|REG=label") to a hazard's join_rules unless it is already there."""
    global _hips_cache
    with transaction() as cur:
        cur.execute(
            """UPDATE dmg.groups SET join_rules = concat_ws('|', NULLIF(join_rules, ''), %s::text)
               WHERE cat_id = %s AND id = %s
                 AND NOT (%s::text = ANY(string_to_array(COALESCE(join_rules, ''), '|')))
               RETURNING id""",
            (rule, settings.hips_catalogue, hip_id, rule),
        )
        changed = cur.fetchone() is not None
    _hips_cache = (0.0, {})
    row = fetch_one("SELECT id, join_rules FROM dmg.groups WHERE cat_id = %s AND id = %s", (settings.hips_catalogue, hip_id))
    return row | {"added": changed} if row else None


def remove_join_rule(hip_id: str, rule: str) -> dict | None:
    """Removes a rule from a hazard's join_rules (a correction of a rule learned wrongly)."""
    global _hips_cache
    with transaction() as cur:
        cur.execute(
            """UPDATE dmg.groups
               SET join_rules = NULLIF(array_to_string(array_remove(array_remove(
                       string_to_array(COALESCE(join_rules, ''), '|'), %s::text), ''), '|'), '')
               WHERE cat_id = %s AND id = %s AND %s::text = ANY(string_to_array(COALESCE(join_rules, ''), '|'))
               RETURNING id""",
            (rule, settings.hips_catalogue, hip_id, rule),
        )
        changed = cur.fetchone() is not None
    _hips_cache = (0.0, {})
    row = fetch_one("SELECT id, join_rules FROM dmg.groups WHERE cat_id = %s AND id = %s", (settings.hips_catalogue, hip_id))
    return row | {"removed": changed} if row else None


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
    catalogue = hips_index()
    bad = sorted({l["grp_id"] for l in links if l["grp_id"] not in catalogue})
    if bad:
        raise ValueError(f"not in {settings.hips_catalogue}: {', '.join(bad[:20])}")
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


def record_versions(reg_id: str) -> dict[str, str]:
    """rec_uuid -> card_version for a region (the ETL sends only new or changed records)."""
    return {r["rec_uuid"]: r["card_version"]
            for r in fetch_all("SELECT rec_uuid, card_version FROM dmg.records WHERE reg_id = %s", (reg_id,))}


def withdrawn_records(reg_id: str) -> set[str]:
    """The region's records that are not published (drafts, or set to revision - e.g. superseded by another
    source): an importer leaves them as they are rather than publishing them again."""
    return {r["rec_uuid"] for r in fetch_all(
        "SELECT rec_uuid FROM dmg.records WHERE reg_id = %s AND status <> 'published'", (reg_id,))}


def record_hips(reg_id: str, source: str) -> dict[str, set[str]]:
    """rec_uuid -> HIP ids of a region's records of one source (an importer whose event mapping changed
    rewrites the records whose HIP differs even when their source row did not change)."""
    out: dict[str, set[str]] = {}
    for r in fetch_all("""SELECT g.record_id, g.grp_id FROM dmg.groupsrecord g
                          JOIN dmg.records r ON r.rec_uuid = g.record_id
                          WHERE r.reg_id = %s AND r.sources = %s""", (reg_id, source)):
        out.setdefault(r["record_id"], set()).add(r["grp_id"])
    return out


# ---------------------------------------------------------- hazardous events

EVENT_COLUMNS = """e.event_id, e.source, e.source_id, e.event_type, e.hip_id, g.name AS hip_name, e.name, e.description,
    e.glide, e.alert_level, e.alert_score, e.severity, e.severity_unit, e.severity_text, e.date_from, e.date_to,
    e.iso3, e.countries, e.regions, e.lon, e.lat, e.episode, e.url, e.footprint_status"""


def dix_region_ids() -> set[str]:
    return {r["region_id"] for r in fetch_all("SELECT region_id FROM geo.region")}


def upsert_events(rows: list[dict]) -> int:
    """Inserts or refreshes events; a new episode resets the footprint so it is fetched again."""
    if not rows:
        return 0
    cols = ["event_id", "source", "source_id", "event_type", "hip_id", "name", "description", "glide", "alert_level",
            "alert_score", "severity", "severity_unit", "severity_text", "date_from", "date_to", "iso3", "countries",
            "regions", "lon", "lat", "episode", "url", "data"]
    with transaction() as cur:
        cur.executemany(
            f"""INSERT INTO dmg.events ({', '.join(cols)}) VALUES ({', '.join(['%s'] * len(cols))})
                ON CONFLICT (event_id) DO UPDATE SET
                  {', '.join(f'{c} = EXCLUDED.{c}' for c in cols[1:])}, updated = now(),
                  footprint_status = CASE WHEN dmg.events.episode IS DISTINCT FROM EXCLUDED.episode
                                          THEN NULL ELSE dmg.events.footprint_status END""",
            [[Json(r[c]) if c == "data" else r[c] for c in cols] for r in rows],
        )
    return len(rows)


def events_without_footprint(event_types: list[str] | None = None, alerts: list[str] | None = None,
                             limit: int = 100000) -> list[dict]:
    """Events touching a DIX region whose footprint was not fetched yet (newest first)."""
    where, params = ["regions <> '{}'", "footprint_status IS NULL"], []
    if event_types:
        where.append("event_type = ANY(%s)")
        params.append(event_types)
    if alerts:
        where.append("alert_level = ANY(%s)")
        params.append(alerts)
    return fetch_all(
        f"""SELECT event_id, event_type, source_id, episode, name, description, alert_level, iso3, regions,
                   date_from, date_to, data->'url'->>'geometry' AS geometry_url
            FROM dmg.events WHERE {' AND '.join(where)} ORDER BY date_from DESC LIMIT %s""",
        params + [limit],
    )


def set_footprint_status(event_ids: list[str], status: str) -> None:
    with transaction() as cur:
        cur.execute("UPDATE dmg.events SET footprint_status = %s WHERE event_id = ANY(%s)", (status, event_ids))


def list_events(reg_id: str | None = None, event_type: str | None = None, alert_level: str | None = None,
                date_from: str | None = None, date_to: str | None = None, hip_id: str | None = None,
                limit: int = 100, offset: int = 0) -> dict:
    """Hazardous events, newest first: by region(s), type, alert, period (overlap) and HIP (with descendants)."""
    where, params = [], []
    if reg_id:
        where.append("e.regions && %s::varchar[]")
        params.append(regions_of(reg_id))
    if event_type:
        where.append("e.event_type = ANY(%s)")
        params.append([t.strip().upper() for t in event_type.split(",")])
    if alert_level:
        where.append("e.alert_level = ANY(%s)")
        params.append([a.strip().capitalize() for a in alert_level.split(",")])
    if date_from:
        where.append("COALESCE(e.date_to, e.date_from) >= %s::date")
        params.append(date_from)
    if date_to:
        where.append("e.date_from < %s::date + 1")
        params.append(date_to)
    if hip_id:
        where.append("e.hip_id = ANY(%s)")
        params.append(list(hip_descendants(hip_id)))
    sql_where = ("WHERE " + " AND ".join(where)) if where else ""
    total = fetch_one(f"SELECT count(*) AS n FROM dmg.events e {sql_where}", params)["n"]
    rows = fetch_all(
        f"""SELECT {EVENT_COLUMNS} FROM dmg.events e LEFT JOIN dmg.groups g ON g.id = e.hip_id
            {sql_where} ORDER BY e.date_from DESC NULLS LAST, e.event_id LIMIT %s OFFSET %s""",
        params + [limit, offset],
    )
    return {"total": total, "limit": limit, "offset": offset, "events": rows}


def get_event(event_id: str) -> dict | None:
    row = fetch_one(
        f"""SELECT {EVENT_COLUMNS}, e.data, e.imported, e.updated,
                   (SELECT count(*) FROM dmg.event_records x WHERE x.event_id = e.event_id) AS linked_records
            FROM dmg.events e LEFT JOIN dmg.groups g ON g.id = e.hip_id WHERE e.event_id = %s""",
        (event_id,),
    )
    return row
