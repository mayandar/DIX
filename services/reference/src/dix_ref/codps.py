# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: `dix-ref-codps` - imports OCHA's Common Operational Dataset on
# population statistics (COD-PS, published on the Humanitarian Data Exchange,
# data.humdata.org, no key) as references per admin unit: total, male and
# female population, children 0-14 and people 65+, for admin levels 1-2 (3 on request).
# Subnational population is what UN WPP lacks: it turns disaster impacts by
# region into rates per person. HDX admin units are matched to DIX units by
# name within their matched parent (exact or --alias, then close spelling for
# levels 1-2); the run prints what it could not match. Values of the countries
# imported are replaced for the file's year; other countries are kept.
# Fetching and reshaping are SQL-free; writes go through queries.py.

import argparse
import csv
import datetime
import difflib
import json
import logging
import re
import sys
import unicodedata
from collections.abc import Iterable
from pathlib import Path

import httpx
from dix_common import db

from dix_ref import queries as q
from dix_ref.config import settings

log = logging.getLogger("dix_ref.codps")

DATASET = "cod-ps-{iso3}"
CITATION = ("OCHA, Common Operational Datasets - Population Statistics (COD-PS), from national statistics "
            "offices, Humanitarian Data Exchange https://data.humdata.org/dataset/cod-ps-<iso3>; files: {files} "
            "(retrieved {date})")
TOTAL = "codps_population"
# (ref_id, columns summed, name, description, reftype, parent)
REFERENCES = [
    (TOTAL, ["T_TL"], "Population by admin unit (OCHA COD-PS)",
     "Population of each admin unit, persons, from national statistics offices via OCHA", "exposure", None),
    ("codps_population_male", ["M_TL"], "Male population by admin unit (OCHA COD-PS)",
     "Male population of each admin unit, persons", "exposure", TOTAL),
    ("codps_population_female", ["F_TL"], "Female population by admin unit (OCHA COD-PS)",
     "Female population of each admin unit, persons", "exposure", TOTAL),
    ("codps_population_0_14", ["T_00_04", "T_05_09", "T_10_14"], "Children 0-14 by admin unit (OCHA COD-PS)",
     "Population aged 0 to 14 of each admin unit, persons", "vulnerability", TOTAL),
    ("codps_population_65plus", ["T_65plus"], "People 65+ by admin unit (OCHA COD-PS)",
     "Population aged 65 and over of each admin unit, persons", "vulnerability", TOTAL),
]
CLOSE_MATCH = 0.8  # difflib ratio of normalised names accepted as the same unit...
CLOSE_MATCH_LEVELS = 2  # ...down to this admin level: wereda-like names are too alike to guess


def normalise(name: str | None) -> str:
    """'Benishangul-Gumuz (BG)' -> 'benishangulgumuz' (accents, case, bracketed tags, spaces and punctuation dropped)."""
    text = re.sub(r"\([^)]*\)", "", name or "")
    text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z0-9]", "", text)


def file_year(name: str) -> int | None:
    """Reference year from an HDX file name (eth_admpop_adm1_2022_v2.csv -> 2022)."""
    years = re.findall(r"(?<!\d)(19\d\d|20\d\d)(?!\d)", name)
    return int(years[-1]) if years else None


def level_files(resources: Iterable[dict], levels: list[int]) -> dict[int, dict]:
    """The newest CSV resource per admin level (adm1, adm2...), by the year in its name."""
    best: dict[int, dict] = {}
    for r in resources:
        name = r.get("name") or ""
        m = re.search(r"adm(\d)", name.lower())
        if (r.get("format") or "").upper() != "CSV" or not m or int(m.group(1)) not in levels:
            continue
        level, year = int(m.group(1)), file_year(name)
        if year and (level not in best or (year, r.get("last_modified") or "") >
                     (best[level]["year"], best[level].get("last_modified") or "")):
            best[level] = {**r, "year": year, "level": level}
    return best


def fetch(url: str, path: Path, refresh: bool) -> Path:
    if path.exists() and path.stat().st_size and not refresh:
        return path
    path.parent.mkdir(parents=True, exist_ok=True)
    log.info("downloading %s", url)
    r = httpx.get(url, timeout=httpx.Timeout(30, read=300), follow_redirects=True)
    r.raise_for_status()
    path.write_bytes(r.content)
    return path


def read_rows(path: Path) -> list[dict]:
    with path.open(encoding="utf-8-sig", newline="") as f:
        return [row for row in csv.DictReader(f) if not (row.get("admin0Pcode") or "").startswith("#")]


def _number(value) -> float | None:
    try:
        return float(str(value).replace(",", ""))
    except (TypeError, ValueError):
        return None


def match_units(rows: list[dict], level: int, units: list[dict], parents: dict[str, str],
                aliases: dict[str, str]) -> tuple[dict[str, str], list[str]]:
    """
    {HDX pcode: DIX geo_id} for one admin level, and the HDX names left unmatched.
    Candidates are the DIX units of that level under the matched parent (all of
    the level when the parent is unmatched). Exact normalised name or label
    first (after --alias), then, down to CLOSE_MATCH_LEVELS, the closest
    spelling (ratio >= CLOSE_MATCH); each DIX unit is used once. Units with
    the same name are told apart by code.
    """
    by_level = [u for u in units if u["level"] == level]
    matched: dict[str, str] = {}
    used: set[str] = set()
    pending = []
    for row in rows:
        pcode, name = row.get(f"admin{level}Pcode"), row.get(f"admin{level}Name_en")
        if not pcode:
            continue
        parent = parents.get(row.get(f"admin{level - 1}Pcode") or "") if level > 1 else None
        pool = [u for u in by_level if not parent or u["geo_id"].startswith(parent)]
        target = normalise(aliases.get(normalise(name), name))
        same = [u for u in pool if target in (normalise(u["name"]), normalise(u.get("label")))]
        if same:
            digits = re.sub(r"\D", "", pcode)
            same.sort(key=lambda u: (not (u.get("code") and digits.endswith(str(u["code"]).lstrip("0") or "0")),
                                     u["geo_id"]))
            choice = next((u for u in same if u["geo_id"] not in used), same[0])
            matched[pcode] = choice["geo_id"]
            used.add(choice["geo_id"])
        else:
            pending.append((pcode, name, target, pool))
    unmatched = []
    for pcode, name, target, pool in pending:
        scored = sorted(((max(difflib.SequenceMatcher(None, target, normalise(u[k])).ratio() for k in ("name", "label")),
                          u["geo_id"]) for u in pool if u["geo_id"] not in used), reverse=True)
        if level > CLOSE_MATCH_LEVELS:
            scored = []
        if scored and scored[0][0] >= CLOSE_MATCH:
            matched[pcode] = scored[0][1]
            used.add(scored[0][1])
        else:
            unmatched.append(name or pcode)
    return matched, unmatched


def cells(rows: list[dict], level: int, matched: dict[str, str]) -> dict[str, dict[str, float]]:
    """ref_id -> {geo_id: value}; a reference is skipped for a row missing any of its columns."""
    out: dict[str, dict[str, float]] = {ref_id: {} for ref_id, *_ in REFERENCES}
    for row in rows:
        geo_id = matched.get(row.get(f"admin{level}Pcode") or "")
        if not geo_id:
            continue
        for ref_id, columns, *_ in REFERENCES:
            values = [_number(row.get(c)) for c in columns]
            if values and all(v is not None for v in values):
                out[ref_id][geo_id] = out[ref_id].get(geo_id, 0.0) + sum(values)
    return out


def write(ref_id: str, columns: list[str], name: str, description: str, reftype: str, parent: str | None,
          items: list[dict], sources: list[dict], dry_run: bool) -> dict:
    today = datetime.date.today().isoformat()
    # files of countries imported earlier are kept, as their values are
    old = ((q.get_reference(ref_id) or {}).get("ext_reference") or {}).get("files") or [] if not dry_run else []
    countries = {s["country"] for s in sources}
    sources = [s for s in old if s.get("country") not in countries] + sources
    files = ", ".join(sorted({s["file"] for s in sources})) or "-"
    body = {"name": name, "description": description, "reftype": reftype, "metric": "number",
            "aggre_function": "sum", "disagg_function": "none", "update_frequency": "yearly", "status": "active",
            "parent_id": parent, "citation": CITATION.format(files=files, date=today)}
    summary = {"ref_id": ref_id, "items": len(items), "units": len({i["geo_id"] for i in items})}
    if not dry_run:
        q.upsert_reference(ref_id, body)
        q.set_reference_source(ref_id, {"source": "ocha_cod_ps", "url": settings.hdx_url, "retrieved": today,
                                        "files": sources}, {"columns": columns})
        if items:
            q.merge_items(ref_id, items)
    log.info("%s %s", "would write" if dry_run else "wrote", summary)
    return summary


def run(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(prog="dix-ref-codps",
                                description="Import OCHA COD-PS subnational population (HDX) as references")
    p.add_argument("-c", "--countries", required=True, help="comma-separated DIX region ids (ISO3), e.g. ETH,COL")
    p.add_argument("-l", "--levels", default="1,2", help="admin levels to import (default 1,2; 3 matches exact names only)")
    p.add_argument("--alias", action="append", default=[], metavar="HDX=DIX",
                   help="an HDX unit name and the DIX unit name it means, e.g. 'SNNP=SNNPR' (repeatable)")
    p.add_argument("--cache", type=Path, default=Path(".cache/codps"), help="download directory")
    p.add_argument("--refresh", action="store_true", help="download again even when cached")
    p.add_argument("--dry-run", action="store_true", help="download and match, write nothing")
    a = p.parse_args(argv)
    levels = [int(x) for x in a.levels.split(",") if x.strip()]
    aliases = {}
    for pair in a.alias:
        if "=" not in pair:
            p.error(f"--alias needs HDX=DIX, got {pair!r}")
        hdx, dix = pair.split("=", 1)
        aliases[normalise(hdx)] = dix.strip()
    logging.basicConfig(level=settings.log_level.upper(), format="%(asctime)s %(message)s", stream=sys.stdout)
    logging.getLogger("httpx").setLevel(logging.WARNING)
    db.init_pool(settings.conninfo, 1, 4, "dix-ref-codps")
    try:
        items: dict[str, list[dict]] = {ref_id: [] for ref_id, *_ in REFERENCES}
        sources, report = [], {}
        for iso3 in [c.strip().upper() for c in a.countries.split(",") if c.strip()]:
            dataset = DATASET.format(iso3=iso3.lower())
            r = httpx.get(f"{settings.hdx_url}/api/3/action/package_show", params={"id": dataset}, timeout=60)
            if r.status_code == 404:
                report[iso3] = {"error": f"no HDX dataset {dataset}"}
                continue
            r.raise_for_status()
            resources = r.json()["result"]["resources"]
            files = level_files(resources, levels)
            units = q.region_units(iso3)
            if not units:
                report[iso3] = {"error": "no DIX admin units for this region"}
                continue
            parents: dict[str, str] = {}
            report[iso3] = {}
            for level in sorted(files):
                f, tried = files[level], set()
                rows = read_rows(fetch(f["url"], a.cache / iso3 / f["name"], a.refresh))
                while not rows:  # HDX can answer a new file empty (202) while it prepares it: use the previous one
                    tried.add(f["name"])
                    older = level_files([x for x in resources if x.get("name") not in tried], [level]).get(level)
                    if not older:
                        break
                    log.warning("%s: %s is empty, using %s", iso3, f["name"], older["name"])
                    f = older
                    rows = read_rows(fetch(f["url"], a.cache / iso3 / f["name"], a.refresh))
                matched, unmatched = match_units(rows, level, units, parents, aliases)
                parents.update(matched)
                for ref_id, by_geo in cells(rows, level, matched).items():
                    items[ref_id] += [{"geo_id": g, "year_ini": f["year"], "year_end": None, "months": None,
                                       "value": v} for g, v in by_geo.items()]
                sources.append({"country": iso3, "dataset": dataset, "file": f["name"], "url": f["url"],
                                "year": f["year"], "level": level})
                report[iso3][f"adm{level}"] = {"file": f["name"], "year": f["year"], "rows": len(rows),
                                               "matched": len(matched), "unmatched": unmatched[:25],
                                               "unmatched_count": len(unmatched)}
        result = [write(ref_id, columns, name, desc, reftype, parent, items[ref_id], sources, a.dry_run)
                  for ref_id, columns, name, desc, reftype, parent in REFERENCES]
        print(json.dumps({"references": result, "countries": report}, indent=1, ensure_ascii=False))
    finally:
        db.close_pool()
