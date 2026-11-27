# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: `dix-dmg-gdacs` - imports the hazardous events of GDACS (Global
# Disaster Alert and Coordination System, www.gdacs.org; earthquakes,
# tropical cyclones, floods, volcanoes, droughts, wildfires) into
# dmg.events, all years the API has, with each type mapped to its HIP and
# the DIX regions it touched. Footprints (the event's GDACS alert/intensity
# polygons, else its centre) are sent to Geography (PUT /regions/{reg}/
# hazevents, layer <REG>_haz) for events that touched a DIX region. List
# pages are cached in .cache/gdacs (the current and last year are always
# fetched again); events are upserted, so a run can be repeated or resumed.

import argparse
import datetime
import json
import logging
import sys
import time
from collections import defaultdict
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx
from dix_common import db

from dix_dmg import queries as q
from dix_dmg.config import settings

log = logging.getLogger("dix_dmg.gdacs")

# GDACS type -> (HIP, first year to ask for)
TYPES = {
    "EQ": ("hips210_78531", 1990),   # Earthquake
    "TC": ("hips210_78622", 2000),   # Tropical Cyclone
    "FL": ("hips210_94492", 1980),   # Flooding
    "VO": ("hips210_1069", 2000),    # Volcanic (cluster: GDACS does not say which volcanic hazard)
    "DR": ("hips210_78600", 2000),   # Drought
    "WF": ("hips210_78521", 2000),   # Wildfires
}
ALERTS = "Green;Orange;Red"
PAGE = 100


class Gdacs:
    """GDACS API client: polite (a pause between calls) and retried on timeouts and 429/5xx."""

    def __init__(self, base: str, pause: float = 0.25):
        self.base, self.pause = base.rstrip("/"), pause
        self.http = httpx.Client(timeout=httpx.Timeout(30, read=120), follow_redirects=True,
                                 headers={"User-Agent": "dix dix-dmg-gdacs (OSSO Foundation)"})

    def get(self, url: str, params: dict | None = None) -> dict | None:
        for attempt in range(5):
            try:
                r = self.http.get(url, params=params)
            except httpx.TransportError:
                time.sleep(2 ** attempt)
                continue
            time.sleep(self.pause)
            if r.status_code in (429, 500, 502, 503, 504):
                time.sleep(2 ** attempt * 2)
                continue
            if r.status_code == 404 or not r.content.strip():
                return None  # GDACS answers an empty body when nothing matches
            r.raise_for_status()
            return r.json()
        raise RuntimeError(f"GDACS did not answer {url} {params or ''}")

    def events(self, event_type: str, first: datetime.date, last: datetime.date) -> Iterator[dict]:
        """Every event of a type started in [first, last], page by page."""
        for page in range(1, 10_000):
            data = self.get(f"{self.base}/events/geteventlist/SEARCH",
                            {"eventlist": event_type, "fromDate": first.isoformat(), "toDate": last.isoformat(),
                             "alertlevel": ALERTS, "pagenumber": page})
            features = (data or {}).get("features") or []
            yield from features
            if len(features) < PAGE:
                return


def year_events(api: Gdacs, event_type: str, year: int, cache: Path, refresh: bool) -> list[dict]:
    """A year of events of one type, from the cache unless refreshed (the last two years always are)."""
    path = cache / "list" / f"{event_type}-{year}.json"
    recent = year >= datetime.date.today().year - 1
    if path.exists() and not refresh and not recent:
        return json.loads(path.read_text(encoding="utf-8"))
    last = min(datetime.date(year, 12, 31), datetime.date.today())
    features = list(api.events(event_type, datetime.date(year, 1, 1), last))
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(features), encoding="utf-8")
    return features


def _date(value: str | None) -> str | None:
    return f"{value}Z" if value and not value.endswith("Z") else value


def to_row(feature: dict, regions: set[str]) -> dict | None:
    """One GDACS list feature -> a dmg.events row (None for a feature without type or id)."""
    p = feature.get("properties") or {}
    t, eid = p.get("eventtype"), p.get("eventid")
    if t not in TYPES or eid in (None, ""):
        return None
    countries = [c.get("iso3") for c in (p.get("affectedcountries") or []) if c.get("iso3")]
    if p.get("iso3") and p["iso3"] not in countries:
        countries.insert(0, p["iso3"])
    sev = p.get("severitydata") or {}
    coords = (feature.get("geometry") or {}).get("coordinates") or [None, None]
    url = p.get("url") if isinstance(p.get("url"), dict) else {}
    return {
        "event_id": f"gdacs:{t}:{eid}", "source": "GDACS", "source_id": str(eid), "event_type": t,
        "hip_id": TYPES[t][0], "name": p.get("name") or p.get("eventname"), "description": p.get("htmldescription") or p.get("description"),
        "glide": p.get("glide") or None, "alert_level": p.get("alertlevel"), "alert_score": p.get("alertscore"),
        "severity": sev.get("severity"), "severity_unit": sev.get("severityunit") or None,
        "severity_text": (sev.get("severitytext") or "").strip() or None,
        "date_from": _date(p.get("fromdate")), "date_to": _date(p.get("todate")), "iso3": p.get("iso3") or None,
        "countries": countries, "regions": [c for c in countries if c in regions],
        "lon": coords[0] if isinstance(coords[0], (int, float)) else None,
        "lat": coords[1] if len(coords) > 1 and isinstance(coords[1], (int, float)) else None,
        "episode": str(p.get("episodeid")) if p.get("episodeid") is not None else None,
        "url": url.get("report"), "data": p,
    }


def _round(c, nd: int = 4):
    return [round(x, nd) for x in c] if c and isinstance(c[0], (int, float)) else [_round(x, nd) for x in c]


def footprint(fc: dict | None) -> dict | None:
    """
    The event's area from GDACS' geometry features: its polygons whose class starts with 'Poly_' (cyclone
    wind zones, earthquake intensities, flood and fire areas) as one MultiPolygon, without the 100 km
    circle when there are others; else the circle; else the centroid point. Coordinates to 4 decimals.
    """
    polys, circles, point = [], [], None
    for f in (fc or {}).get("features") or []:
        g = f.get("geometry") or {}
        cls = str((f.get("properties") or {}).get("Class") or "")
        if g.get("type") in ("Polygon", "MultiPolygon") and cls.startswith("Poly_"):
            (circles if cls == "Poly_Circle" else polys).append(g)
        elif g.get("type") == "Point" and point is None:
            point = g
    parts = polys or circles
    if parts:
        coords = []
        for g in parts:
            coords += [g["coordinates"]] if g["type"] == "Polygon" else g["coordinates"]
        return {"type": "MultiPolygon", "coordinates": _round(coords)}
    return {"type": "Point", "coordinates": _round(point["coordinates"][:2])} if point else None


def import_events(api: Gdacs, types: list[str], first: int | None, last: int, cache: Path, refresh: bool) -> dict:
    regions = q.dix_region_ids()
    out = {}
    for t in types:
        n = touching = 0
        for year in range(first or TYPES[t][1], last + 1):
            rows = [r for r in (to_row(f, regions) for f in year_events(api, t, year, cache, refresh)) if r]
            rows = list({r["event_id"]: r for r in rows}.values())  # an event listed twice keeps its last copy
            q.upsert_events(rows)
            n += len(rows)
            touching += sum(1 for r in rows if r["regions"])
            if rows:
                log.info("%s %s: %s events (%s in DIX regions)", t, year, len(rows), sum(1 for r in rows if r["regions"]))
        out[t] = {"events": n, "in_dix_regions": touching}
    return out


def import_footprints(api: Gdacs, types: list[str], alerts: list[str] | None, limit: int, batch: int = 25,
                      workers: int = 4) -> dict:
    """Fetches the footprint of each event touching a DIX region and sends it to Geography, per region."""
    geo = httpx.Client(base_url=settings.dmg_geo_url.rstrip("/"), timeout=httpx.Timeout(30, read=300),
                       headers={"Authorization": f"Bearer {settings.dmg_peer_token}"} if settings.dmg_peer_token else {})
    pending = q.events_without_footprint(types, alerts, limit)
    stats = defaultdict(int)
    by_region: dict[str, list[dict]] = defaultdict(list)
    done_ids: list[str] = []

    def flush(force: bool = False) -> None:
        for reg in list(by_region):
            if by_region[reg] and (force or len(by_region[reg]) >= batch):
                r = geo.put(f"/geo/v1/regions/{reg}/hazevents", json={"source": "GDACS", "features": by_region[reg]})
                if r.status_code >= 400:
                    log.warning("Geography refused %s footprints of %s: %s", len(by_region[reg]), reg, r.text[:200])
                    stats["geography_errors"] += len(by_region[reg])
                else:
                    stats["footprints_sent"] += len(by_region[reg])
                by_region[reg] = []
        if done_ids:
            q.set_footprint_status(done_ids, "done")
            done_ids.clear()

    def fetch(ev: dict):
        url = ev["geometry_url"] or (f"{api.base}/polygons/getgeometry?eventtype={ev['event_type']}"
                                     f"&eventid={ev['source_id']}&episodeid={ev['episode']}")
        try:
            return footprint(api.get(url)), None
        except Exception as e:  # noqa: BLE001 - one bad event does not stop the run
            return None, e

    # Geometries are fetched by a few threads (each pausing between calls); the writes stay in this thread.
    pool = ThreadPoolExecutor(max(1, workers))
    for i, (ev, (geom, err)) in enumerate(zip(pending, pool.map(fetch, pending)), 1):
        if err is not None:
            log.warning("%s: geometry not read (%s)", ev["event_id"], err)
            q.set_footprint_status([ev["event_id"]], "error")
            stats["errors"] += 1
            continue
        if geom is None:
            q.set_footprint_status([ev["event_id"]], "none")
            stats["without_geometry"] += 1
            continue
        stats[f"{geom['type']}"] += 1
        dates = " - ".join(d.date().isoformat() for d in (ev["date_from"], ev["date_to"]) if d)
        for reg in ev["regions"]:
            by_region[reg].append({"event_id": ev["event_id"], "type": ev["event_type"], "name": ev["name"],
                                   "alert": ev["alert_level"], "description": f"{ev['name']} ({dates})",
                                   "iso3": ev["iso3"], "geometry": geom})
        done_ids.append(ev["event_id"])
        if i % batch == 0:
            flush(force=True)  # every buffered footprint is sent before its events are marked done
        if i % 500 == 0:
            log.info("footprints: %s of %s events", i, len(pending))
    flush(force=True)
    pool.shutdown()
    return {"events": len(pending), **stats}


def run(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(prog="dix-dmg-gdacs", description="Import GDACS hazardous events (and footprints)")
    p.add_argument("-t", "--types", default=",".join(TYPES), help=f"GDACS types (default {','.join(TYPES)})")
    p.add_argument("--from", dest="first", type=int, help="first year (default: the earliest GDACS has per type)")
    p.add_argument("--to", dest="last", type=int, default=datetime.date.today().year)
    p.add_argument("--footprints", choices=("yes", "no", "only"), default="yes",
                   help="fetch footprints of events touching DIX regions (only: skip the event list)")
    p.add_argument("--alerts", help="footprints only for these alert levels, e.g. Orange,Red (default all)")
    p.add_argument("--limit", type=int, default=1_000_000, help="footprints: at most N events this run")
    p.add_argument("--workers", type=int, default=4, help="footprints: geometries fetched in parallel")
    p.add_argument("--cache", type=Path, default=Path(".cache/gdacs"))
    p.add_argument("--refresh", action="store_true", help="fetch every year again, ignoring the cache")
    a = p.parse_args(argv)
    types = [t.strip().upper() for t in a.types.split(",") if t.strip()]
    if bad := [t for t in types if t not in TYPES]:
        p.error(f"unknown types: {', '.join(bad)}")
    logging.basicConfig(level=settings.log_level.upper(), format="%(asctime)s %(message)s", stream=sys.stdout)
    logging.getLogger("httpx").setLevel(logging.WARNING)
    db.init_pool(settings.conninfo, 1, 4, "dix-dmg-gdacs")
    api = Gdacs(settings.gdacs_url)
    try:
        out = {}
        if a.footprints != "only":
            out["events"] = import_events(api, types, a.first, a.last, a.cache, a.refresh)
        if a.footprints != "no":
            alerts = [x.strip().capitalize() for x in a.alerts.split(",")] if a.alerts else None
            out["footprints"] = import_footprints(api, types, alerts, a.limit, workers=a.workers)
        print(json.dumps(out, indent=1, default=str))
    finally:
        db.close_pool()
