# Copyright UNDRR 2026. Delta importation middleware. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: DTS/DELTA upload (DIX_4 ETL load.py), reading DIX from the
# database (schemas dmg and geo) and keeping DELTA ids in etl.delta_ids:
#   geofiles   - (cli) the zipped geography files to DELTA's division/upload
#   setup      - new region assets to DELTA, then DELTA's asset and division ids (divisions mirrored)
#   disrecords - published records not uploaded yet: the record, its sector
#                relations, damages, disruptions and human-effect tables
#   resendDR   - upsert again the records already in DELTA (place, date, status; no sub-items)
#   deleteDR   - delete in DELTA the records DIX_ETL uploaded (and forget their ids)
#   syncDR     - compare what DELTA has with the ids kept here
# Nothing is sent twice: every object DELTA accepts is recorded at once, a
# record stays "incomplete" until all its sub-items are in DELTA, and the
# next run sends only what is missing. A date DELTA would reject is sent as
# a safe date (year or year-month), the record stays published and the
# original date goes into legacyData.

import calendar
import logging

import httpx

from dix_etl import dix, peers, store
from dix_etl import report as rp
from dix_etl.effects import human_dims
from dix_etl.hazards import Hips
from dix_etl.records import to_int

log = logging.getLogger("dix_etl")

# consecutive connection failures after which an upload run stops (DELTA is down)
MAX_CONNECTION_FAILURES = 5


def _delta(region: dict, client: httpx.Client | None = None) -> peers.Delta:
    return peers.Delta(region.get("delta_url"), region.get("delta_key"), client)


def _ok(r: httpx.Response) -> bool:
    try:
        return r.status_code in (200, 201) and bool(r.json().get("ok"))
    except ValueError:
        return False


def upload_geofiles(region: dict, zip_path, client: httpx.Client | None = None) -> dict:
    """The zipped DTS geography files to DELTA (POST division/upload); DELTA's answer is returned as it is."""
    r = _delta(region, client).upload("division/upload", zip_path)
    try:
        answer = r.json()
    except ValueError:
        answer = r.text[:2000]
    if r.status_code not in (200, 201):
        raise RuntimeError(f"division/upload: HTTP {r.status_code} {str(answer)[:500]}")
    return {"status": r.status_code, "answer": answer}


# ------------------------------------------------------------------ setup

def setup(region: dict, client: httpx.Client | None = None) -> dict:
    """New region assets to DELTA (asset/add), then DELTA's asset and division ids."""
    reg, api = region["region_id"], _delta(region, client)
    catalog = dix.effects_catalog(reg)
    assets = {a["id"]: a for a in catalog["assets"]}
    sectors = {s["id"]: s for s in catalog["sectors"]}
    linked = [lk["asset_id"] for lk in catalog["links"] if lk["asset_id"] in assets]
    linked_set = set(linked)

    def listed() -> dict[str, str]:
        return {i["nationalId"]: str(i["id"]) for i in api.pages("asset/list?page=") if i.get("nationalId") in linked_set}

    # an asset id kept here that DELTA does not list for the region (e.g. copied from DIX_4) is dropped and the
    # asset added again: DELTA refuses damages on it ("Asset does not belong to the selected sector")
    remote = listed()
    known = store.delta_ids(reg, "asset")
    stale = [aid for aid in linked if aid in known and aid not in remote and not assets[aid]["extid"]]
    for aid in stale:
        store.forget_delta_id(reg, "asset", aid)
    added = 0
    for aid in linked:
        a = assets[aid]
        if a["extid"] or aid in remote or a["sector_id"] not in sectors:
            continue
        body = [{"sectorIds": sectors[a["sector_id"]]["extid"], "name": a["name"], "category": "", "nationalId": aid,
                 "notes": "", "apiImportId": aid}]
        r = api.post("asset/add", body)
        if r.status_code in (200, 201):
            added += 1
            log.info("Asset %s added to DELTA (%s)", aid, r.json()["res"][0]["id"])
        else:
            log.warning("Asset %s not added: HTTP %s %s", aid, r.status_code, r.text[:200])
    remote = listed() if added else remote
    for aid, did in remote.items():
        store.set_delta_id(reg, "asset", aid, did)
    assets_synced = len(remote)
    # division ids mirror DELTA's list: a geography upload (geofiles) replaces every division and its id
    divisions = {str(i["nationalId"]): str(i["id"]) for i in api.pages("division/list?page=") if i.get("nationalId")}
    dropped = [n for n in store.delta_ids(reg, "division") if n not in divisions]
    for n in dropped:
        store.forget_delta_id(reg, "division", n)
    for n, did in divisions.items():
        store.set_delta_id(reg, "division", n, did)
    return {"assets_added": added, "asset_ids": assets_synced, "asset_ids_dropped": len(stale), "division_ids": len(divisions),
            "division_ids_dropped": len(dropped)}


# -------------------------------------------------------------- records

def start_date(year: int, month, day) -> tuple[str, str | None]:
    """
    (startDate, original date when it had to be changed). DELTA rejects
    invalid dates, so the safe date keeps what is valid: a month outside
    1-12 leaves the year only, a day the month doesn't have leaves year-month.
    """
    y = str(year).zfill(4)
    if not month:
        return y, None
    ym = f"{y}-{str(month).zfill(2)}"
    full = f"{ym}-{str(day).zfill(2)}" if day else ym
    if not 1 <= month <= 12:
        return y, full
    if not day:
        return ym, None
    if not 1 <= day <= calendar.monthrange(year, month)[1]:
        return ym, full
    return full, None


HUMAN_DIMS = ["sex", "age", "disability", "globalPovertyLine", "nationalPovertyLine"]
HUMAN_COLUMNS = {"Affected": HUMAN_DIMS + ["direct", "indirect"], "Deaths": HUMAN_DIMS + ["deaths"],
                 "Injured": HUMAN_DIMS + ["injured"], "Missing": HUMAN_DIMS + ["asOf", "missing"],
                 "Displaced": HUMAN_DIMS + ["assisted", "timing", "duration", "asOf", "displaced"]}
# base human effect ids: <code>_<group>
HUMAN_GROUPS = {"tot": [None] * 5, "male": ["m", None, None, None, None], "female": ["f", None, None, None, None],
                "adults": [None, "15-64", None, None, None], "children": [None, "0-14", None, None, None],
                "elder": [None, "65+", None, None, None], "disabled": [None, None, "others", None, None],
                "poor": [None, None, None, None, "below"]}


def human_tables(rows: list[dict], descriptions: dict[str, str]) -> dict[str, list]:
    """DELTA human-effect tables: {table: [columns, row, ...]} (DIX_4 getDTSHuman)."""
    tables: dict[str, list] = {}
    for h in rows:
        if not h.get("value") or h["value"] <= 0:
            continue
        t = h["type"]
        if t in ("directaffected", "indirectaffected"):
            table, col = "Affected", "direct" if t == "directaffected" else "indirect"
        elif t in ("deaths", "injured", "missing", "displaced"):
            table, col = t.capitalize(), t
        else:
            continue  # otherhuman has no DELTA table
        hid = h["humaneff_id"]
        if "=" in hid:  # region-defined effect: disaggregation from its text
            values = human_dims(f"{h.get('name') or ''} {descriptions.get(hid) or ''} {hid.split('=', 1)[1].replace('_', ' ')}".lower())
        else:
            parts = hid.split("_")
            values = HUMAN_GROUPS["tot"] if table == "Displaced" else HUMAN_GROUPS.get(parts[1]) if len(parts) == 2 else None
        if values is None:
            continue
        cols = HUMAN_COLUMNS[table]
        tables.setdefault(table, [cols])
        row = list(values) + [None] * (len(cols) - len(HUMAN_DIMS))
        row[cols.index(col)] = to_int(h["value"])
        tables[table].append(row)
    return tables


def _pending(reg: str) -> list[dict]:
    """Published records of the region not in DELTA yet, or whose sub-items are not all there; oldest first."""
    sent, incomplete = store.delta_ids(reg, "record"), store.delta_ids(reg, "incomplete")
    rows = [r for r in dix.published_records(reg) if r["rec_uuid"] not in sent or r["rec_uuid"] in incomplete]
    return sorted(rows, key=lambda r: (str(r["event_date"]), r["serial"]))


def upload_records(region: dict, run_id: str | None = None, client: httpx.Client | None = None,
                   limit: int | None = None) -> dict:
    reg, api = region["region_id"], _delta(region, client)
    hips = Hips()
    catalog = dix.effects_catalog(reg)
    ctx = {
        "sectors": {s["id"]: s for s in catalog["sectors"]},
        "asset_sector": {a["id"]: a["sector_id"] for a in catalog["assets"]},
        "descriptions": {h["id"]: h["description"] for h in catalog["human_effects"]},
        "asset_delta": store.delta_ids(reg, "asset"),
        "known": {k: store.delta_ids(reg, k) for k in ("record", "sector_record", "damage", "disruption", "human")},
    }
    division_delta = store.delta_ids(reg, "division")
    places: dict[str, dict] = {}
    report = rp.new_report(reg)
    connection_failures = 0
    for item in _pending(reg):
        if limit is not None and report["total"] >= limit:
            break
        rec = dix.get_record(item["rec_uuid"])
        if rec is None:  # deleted in DIX since the list was read
            continue
        diid = rec["rec_uuid"]
        hazard = next((g for g in rec["groupsrecord"] if g["grp_id"] in hips.by_id), None)
        place = rec["georecord"][0] if rec["georecord"] else None
        if not hazard or not place:
            rp.skipped(report, diid, rec["serial"], "no HIPs hazard" if not hazard else "no place")
            continue
        report["total"] += 1
        rp.year(report, str(rec["year"]).zfill(4))
        body, original = _record_payload(reg, rec, hazard, place, hips, places, division_delta)
        log_lines: list[str] = []
        try:
            dtsid = _send_record(api, reg, rec, body, ctx, log_lines)
            missing = _send_children(api, reg, rec, dtsid, ctx, report, log_lines)
            connection_failures = 0
        except Rejected as e:
            rp.failure(report, diid, rec["serial"], str(e))
            store.log_transfer(run_id, reg, diid, "\n".join(log_lines + [str(e)]))
            continue
        except (httpx.ConnectError, httpx.ConnectTimeout) as e:
            connection_failures += 1
            rp.failure(report, diid, rec["serial"], f"Connection error: {e}")
            store.log_transfer(run_id, reg, diid, "\n".join(log_lines + [f"Connection error: {e}"]))
            if connection_failures >= MAX_CONNECTION_FAILURES:
                log.error("[%s] DELTA unreachable (%s connection failures in a row) - upload stopped", reg,
                          connection_failures)
                report["stopped"] = f"DELTA unreachable after {connection_failures} connection failures in a row"
                break
            continue
        except httpx.HTTPError as e:
            # e.g. a read timeout: what DELTA accepted before is recorded, the rest goes in the next run
            rp.failure(report, diid, rec["serial"], f"Request error: {e}")
            store.log_transfer(run_id, reg, diid, "\n".join(log_lines + [f"Request error: {e}"]))
            continue
        if missing:
            log_lines.append(f"{missing} sub-item(s) not accepted: they are sent again in the next run")
        else:
            store.forget_delta_id(reg, "incomplete", diid)
        store.log_transfer(run_id, reg, diid, "\n".join(log_lines))
        if original:
            rp.safe_date(report, diid, rec["serial"], original, body["startDate"], extid=dtsid)
        rp.success(report)
    path = rp.write(report)
    return {"report": report, "path": str(path)}


def _record_payload(reg, rec, hazard, place, hips: Hips, places: dict, division_delta: dict):
    rec_hips = hips.ancestors(hazard["grp_id"])
    date, original = start_date(rec["year"], rec["month"], rec["day"])
    unit = _unit(place["geogra_id"], places)
    while unit and str(unit.get("code")).strip() not in division_delta and unit.get("parent_id"):
        unit = _unit(unit["parent_id"], places)  # a unit DELTA lacks (no boundary): its nearest ancestor DELTA has
    body = {
        "approvalStatus": rec["status"],
        "hipTypeId": rec_hips.get(1, {}).get("extid"),
        "hipClusterId": rec_hips.get(2, {}).get("extid"),
        "hipHazardId": rec_hips.get(3, {}).get("extid"),
        "startDate": date,
        "endDate": None,
        "primaryDataSource": rec["sources"],
        "validatedBy": rec["card_userdate"],
        "originatorRecorderInst": f"{reg} DesInventar Database",
        "locationDesc": place["location"],
        "legacyData": {"SERIAL": rec["serial"], "DIID": rec["rec_uuid"]},
        "apiImportId": rec["rec_uuid"],
    }
    division = division_delta.get(str(unit.get("code")).strip())  # national_id is exported stripped
    if division:
        body["spatialFootprint"] = [{"id": "", "title": unit.get("label"), "division_id": division,
                                     "map_option": "Geographic level"}]
    if original:
        body["legacyData"]["ORIGINAL_DATE"] = original
    return body, original


def _unit(geo_id: str, places: dict) -> dict:
    if geo_id not in places:
        places[geo_id] = dix.get_unit(geo_id) or {}
    return places[geo_id]


class Rejected(Exception):
    """DELTA answered and refused the record."""


def _send_record(api: peers.Delta, reg, rec, body, ctx, log_lines) -> str:
    """The record's DELTA id: the one kept here (incomplete record), else the record is upserted once."""
    diid = rec["rec_uuid"]
    dtsid = ctx["known"]["record"].get(diid)
    if dtsid:
        log_lines.append(f"RECORD (ID: {dtsid}) already in DELTA: sending its missing sub-items")
        return dtsid
    r = api.post("disaster-record/upsert", [body], timeout=10)
    try:
        res = r.json()["res"]
    except (ValueError, KeyError, TypeError):
        raise Rejected(f"API error: Status {r.status_code} {r.text[:200]}")
    if r.status_code not in (200, 201) or not res or not res[0].get("ok"):
        raise Rejected(f"API rejected record: {r.text[:300]}")
    dtsid = str(res[0]["id"])
    store.record_sent(reg, diid, dtsid)
    ctx["known"]["record"][diid] = dtsid
    log_lines.append(f"RECORD (ID: {dtsid}) added successfully!")
    return dtsid


def _add(api, reg, ctx, kind: str, local_id: str, action: str, body, what: str, report, diid, log_lines) -> bool:
    """One sub-item, unless DELTA already has it; its DELTA id is kept as soon as DELTA accepts it."""
    if local_id in ctx["known"][kind]:
        return True
    r = api.post(action, body)
    if _ok(r):
        res = r.json().get("res")
        delta_id = str(res[0]["id"]) if res else "saved"
        store.set_delta_id(reg, kind, local_id, delta_id)
        ctx["known"][kind][local_id] = delta_id
        log_lines.append(f"__{what} added")
        return True
    log_lines.append(f"__Error adding {what}: Status {r.status_code} {r.text[:200]}")
    rp.warning(report, diid, f"{what} error: Status {r.status_code}")
    return False


def _send_children(api, reg, rec, dtsid, ctx, report, log_lines) -> int:
    """Sends the sub-items DELTA doesn't have yet; returns how many were not accepted."""
    diid, sectors, asset_sector = rec["rec_uuid"], ctx["sectors"], ctx["asset_sector"]
    missing = 0
    # sector relations: damage and disruption totals per sector (DELTA sector ids)
    per_sector: dict[str, dict] = {}
    for d in rec["damages"]:
        sid = asset_sector.get(d["asset_id"])
        if sid in sectors:
            s = per_sector.setdefault(sid, {"dmg": 0, "drp": 0})
            s["dmg"] += sum(to_int(d.get(k) or 0) for k in ("total", "damaged", "destroyed"))
    for x in rec["disruptions"]:
        if x["sector_id"] in sectors:
            per_sector.setdefault(x["sector_id"], {"dmg": 0, "drp": 0})["drp"] += to_int(x.get("disruptnum") or 0)
    if not per_sector:
        log_lines.append(f"__No damages or disruptions reported for RecordID {dtsid}")
    related = set()
    for sid, s in per_sector.items():
        ext = sectors[sid]["extid"]
        body = [{"disasterRecordId": dtsid, "sectorId": ext, "withDamage": s["dmg"] > 0, "withDisruption": s["drp"] > 0}]
        if _add(api, reg, ctx, "sector_record", f"{diid}|{sid}", "sector-disaster-record-relation/add", body,
                f"Sector relation (SectorID {ext})", report, diid, log_lines):
            related.add(sid)
        else:
            missing += 1
    # damages and disruptions need their sector relation; without it they wait for the next run
    seen = set()
    for d in rec["damages"]:
        delta_asset = ctx["asset_delta"].get(d["asset_id"])
        sid = asset_sector.get(d["asset_id"])
        if not delta_asset or sid not in per_sector or delta_asset in seen:
            continue
        seen.add(delta_asset)
        if sid not in related:
            missing += 1
            continue
        total = to_int(d.get("total") or 0)
        body = {"recordId": dtsid, "sectorId": sectors[sid]["extid"], "assetId": delta_asset, "unit": "number_count",
                "totalDamageAmount": total, "tdDamageAmount": to_int(d.get("destroyed") or 0),
                "pdDamageAmount": to_int(d.get("damaged") or 0)}
        if total > 0:
            body["totalDamageAmountOverride"] = True
        missing += not _add(api, reg, ctx, "damage", f"{diid}|{d['asset_id']}", "damage/add", [body],
                            f"Damages (AssetID {delta_asset})", report, diid, log_lines)
    for x in rec["disruptions"]:
        if x["sector_id"] not in per_sector:
            continue
        if x["sector_id"] not in related:
            missing += 1
            continue
        ext = sectors[x["sector_id"]]["extid"]
        body = [{"recordId": dtsid, "sectorId": ext, "durationDays": to_int(x["disruptnum"])}]
        missing += not _add(api, reg, ctx, "disruption", f"{diid}|{x['sector_id']}", "disruption/add", body,
                            f"Disruption (SectorID {ext})", report, diid, log_lines)
    for table, rows in human_tables(rec["human"], ctx["descriptions"]).items():
        new_rows = {f"_temp{i}": row for i, row in enumerate(rows[1:], start=1)}
        body = {"table": table, "columns": rows[0], "data": {"updates": [], "deletes": [], "newRows": new_rows}}
        missing += not _add(api, reg, ctx, "human", f"{diid}|{table}", f"human-effects/save?recordId={dtsid}", body,
                            f"Human values (table {table})", report, diid, log_lines)
    return missing


# ----------------------------------------------------------- delete / sync

def resend_records(region: dict, client: httpx.Client | None = None) -> dict:
    """
    Upserts again the records DIX_ETL uploaded (DELTA matches apiImportId, so each is updated in place): their
    place, footprint, date and status follow DIX after a geography upload or a move. Sub-items are not sent.
    """
    reg, api = region["region_id"], _delta(region, client)
    hips, places, division_delta = Hips(), {}, store.delta_ids(reg, "division")
    updated, failed = 0, []
    for diid, dtsid in store.delta_ids(reg, "record").items():
        rec = dix.get_record(diid)
        hazard = next((g for g in rec["groupsrecord"] if g["grp_id"] in hips.by_id), None) if rec else None
        place = rec["georecord"][0] if rec and rec["georecord"] else None
        if not hazard or not place:
            failed.append((diid, "deleted in DIX, no HIPs hazard or no place"))
            continue
        body, _ = _record_payload(reg, rec, hazard, place, hips, places, division_delta)
        r = api.post("disaster-record/upsert", [body], timeout=10)
        try:
            res = r.json()["res"][0]
            ok = r.status_code in (200, 201) and res.get("ok") and str(res["id"]) == dtsid
        except (ValueError, KeyError, IndexError, TypeError):
            ok, res = False, r.text[:200]
        if ok:
            updated += 1
        else:
            failed.append((diid, str(res)[:200]))
            log.warning("[%s] record %s (DELTA %s) not updated: HTTP %s %s", reg, diid, dtsid, r.status_code, str(res)[:200])
    return {"updated": updated, "failed": len(failed), "failures": failed[:20]}


def delete_records(region: dict, client: httpx.Client | None = None) -> dict:
    """
    Deletes in DELTA only the records DIX_ETL uploaded for the region (the
    ids kept in etl.delta_ids); records entered in DELTA by other means are
    never touched. A record DELTA no longer has (404) is just forgotten.
    """
    reg, api = region["region_id"], _delta(region, client)
    deleted = gone = failed = 0
    for local_id, dtsid in store.delta_ids(reg, "record").items():
        r = api.delete(f"disaster-record/delete/{dtsid}")
        if r.status_code in (200, 201, 204, 404):
            store.forget_delta_record(reg, dtsid)
            gone += r.status_code == 404
            deleted += r.status_code != 404
        else:
            failed += 1
            log.warning("[%s] DELTA record %s (%s) not deleted: HTTP %s %s", reg, dtsid, local_id, r.status_code,
                        r.text[:200])
    return {"deleted": deleted, "already_gone": gone, "failed": failed}


def sync_records(region: dict, client: httpx.Client | None = None) -> dict:
    """What DELTA has for the region compared with the DELTA ids kept here."""
    reg, api = region["region_id"], _delta(region, client)
    out = {}
    for kind, action in (("record", "disaster-record/list?page="), ("sector_record", "sector-disaster-record-relation/list?page="),
                         ("damage", "damage/list?page="), ("disruption", "disruption/list?page=")):
        remote = {str(i["id"]) for i in api.pages(action)}
        local = set(store.delta_ids(reg, kind).values())
        out[kind] = {"in_delta": len(remote), "known_here": len(local), "only_in_delta": len(remote - local),
                     "missing_in_delta": len(local - remote)}
    out["incomplete_records"] = len(store.delta_ids(reg, "incomplete"))
    return out
