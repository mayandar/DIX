# Copyright UNDRR 2026. Delta importation middleware. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Datacards -> DIX records (DIX_4 ETL insertDIXRecord), each
# validated and written to schema dmg in one transaction (dix.put_record).
# DesInventar is imported once: from
# then on DIX is where records are collected (and sent to DTS/DELTA), so a
# card whose record already exists in DIX is never sent again (DIX edits are
# never overwritten) and a region whose import finished cannot be imported
# again; an interrupted import resumes with the cards still missing. Names
# and texts are kept as the source has them; counts are rounded to integers.
# A card no HIPs rule matches gets the Societal type. Human effects are
# stored only when a value or presence is reported. Ends by refreshing
# dmg.record_impacts.

import hashlib
import json
import logging
import math
from collections import Counter
from concurrent.futures import ThreadPoolExecutor

from dix_etl import dix, peers
from dix_etl.config import settings
from dix_etl.effects import region_links
from dix_etl.geography import Places, shared_database
from dix_etl.hazards import Hips, grp_info

log = logging.getLogger("dix_etl")


class AlreadyImported(Exception):
    """The region's DesInventar import finished before: DIX is now the system of record."""


def card_version(card: dict) -> str:
    """MD5 of the card as the DesInventar API sends it (same as DIX_4's card_version)."""
    return hashlib.md5(json.dumps(card).encode()).hexdigest()


def to_int(value) -> int | None:
    """A count rounded to the nearest integer (halves away from zero); None stays None."""
    if value is None:
        return None
    return int(math.copysign(math.floor(abs(value) + 0.5), value))


def _num(value) -> float | None:
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def _first(card: dict, names: list[str]):
    """Value of the first of a code list present in the card."""
    return next((card[n] for n in names if n in card), None)


def _text(value) -> str:
    return "" if value is None else str(value)


def record_body(rec_id: str, card: dict, region_id: str, links: dict, hips: Hips, places: Places) -> dict:
    """One datacard as a DIX record with its children (the body dix.put_record takes)."""
    hip = hips.match(region_id, card.get("hzd_label") or "", card.get("hzd_event") or "", card.get("hzd_cause")) \
        or hips.societal
    geo = places.find(card.get("geo_cod0"), card.get("geo_cod1"), card.get("geo_cod2"))
    human = []
    for hid, c in links["humans"].items():
        qt = _num(_first(card, c["qt"]))
        present = any(card.get(n) is True for n in c["ql"])
        if (qt or 0) > 0 or present:
            human.append({"humaneff_id": hid, "value": to_int(qt), "withaffect": True})
    damages = []
    for aid, c in links["assets"].items():
        vals = {k: _num(_first(card, c[k])) for k in ("tot", "dst", "dmg", "eco")}
        vals = {k: v if v and v > 0 else None for k, v in vals.items()}
        if any(v is not None for v in vals.values()):
            damages.append({"asset_id": aid, "total": vals["tot"], "destroyed": vals["dst"],
                            "damaged": vals["dmg"], "economic": vals["eco"]})
    disruptions = [{"sector_id": sid, "disruptnum": to_int(_num(_first(card, c)) or 0)}
                   for sid, c in links["sectors"].items() if (_num(_first(card, c)) or 0) > 0]
    return {
        "reg_id": region_id,
        "serial": str(card.get("rec_serial") or ""),
        "year": int(card.get("eff_year") or 0),
        "month": to_int(_num(card.get("eff_month"))),
        "day": to_int(_num(card.get("eff_day"))),
        "duration": to_int(_num(card.get("hzd_eventduration"))),
        "sources": card.get("rec_sources"),
        "eff_econusd": _num(card.get("eff_lossesusd")),
        "eff_econlcu": _num(card.get("eff_losseslcu")),
        "eff_other": None if card.get("eff_others") is None else str(card.get("eff_others")),
        "eff_withother": card.get("eff_withothers") if isinstance(card.get("eff_withothers"), bool) else None,
        "card_version": card_version(card),
        # without any HIPs (not even the Societal type in the catalogue) the record is a draft
        "status": "published" if hip else "draft",
        "card_userdate": f"{card.get('rec_user')}|{card.get('rec_date')}",
        "comments": card.get("rec_comments"),
        "georecord": [{"geogra_id": geo, "location": f"place: {_text(card.get('geo_place'))}" if card.get("geo_place")
                       is not None else ""}] if geo else [],
        "groupsrecord": [{"grp_id": hip, "grp_info": grp_info(card.get("hzd_event"), card.get("hzd_cause"),
                                                       card.get("hzd_eventmagnitude"), card.get("hzd_label"))}] if hip else [],
        "human": human,
        "damages": damages,
        "disruptions": disruptions,
    }


def import_datacards(region: dict, max_pages: int | None = None, completed: dict | None = None,
                     force: bool = False) -> dict:
    """
    The region's datacards -> DIX records, once: only cards with no record in DIX
    are sent (with force, those too: their records are written again from DesInventar).
    `completed` is the region's finished import (store.completed_import), which refuses the run.
    """
    reg = region["region_id"]
    if completed:
        raise AlreadyImported(
            f"{reg} was imported from DesInventar on {completed['finished_at']:%Y-%m-%d} (run {completed['run_id']}); "
            "DIX is now where its records are collected - DesInventar is not imported again")
    country = (region.get("di_country") or reg).lower()
    links = region_links(reg)
    source = region.get("source")  # an extra DesInventar database of the region (etl.sources)
    hips, places = Hips(), Places(reg, source)
    own = not source and shared_database(reg, peers.di_get(f"geographylist?country={country}").get("geo") or {})
    existing = set() if force else dix.record_ids(reg)
    stats = Counter()
    errors: dict[str, list[str]] = {}

    def send(item):
        rec_id, card = item
        body = record_body(rec_id, card, reg, links, hips, places)
        if rec_id in existing:
            return "in_dix", None, body
        try:
            dix.put_record(rec_id, body, hips.by_id)
            return "sent", None, body
        except dix.DixError as e:
            detail = e.detail.get("errors") if isinstance(e.detail, dict) else e.detail
            return "failed", f"refused: {detail}", body

    page, total = "0", None
    with ThreadPoolExecutor(max_workers=settings.etl_workers) as pool:
        while page not in ("nonext", "None") and (max_pages is None or stats["pages"] < max_pages):
            data = peers.di_get(f"datacards?country={country}&page={page}")
            cards = data.get("datacards") or {}
            if not cards:
                break
            total = data.get("records", total)
            stats["pages"] += 1
            if own:  # shared database (Pacific): only this country's cards
                stats["other_countries"] += len(cards)
                cards = {k: c for k, c in cards.items() if str(c.get("geo_cod0")) == reg}
                stats["other_countries"] -= len(cards)
            for status, reason, body in pool.map(send, cards.items()):
                stats[status] += 1
                stats["cards"] += 1
                if status == "sent":
                    stats["societal_type"] += bool(body["groupsrecord"]) and body["groupsrecord"][0]["grp_id"] == hips.societal
                    stats["no_place"] += not body["georecord"]
                if reason:
                    errors.setdefault(reason, []).append(body["serial"])
            log.info("[%s] page %s: %s cards (%s sent, %s already in DIX, %s failed)", reg, page, len(cards),
                     stats["sent"], stats["in_dix"], stats["failed"])
            page = str(data.get("nextPage"))
    if max_pages is not None and page not in ("nonext", "None"):
        stats["partial"] = 1  # stopped by --max-pages: the import is not finished
    refreshed = dix.refresh_views() if stats["sent"] else None
    if source:
        stats["source"] = source["di_country"]  # the run belongs to that source (store.completed_import)
    return {"source_records": total, **dict(stats), "refreshed": bool(refreshed),
            "errors": {k: v[:50] for k, v in errors.items()}}
