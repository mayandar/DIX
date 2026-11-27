# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: `dix-ref-chirps` - imports CHIRPS v3 rainfall (UCSB Climate
# Hazards Center, data.chc.ucsb.edu, no key) per pentad and admin unit.
# CHIRPS v3 is a 0.05 degree (~5.5 km) grid of rainfall in mm, 1981 to near
# real time, blending satellite estimates with station data (IDEAM stations for
# Colombia); pentads are the 1-5, 6-10, 11-15, 16-20, 21-25 and 26-end days of
# each month (72 a year). CHIRPS daily values are pentads split by ERA5 / IMERG,
# so pentads are the product's native step.
# Values are computed for the region's most detailed units (units with a
# boundary and no child with a boundary: municipalities in Colombia) as the
# mean of the cells whose centre falls inside the unit; a unit with no cell
# centre inside takes the cell under a point inside it. Upper levels are read
# by combining these (area-weighted average in queries.periods / unweighted
# 'average' in ref_items).
#   chirps_precip_pentad   ref.ref_series: mm per unit and pentad
# and per complete year, in ref.ref_items:
#   chirps_precip_annual   total mm
#   chirps_pentad_max      mm of the wettest pentad
#   chirps_precip_anomaly  total as % of the base years' mean (default 1991-2020)
#   chirps_wet_pentads     pentads above the base years' 90th percentile of that pentad
#   chirps_dry_pentads     pentads below the base years' 10th percentile of that pentad
# The last three need every base year imported; until then they are skipped.
# Grids are downloaded to a cache and deleted once summed unless --keep-files.
# Fetching and gridding are SQL-free; reads and writes go through queries.py.

import argparse
import calendar
import datetime
import json
import logging
import sys
import time
from pathlib import Path

# worldpop points PROJ at rasterio's bundled database; it must be imported before rasterio
from dix_ref import worldpop

PROJ_READY = worldpop is not None

import numpy as np
import rasterio
from dix_common import db
from rasterio.features import bounds as shape_bounds
from rasterio.features import rasterize
from rasterio.windows import from_bounds

from dix_ref import queries as q
from dix_ref.config import settings

log = logging.getLogger("dix_ref.chirps")

SERIES_REF = "chirps_precip_pentad"
PENTADS_PER_YEAR = 72
# CHIRPS v3 Latin America subset (Mexico to South America), smaller files than the global grid
LATAM = (-120.0, -60.0, -34.0, 35.0)
RETRY_ROUNDS = 3  # sequential retries of pentads the parallel downloads missed (CHC answers 429 when busy)
WET, DRY = 0.9, 0.1  # percentiles of the same calendar pentad in the base years
SOURCE = ("Climate Hazards Center, UC Santa Barbara: CHIRPS v3.0 final pentads (Funk et al. 2026, "
          "Scientific Data 13, 718, doi:10.1038/s41597-026-07096-4)")
CITATION = SOURCE + ", mean of the 0.05 degree cells per DIX admin unit (retrieved {date})"
SERIES_BODY = {
    "name": "Rainfall per pentad (CHIRPS v3, mm)",
    "description": "Mean rainfall in mm over each admin unit in each pentad (days 1-5, 6-10, 11-15, 16-20, 21-25 "
                   "and 26 to the end of the month), from CHIRPS v3 (satellite and stations, 0.05 degree). "
                   "Values per period are in ref_series; computed for the most detailed units, upper levels "
                   "are their area-weighted average",
    "reftype": "geographic", "metric": "number", "aggre_function": "average", "disagg_function": "none",
    "update_frequency": "pentad", "status": "active", "parent_id": None,
}
# (ref_id, name, description, metric, needs base years)
YEARLY = [
    ("chirps_precip_annual", "Annual rainfall (CHIRPS v3, mm)",
     "Total rainfall in mm over each admin unit in the year, sum of its 72 CHIRPS v3 pentads", "number", False),
    ("chirps_pentad_max", "Wettest pentad of the year (CHIRPS v3, mm)",
     "Rainfall in mm of the year's wettest pentad (5 days) over each admin unit, CHIRPS v3", "number", False),
    ("chirps_precip_anomaly", "Annual rainfall as % of normal (CHIRPS v3)",
     ("The year's total rainfall as a percentage of the unit's mean yearly total in the base years "
     "({b0}-{b1}), CHIRPS v3; 100 = normal"), "percentage", True),
    ("chirps_wet_pentads", "Very wet pentads in the year (CHIRPS v3)",
     ("Pentads of the year wetter than the unit's 90th percentile of the same pentad in {b0}-{b1} "
     "(about 7 in a normal year), CHIRPS v3"), "number", True),
    ("chirps_dry_pentads", "Very dry pentads in the year (CHIRPS v3)",
     ("Pentads of the year drier than the unit's 10th percentile of the same pentad in {b0}-{b1} "
     "(about 7 in a normal year where it rains; 0 where the pentad is usually dry), CHIRPS v3"), "number", True),
]


def pentads(year: int) -> list[tuple[datetime.date, int, str]]:
    """(first day, days, CHIRPS file stem 'YYYY.MM.P') of a year's 72 pentads."""
    out = []
    for m in range(1, 13):
        last = calendar.monthrange(year, m)[1]
        for p in range(1, 7):
            first = 5 * (p - 1) + 1
            out.append((datetime.date(year, m, first), (last if p == 6 else first + 4) - first + 1,
                        f"{year}.{m:02d}.{p}"))
    return out


def leaves(units: list[dict]) -> list[dict]:
    """The most detailed units: those with no descendant among the units (guuid prefixes)."""
    parents = {u["geo_id"][:n] for u in units for n in range(5, len(u["geo_id"]), 5)}
    return [u for u in units if u["geo_id"] not in parents]


class Zones:
    """Units rasterised once on the grid window covering them; mean of the valid cells per unit."""

    def __init__(self, units: list[dict]):
        self.units = units
        self.shapes = [json.loads(u["geojson"]) for u in units]
        b = np.array([shape_bounds(s) for s in self.shapes])
        self.bounds = (b[:, 0].min() - 0.1, b[:, 1].min() - 0.1, b[:, 2].max() + 0.1, b[:, 3].max() + 0.1)
        self._key = self._labels = None

    def means(self, path: Path) -> dict[str, float]:
        with rasterio.open(path) as src:
            win = from_bounds(*self.bounds, src.transform).round_offsets().round_lengths()
            grid = src.read(1, window=win, boundless=True, fill_value=-9999).astype("float64")
            transform = src.window_transform(win)
            nodata = src.nodata
        valid = np.isfinite(grid) & (grid >= 0)
        if nodata is not None:
            valid &= grid != nodata
        key = (tuple(transform)[:6], grid.shape)
        if key != self._key:
            self._labels = rasterize(((s, i + 1) for i, s in enumerate(self.shapes)), out_shape=grid.shape,
                                     transform=transform, fill=0, dtype="int32").ravel()
            self._key = key
        n = len(self.units) + 1
        sums = np.bincount(self._labels, weights=np.where(valid, grid, 0).ravel(), minlength=n)
        cells = np.bincount(self._labels, weights=valid.ravel().astype("float64"), minlength=n)
        out = {}
        for i, u in enumerate(self.units, start=1):
            if cells[i]:
                out[u["geo_id"]] = float(sums[i] / cells[i])
                continue
            row, col = rasterio.transform.rowcol(transform, u["x"], u["y"])  # smaller than a cell
            if 0 <= row < grid.shape[0] and 0 <= col < grid.shape[1] and valid[row, col]:
                out[u["geo_id"]] = float(grid[row, col])
        return out


def domain_of(zones: Zones) -> str:
    x0, y0, x1, y1 = zones.bounds
    return "latam" if x0 >= LATAM[0] and y0 >= LATAM[1] and x1 <= LATAM[2] and y1 <= LATAM[3] else "global"


def import_year(iso3: str, year: int, zones: Zones, a) -> dict:
    """Downloads and averages one year's pentads, then replaces them in ref_series."""
    jobs = []
    for first, days, stem in pentads(year):
        if first > datetime.date.today() - datetime.timedelta(days=days):
            continue
        url = f"{settings.chirps_url}/{a.domain}/tifs/chirps-v3.0.{stem}.tif"
        jobs.append((first, days, url, a.cache / a.domain / str(year) / Path(url).name))
    try:
        worldpop.fetch_many([(url, path) for _, _, url, path in jobs], a.refresh, a.workers)
    except Exception as e:  # noqa: BLE001 - rate limits (429), or recent pentads not final yet: keep the files that came
        log.warning("%s %s: some pentads not downloaded (%s)", iso3, year, str(e)[:120])
    for attempt in range(1, RETRY_ROUNDS + 1):  # then the missing ones one at a time, after a pause
        left = [(url, path) for _, _, url, path in jobs if not path.exists()]
        if not left:
            break
        time.sleep(60 * attempt)
        for url, path in left:
            try:
                worldpop.fetch(url, path, a.refresh)
            except Exception as e:  # noqa: BLE001 - logged, retried or skipped
                status = getattr(getattr(e, "response", None), "status_code", None)
                log.warning("%s %s: %s still missing (%s)", iso3, year, Path(url).name, status or str(e)[:80])
                if status == 404:  # not published (yet): no point retrying
                    jobs = [j for j in jobs if j[2] != url]
    rows, missing = [], []
    for first, days, url, path in jobs:
        if not path.exists():
            missing.append(first.isoformat())
            continue
        rows += [{"geo_id": g, "date_ini": first, "days": days, "value": round(v, 2)}
                 for g, v in zones.means(path).items()]
        if not a.keep_files:
            path.unlink(missing_ok=True)
    geo_ids = [u["geo_id"] for u in zones.units]
    if rows and not a.dry_run:
        q.replace_series(SERIES_REF, rows, geo_ids, datetime.date(year, 1, 1), datetime.date(year, 12, 31))
    got = {r["geo_id"] for r in rows}
    return {"pentads": len(jobs) - len(missing), "missing": missing[:6], "values": len(rows),
            "units_without_value": sorted(set(geo_ids) - got)}


def yearly(geo_ids: list[str], years: list[int], a) -> dict:
    """Yearly indicators of complete years in ref_items; base-dependent ones only with a complete base."""
    complete = set(q.series_complete_years(SERIES_REF, geo_ids, PENTADS_PER_YEAR))
    out: dict = {}
    by_ref: dict[str, list[dict]] = {r[0]: [] for r in YEARLY}
    for year in years:
        if year not in complete:
            out[year] = "incomplete year: no yearly indicators"
            continue
        stats = q.series_year_stats(SERIES_REF, geo_ids, year, a.base_from, a.base_to, DRY, WET)
        nb = a.base_to - a.base_from + 1
        item = {"year_ini": year, "year_end": None, "months": None, "categories": None}
        for s in stats:
            based = s["base_complete"] and s["base_years"] == nb
            values = {"chirps_precip_annual": round(s["total"], 1), "chirps_pentad_max": round(s["highest"], 1)}
            if based:
                values |= {"chirps_precip_anomaly": round(100 * s["total"] / s["base_mean"], 1) if s["base_mean"] else None,
                           "chirps_wet_pentads": s["above"], "chirps_dry_pentads": s["below"]}
            for ref_id, v in values.items():
                if v is not None:
                    by_ref[ref_id].append({**item, "geo_id": s["geo_id"], "value": v})
        based = sum(1 for s in stats if s["base_complete"] and s["base_years"] == nb)
        out[year] = {"units": len(stats), "with_base": based}
    today = datetime.date.today().isoformat()
    for ref_id, name, description, metric, _ in YEARLY:
        if not by_ref[ref_id] or a.dry_run:
            continue
        q.upsert_reference(ref_id, {
            "name": name, "description": description.format(b0=a.base_from, b1=a.base_to), "reftype": "geographic",
            "metric": metric, "aggre_function": "average", "disagg_function": "none", "update_frequency": "yearly",
            "status": "active", "parent_id": None if ref_id == "chirps_precip_annual" else "chirps_precip_annual",
            "citation": CITATION.format(date=today)})
        q.set_reference_source(ref_id, {"source": "chirps", "url": settings.chirps_url, "retrieved": today,
                                        "from": SERIES_REF}, {"base_years": [a.base_from, a.base_to]})
        q.merge_items(ref_id, by_ref[ref_id])
    return {"years": out, "items": {k: len(v) for k, v in by_ref.items()}}


def run(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(prog="dix-ref-chirps",
                                description="Import CHIRPS v3 rainfall per pentad and admin unit as references")
    p.add_argument("-c", "--countries", required=True, help="comma-separated DIX region ids (ISO3), e.g. COL")
    p.add_argument("--from", dest="year_from", type=int, required=True, help="first year (1981 on)")
    p.add_argument("--to", dest="year_to", type=int, help="last year (default: --from)")
    p.add_argument("--base", default="1991-2020", help="base years for anomalies and percentiles")
    p.add_argument("--domain", choices=["auto", "latam", "global"], default="auto",
                   help="CHIRPS grid: latam subset (3.6 MB a pentad) when the region fits, else global (20 MB)")
    p.add_argument("--cache", type=Path, default=Path(".cache/chirps"), help="download directory")
    p.add_argument("--refresh", action="store_true", help="download again even when cached")
    p.add_argument("--keep-files", action="store_true", help="keep the grids after averaging")
    p.add_argument("--workers", type=int, default=3, help="parallel downloads (default 3; more get 429 from CHC)")
    p.add_argument("--yearly-only", action="store_true",
                   help="recompute the yearly indicators from the stored pentads (e.g. once the base years are in)")
    p.add_argument("--dry-run", action="store_true", help="download and average, write nothing")
    a = p.parse_args(argv)
    a.base_from, a.base_to = (int(x) for x in a.base.split("-"))
    years = list(range(a.year_from, (a.year_to or a.year_from) + 1))
    logging.basicConfig(level=settings.log_level.upper(), format="%(asctime)s %(message)s", stream=sys.stdout)
    logging.getLogger("httpx").setLevel(logging.WARNING)
    db.init_pool(settings.conninfo, 1, 4, "dix-ref-chirps")
    report: dict = {}
    try:
        if not a.dry_run:
            q.upsert_reference(SERIES_REF, SERIES_BODY | {"citation": CITATION.format(date=datetime.date.today())})
        for iso3 in [c.strip().upper() for c in a.countries.split(",") if c.strip()]:
            units = leaves(q.region_unit_shapes(iso3, list(range(10))))
            if not units:
                report[iso3] = {"error": "no DIX admin units with a boundary"}
                continue
            zones = Zones(units)
            geo_ids = [u["geo_id"] for u in units]
            if a.domain == "auto":
                a.domain = domain_of(zones)
            report[iso3] = {"units": len(units), "levels": sorted({u["level"] for u in units}), "domain": a.domain}
            log.info("%s: %s most detailed units, %s grid", iso3, len(units), a.domain)
            if not a.yearly_only:
                for year in years:
                    report[iso3][year] = import_year(iso3, year, zones, a)
                    log.info("%s %s: %s pentads, %s values", iso3, year, report[iso3][year]["pentads"],
                             report[iso3][year]["values"])
            if not a.dry_run:
                touched_base = any(a.base_from <= y <= a.base_to for y in years)
                stored = q.series_complete_years(SERIES_REF, geo_ids, PENTADS_PER_YEAR) if touched_base else years
                report[iso3]["yearly"] = yearly(geo_ids, sorted(set(stored) | set(years)), a)
        if not a.dry_run:
            ref = q.get_reference(SERIES_REF) or {}
            files = {"source": "chirps", "url": settings.chirps_url, "product": "CHIRPS v3.0 final pentads",
                     "retrieved": datetime.date.today().isoformat()}
            q.set_reference_source(SERIES_REF, files, {"base_years": [a.base_from, a.base_to], "time_aggregation": "sum"})
            report["series_coverage"] = ref.get("series_coverage")
        print(json.dumps(report, indent=1, ensure_ascii=False, default=str))
    finally:
        db.close_pool()
