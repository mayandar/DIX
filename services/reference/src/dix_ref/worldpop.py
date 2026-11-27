# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: `dix-ref-worldpop` - imports WorldPop gridded population
# (University of Southampton, hub.worldpop.org, no key) as yearly references per
# admin unit, at every admin level with boundaries (country and subnational).
# WorldPop publishes GeoTIFFs per country and year (people per ~1 km cell,
# country totals adjusted to UN WPP); each DIX admin unit gets the sum of the
# cells whose centre falls inside it. A unit smaller than a cell (no centre
# inside) gets the cell under a point inside the unit, scaled by its share of
# the cell's area. Series:
#   r2025a  - 2015-2030 total, R2025A v1 constrained (worldpop_population)
#   gp2000  - 2000-2020 total, Global Project unconstrained (worldpop_population_2000);
#             a separate reference: methods differ and overlap in 2015-2020
#   agesex  - 2015-2030 by sex and age, R2025A v1 (same model as r2025a): male and
#             female (each with its 5-year age pyramid in `categories`), age groups
#             0-4, 0-14, 15-64, 65+, 80+ and women 15-49. 40 grids per country and
#             year (~95 MB), deleted once summed unless --keep-files.
# Values of the countries and years imported are replaced; others are kept.
# Fetching and gridding are SQL-free; reads and writes go through queries.py.

import argparse
import datetime
import importlib.util
import json
import logging
import os
import re
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

# rasterio ships its own PROJ database; a PROJ_LIB left by another install (PostGIS on Windows) is older
# and breaks coordinate system lookups, so the bundled one wins when present
_spec = importlib.util.find_spec("rasterio")
_proj = Path(_spec.origin).parent / "proj_data" if _spec and _spec.origin else None
if _proj and _proj.is_dir():
    os.environ.pop("PROJ_LIB", None)
    os.environ["PROJ_DATA"] = str(_proj)

import httpx
import numpy as np
import rasterio
from dix_common import db
from rasterio.features import rasterize

from dix_ref import queries as q
from dix_ref.config import settings

log = logging.getLogger("dix_ref.worldpop")

# series -> (WorldPop catalogue, alias)
SERIES = {
    "r2025a": ("pop", "G2_CN_POP_R25A_1km"),
    "gp2000": ("pop", "wpicuadj1km"),
    "agesex": ("age_structures", "G2_CN_Age_R25A_1km"),
}
TOTAL = "worldpop_population"
# WorldPop age groups by lower bound: 0 = under 1, 1 = 1-4, then 5-year groups up to 90+
AGES = [0, 1] + list(range(5, 95, 5))
RETRIES = 5  # per download, waiting 5, 10, 20, 40, 80 s
AGE_FILE = re.compile(r"_([mf])_(\d\d)_(\d{4})_", re.IGNORECASE)
# (ref_id, series, sexes, ages (lo, hi), name, description, reftype, parent)
REFERENCES = [
    (TOTAL, "r2025a", None, None, "Population by admin unit (WorldPop 2015-2030, 1 km)",
     ("People living in each admin unit, summed from WorldPop's 1 km grid (R2025A v1, constrained to settled "
     "areas, country totals adjusted to UN WPP); 2025-2030 are projections"), "exposure", None),
    ("worldpop_population_2000", "gp2000", None, None, "Population by admin unit (WorldPop 2000-2020, 1 km)",
     ("People living in each admin unit, summed from WorldPop's 1 km grid (Global Project 2000-2020, "
     "unconstrained, country totals adjusted to UN WPP 2019)"), "exposure", None),
    ("worldpop_population_male", "agesex", "m", (0, 90), "Male population by admin unit (WorldPop 2015-2030)",
     ("Males living in each admin unit (WorldPop R2025A v1, 1 km); categories hold the age pyramid "
     "(lower bound of each group: 0 = under 1, 1 = 1-4, then 5-year groups, 90 = 90+)"), "exposure", TOTAL),
    ("worldpop_population_female", "agesex", "f", (0, 90), "Female population by admin unit (WorldPop 2015-2030)",
     ("Females living in each admin unit (WorldPop R2025A v1, 1 km); categories hold the age pyramid "
     "(lower bound of each group: 0 = under 1, 1 = 1-4, then 5-year groups, 90 = 90+)"), "exposure", TOTAL),
    ("worldpop_population_0_4", "agesex", "mf", (0, 4), "Children 0-4 by admin unit (WorldPop 2015-2030)",
     "Children under 5 living in each admin unit (WorldPop R2025A v1, 1 km)", "vulnerability", TOTAL),
    ("worldpop_population_0_14", "agesex", "mf", (0, 14), "Children 0-14 by admin unit (WorldPop 2015-2030)",
     "Children under 15 living in each admin unit (WorldPop R2025A v1, 1 km)", "vulnerability", TOTAL),
    ("worldpop_population_15_64", "agesex", "mf", (15, 64), "Working-age population 15-64 by admin unit (WorldPop 2015-2030)",
     "People aged 15 to 64 living in each admin unit (WorldPop R2025A v1, 1 km)", "exposure", TOTAL),
    ("worldpop_population_65plus", "agesex", "mf", (65, 200), "People 65+ by admin unit (WorldPop 2015-2030)",
     "People aged 65 and over living in each admin unit (WorldPop R2025A v1, 1 km)", "vulnerability", TOTAL),
    ("worldpop_population_80plus", "agesex", "mf", (80, 200), "People 80+ by admin unit (WorldPop 2015-2030)",
     "People aged 80 and over living in each admin unit (WorldPop R2025A v1, 1 km)", "vulnerability", TOTAL),
    ("worldpop_women_15_49", "agesex", "f", (15, 49), "Women 15-49 by admin unit (WorldPop 2015-2030)",
     "Women of childbearing age (15 to 49) living in each admin unit (WorldPop R2025A v1, 1 km)",
     "vulnerability", TOTAL),
]
CITATION = ("WorldPop (www.worldpop.org), University of Southampton: {title}, {dois}, licence CC BY 4.0, "
            "summed per DIX admin unit (retrieved {date})")


def catalogue(series: str, iso3: str) -> list[dict]:
    """WorldPop's files of one series for a country: [{year, urls, doi, title}], by year."""
    category, alias = SERIES[series]
    r = httpx.get(f"{settings.worldpop_url}/{category}/{alias}", params={"iso3": iso3}, timeout=60)
    r.raise_for_status()
    out = []
    for item in r.json().get("data") or []:
        tifs = [f for f in item.get("files") or [] if f.lower().endswith(".tif")]
        if series == "agesex":  # male and female grids; totals are their sum
            tifs = [f for f in tifs if AGE_FILE.search(Path(f).name)]
        else:
            tifs = tifs[:1]
        if tifs and str(item.get("popyear") or "").isdigit():
            out.append({"year": int(item["popyear"]), "urls": tifs, "doi": item.get("doi"),
                        "title": item.get("category") or item.get("title")})
    return sorted(out, key=lambda f: f["year"])


def fetch(url: str, path: Path, refresh: bool) -> Path:
    if path.exists() and path.stat().st_size and not refresh:
        return path
    path.parent.mkdir(parents=True, exist_ok=True)
    log.debug("downloading %s", url)
    tmp = path.with_suffix(".part")
    for attempt in range(RETRIES + 1):
        try:
            with httpx.stream("GET", url, timeout=httpx.Timeout(30, read=300), follow_redirects=True) as r:
                r.raise_for_status()
                with tmp.open("wb") as f:
                    for chunk in r.iter_bytes():
                        f.write(chunk)
            break
        except (httpx.TransportError, httpx.HTTPStatusError) as e:
            # WorldPop answers 503 / 429 when busy: wait and try again
            status = e.response.status_code if isinstance(e, httpx.HTTPStatusError) else None
            if attempt == RETRIES or (status is not None and status not in (429, 500, 502, 503, 504)):
                raise
            time.sleep(5 * 2 ** attempt)
    tmp.replace(path)
    return path


class Zones:
    """A region's admin units with boundaries, rasterised once per level and grid."""

    def __init__(self, units: list[dict]):
        self.levels = {lv: [u for u in units if u["level"] == lv] for lv in sorted({u["level"] for u in units})}
        self._labels: dict = {}

    def _label_grid(self, level: int, transform, shape) -> np.ndarray:
        key = (level, tuple(transform)[:6], shape)
        if key not in self._labels:
            self._labels[key] = rasterize(
                ((json.loads(u["geojson"]), i + 1) for i, u in enumerate(self.levels[level])),
                out_shape=shape, transform=transform, fill=0, dtype="int32").ravel()
        return self._labels[key]

    def sums(self, path: Path) -> dict[str, float]:
        """{geo_id: people} for every unit of every level (units of a level should not overlap)."""
        with rasterio.open(path) as src:
            grid = src.read(1, masked=False).astype("float64")
            if src.nodata is not None:
                grid[grid == src.nodata] = 0
            grid[~np.isfinite(grid) | (grid < 0)] = 0
            transform, shape = src.transform, src.shape
        flat, cell_area, out = grid.ravel(), abs(transform.a * transform.e), {}
        for level, units in self.levels.items():
            labels = self._label_grid(level, transform, shape)
            sums = np.bincount(labels, weights=flat, minlength=len(units) + 1)
            cells = np.bincount(labels, minlength=len(units) + 1)
            for i, u in enumerate(units, start=1):
                if cells[i]:
                    out[u["geo_id"]] = float(sums[i])
                    continue
                row, col = rasterio.transform.rowcol(transform, u["x"], u["y"])
                if 0 <= row < shape[0] and 0 <= col < shape[1]:  # smaller than a cell: its share of the cell
                    out[u["geo_id"]] = float(grid[row, col]) * min(1.0, (u["area"] or 0) / cell_area)
        return out


def unit_sums(path: Path, units: list[dict]) -> dict[str, float]:
    """{geo_id: people} for a set of units (one call, no caching)."""
    return Zones(units).sums(path)


def age_items(by_grid: dict[tuple[str, int], dict[str, float]], year: int) -> dict[str, list[dict]]:
    """ref_id -> items of the agesex references for one year, from {(sex, age): {geo_id: people}}."""
    geo_ids = sorted({g for values in by_grid.values() for g in values})
    out: dict[str, list[dict]] = {}
    for ref_id, series, sexes, ages, *_ in REFERENCES:
        if series != "agesex":
            continue
        lo, hi = ages
        keys = [(s, a) for s in sexes for a in AGES if lo <= a <= hi]
        rows = []
        for g in geo_ids:
            parts = {k: by_grid[k][g] for k in keys if g in by_grid.get(k, {})}
            if len(parts) < len(keys):  # a grid missing for this unit: no partial value
                continue
            row = {"geo_id": g, "year_ini": year, "year_end": None, "months": None,
                   "value": round(sum(parts.values()))}
            if len(sexes) == 1 and ages == (0, 90):  # male / female: the age pyramid
                row["categories"] = {str(a): round(parts[(sexes, a)]) for a in AGES}
            rows.append(row)
        out[ref_id] = rows
    return out


def write(ref: tuple, items: list[dict], sources: list[dict], dry_run: bool) -> dict:
    ref_id, series, sexes, ages, name, description, reftype, parent = ref
    category, alias = SERIES[series]
    today = datetime.date.today().isoformat()
    old = ((q.get_reference(ref_id) or {}).get("ext_reference") or {}).get("files") or [] if not dry_run else []
    keys = {(s["country"], s["year"]) for s in sources}
    sources = sorted([s for s in old if (s.get("country"), s.get("year")) not in keys] + sources,
                     key=lambda s: (s["country"], s["year"]))
    title = next((s["title"] for s in sources if s.get("title")), alias)
    dois = ", ".join(sorted({f"doi:{s['doi']}" for s in sources if s.get("doi")})) or "-"
    body = {"name": name, "description": description, "reftype": reftype, "metric": "number",
            "aggre_function": "sum", "disagg_function": "none", "update_frequency": "yearly", "status": "active",
            "parent_id": parent, "citation": CITATION.format(title=title, dois=dois, date=today)}
    years = sorted({i["year_ini"] for i in items})
    summary = {"ref_id": ref_id, "items": len(items), "units": len({i["geo_id"] for i in items}),
               "years": f"{years[0]}-{years[-1]}" if years else None}
    if not dry_run and items:
        q.upsert_reference(ref_id, body)
        q.set_reference_source(ref_id, {"source": "worldpop", "url": f"{settings.worldpop_url}/{category}/{alias}",
                                        "retrieved": today, "files": sources},
                               {"series": series, "sexes": sexes, "ages": list(ages) if ages else None})
        q.merge_items(ref_id, items)
    log.debug("%s %s", "would write" if dry_run else "wrote", summary)
    return summary


def done_years(series: str) -> set[tuple[str, int]]:
    """(country, year) already imported for every reference of a series (for --resume)."""
    sets = []
    for ref_id, s, *_ in REFERENCES:
        if s == series:
            files = ((q.get_reference(ref_id) or {}).get("ext_reference") or {}).get("files") or []
            sets.append({(f.get("country"), f.get("year")) for f in files})
    return set.intersection(*sets) if sets else set()


def fetch_many(jobs: list[tuple[str, Path]], refresh: bool, workers: int) -> None:
    """Downloads in parallel (WorldPop serves each connection slowly)."""
    with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        for future in [pool.submit(fetch, url, path, refresh) for url, path in jobs]:
            future.result()


def import_year(s: str, iso3: str, f: dict, zones: Zones, a) -> tuple[dict[str, list[dict]], dict, int]:
    """One series, country and year: (ref_id -> items, source entry, top-level total)."""
    top_ids = {u["geo_id"] for u in zones.levels[min(zones.levels)]}
    if s == "agesex":
        jobs = [(url, a.cache / iso3 / "agesex" / Path(url).name) for url in f["urls"]]
        fetch_many(jobs, a.refresh, a.workers)
        by_grid = {}
        for _, path in jobs:
            m = AGE_FILE.search(path.name)
            by_grid[(m.group(1).lower(), int(m.group(2)))] = zones.sums(path)
            if not a.keep_files:
                path.unlink(missing_ok=True)
        out = age_items(by_grid, f["year"])
        total = sum(r["value"] for k in ("worldpop_population_male", "worldpop_population_female")
                    for r in out[k] if r["geo_id"] in top_ids)
        source = {"country": iso3, "year": f["year"], "files": len(f["urls"]),
                  "url": f["urls"][0].rsplit("/", 1)[0] + "/", "doi": f["doi"], "title": f["title"]}
        return out, source, total
    ref_id = next(r[0] for r in REFERENCES if r[1] == s)
    path = a.cache / iso3 / Path(f["urls"][0]).name
    fetch(f["urls"][0], path, a.refresh)
    rows = [{"geo_id": g, "year_ini": f["year"], "year_end": None, "months": None, "value": round(v)}
            for g, v in zones.sums(path).items()]
    source = {"country": iso3, "year": f["year"], "file": path.name, "url": f["urls"][0], "doi": f["doi"],
              "title": f["title"]}
    return {ref_id: rows}, source, sum(r["value"] for r in rows if r["geo_id"] in top_ids)


def run(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(prog="dix-ref-worldpop",
                                description="Import WorldPop gridded population (1 km) per admin unit as references")
    p.add_argument("-c", "--countries", required=True,
                   help="comma-separated DIX region ids (ISO3), e.g. COL,YEM, or ALL (every region with boundaries)")
    p.add_argument("-s", "--series", default="r2025a,gp2000,agesex",
                   help="r2025a (2015-2030), gp2000 (2000-2020), agesex (2015-2030 by sex and age); default all")
    p.add_argument("-l", "--levels", help="admin levels to sum (default: every level with boundaries)")
    p.add_argument("--from", dest="year_from", type=int, help="first year")
    p.add_argument("--to", dest="year_to", type=int, help="last year")
    p.add_argument("--cache", type=Path, default=Path(".cache/worldpop"), help="download directory")
    p.add_argument("--refresh", action="store_true", help="download again even when cached")
    p.add_argument("--keep-files", action="store_true", help="keep the age and sex grids after summing")
    p.add_argument("--workers", type=int, default=4, help="parallel downloads (default 4)")
    p.add_argument("--resume", action="store_true", help="skip countries and years already imported")
    p.add_argument("--dry-run", action="store_true", help="download and sum, write nothing")
    a = p.parse_args(argv)
    series = [s.strip().lower() for s in a.series.split(",") if s.strip()]
    if unknown := [s for s in series if s not in SERIES]:
        p.error(f"unknown series {', '.join(unknown)} (use {', '.join(SERIES)})")
    levels = [int(x) for x in a.levels.split(",") if x.strip()] if a.levels else list(range(10))
    logging.basicConfig(level=settings.log_level.upper(), format="%(asctime)s %(message)s", stream=sys.stdout)
    logging.getLogger("httpx").setLevel(logging.WARNING)
    db.init_pool(settings.conninfo, 1, 4, "dix-ref-worldpop")
    try:
        countries = ([c.strip().upper() for c in a.countries.split(",") if c.strip()]
                     if a.countries.strip().upper() != "ALL" else q.regions_with_boundaries())
        done = {s: done_years(s) if a.resume and not a.dry_run else set() for s in series}
        written: dict[str, int] = {r[0]: 0 for r in REFERENCES if r[1] in series}
        report: dict = {}
        for n, iso3 in enumerate(countries, start=1):
            units = q.region_unit_shapes(iso3, levels)
            if not units:
                report[iso3] = {"error": "no DIX admin units with a boundary at these levels"}
                continue
            zones = Zones(units)
            top = min(zones.levels)
            report[iso3] = {"units": {f"adm{lv}": len(u) for lv, u in zones.levels.items()}}
            log.info("[%s/%s] %s: %s", n, len(countries), iso3, report[iso3]["units"])
            for s in series:
                try:
                    files = [f for f in catalogue(s, iso3)
                             if (a.year_from is None or f["year"] >= a.year_from)
                             and (a.year_to is None or f["year"] <= a.year_to)]
                    if not files:
                        report[iso3][s] = {"error": "no WorldPop files for these years"}
                        continue
                    todo = [f for f in files if (iso3, f["year"]) not in done[s]]
                    if s != "agesex":  # one small grid per year: fetch the country's years together
                        fetch_many([(f["urls"][0], a.cache / iso3 / Path(f["urls"][0]).name) for f in todo],
                                   a.refresh, a.workers)
                    totals = {}
                    for f in todo:
                        out, source, totals[f["year"]] = import_year(s, iso3, f, zones, a)
                        for ref in REFERENCES:
                            if ref[0] in out:
                                write(ref, out[ref[0]], [source], a.dry_run)
                                written[ref[0]] += len(out[ref[0]])
                        log.info("%s %s %s: adm%s total %s", iso3, s, f["year"], top, f"{totals[f['year']]:,}")
                    report[iso3][s] = {"years": f"{files[0]['year']}-{files[-1]['year']}",
                                       "skipped_done": len(files) - len(todo),
                                       f"adm{top}_total": {y: totals[y] for y in sorted(totals)[:: max(1, len(totals) // 4)]}}
                except Exception as e:  # noqa: BLE001 - one country's failure does not stop the others
                    log.error("%s %s failed: %s", iso3, s, e)
                    report[iso3][s] = {"error": str(e)[:300]}
        print(json.dumps({"written": written, "countries": report}, indent=1, ensure_ascii=False))
    finally:
        db.close_pool()
