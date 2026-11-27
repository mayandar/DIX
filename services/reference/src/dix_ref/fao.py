# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: `dix-ref-fao` - imports FAOSTAT agriculture data as references
# per country and year, the values a damage and loss assessment (DALA / FAO
# damage and loss methodology) needs for agriculture: gross production value
# (agriculture, crops, livestock), crop area harvested and value per hectare,
# cereal production and yield, livestock herds and value per head. Reads the
# open FAOSTAT bulk files (the FAOSTAT API needs a token); countries come by
# UN M49 code, mapped to ISO3 with the UN WPP location list. Every run
# replaces the values of the references it imports. Reshaping is SQL-free;
# writes go through queries.py.

import argparse
import csv
import datetime
import io
import json
import logging
import sys
import zipfile
from collections import defaultdict
from collections.abc import Iterable, Iterator
from pathlib import Path

import httpx
from dix_common import db

from dix_ref import queries as q
from dix_ref import unpop
from dix_ref.config import settings

log = logging.getLogger("dix_ref.fao")

FILES = {
    "production": "Production_Crops_Livestock_E_All_Data_(Normalized).zip",
    "value": "Value_of_Production_E_All_Data_(Normalized).zip",
}
CITATION = "FAO. FAOSTAT, {domain} (bulk file {file}), https://www.fao.org/faostat (retrieved {date})"
GROUP = "fao_agriculture"
AGGREGATE_ITEM = 1700  # FAOSTAT item codes from here on are aggregates (Cereals, primary; Crops...)
GPV_CURRENT_USD = "57"  # Gross Production Value (current thousand US$)
# Ruminant herds valued per head: stock item -> meat item (FAOSTAT names)
SPECIES = {
    "Cattle": "Meat of cattle with the bone, fresh or chilled",
    "Sheep": "Meat of sheep, fresh or chilled",
    "Goats": "Meat of goat, fresh or chilled",
    "Camels": "Meat of camels, fresh or chilled",
}
OTHER_STOCKS = ["Asses", "Horses", "Mules and hinnies", "Chickens", "Swine / pigs"]
REFERENCES = {  # ref_id -> (name, description, reftype, metric, aggre_function)
    "fao_agri_production_value": ("Gross production value of agriculture (FAO)",
                                  "Crops and livestock, current US$", "economic", "monetary", "sum"),
    "fao_crops_production_value": ("Gross production value of crops (FAO)", "Current US$",
                                   "economic", "monetary", "sum"),
    "fao_livestock_production_value": ("Gross production value of livestock (FAO)", "Current US$",
                                       "economic", "monetary", "sum"),
    "fao_crop_area_harvested": ("Crop area harvested (FAO)",
                                "Hectares harvested of all primary crops; categories: hectares per crop",
                                "exposure", "number", "sum"),
    "fao_crop_value_per_ha": ("Crop production value per hectare (FAO)",
                              ("Gross production value of primary crops / area harvested, current US$ per ha; "
                              "categories: US$ per ha and t per ha per crop"), "economic", "monetary", "none"),
    "fao_cereal_production": ("Cereal production (FAO)", "Cereals, primary, tonnes", "vulnerability", "number", "sum"),
    "fao_cereal_yield": ("Cereal yield (FAO)", "Cereals, primary, tonnes per hectare", "vulnerability", "rate", "none"),
    "fao_livestock_heads": ("Ruminant livestock (FAO)",
                            ("Cattle, sheep, goats and camels, heads; categories: heads per species (incl. equines, "
                            "chickens, pigs)"), "exposure", "number", "sum"),
    "fao_livestock_value_per_head": ("Livestock value per head (FAO)",
                                     ("Meat production value per slaughtered animal, current US$, averaged over the "
                                     "ruminant herd; categories: US$ per head per species"), "economic", "monetary",
                                     "none"),
    "fao_livestock_output_per_head": ("Livestock output per ruminant head (FAO)",
                                      ("Gross production value of livestock / ruminant heads, current US$ per head "
                                      "and year"), "economic", "monetary", "none"),
}
DOMAIN_OF = {"fao_agri_production_value": "value", "fao_crops_production_value": "value",
             "fao_livestock_production_value": "value"}


def fetch(name: str, cache: Path, refresh: bool) -> Path:
    path = cache / name
    if path.exists() and not refresh:
        return path
    cache.mkdir(parents=True, exist_ok=True)
    url = f"{settings.fao_url}/{name}"
    log.info("downloading %s", url)
    part = path.with_suffix(path.suffix + ".part")
    with httpx.stream("GET", url, timeout=httpx.Timeout(60, read=900), follow_redirects=True) as r:
        r.raise_for_status()
        with part.open("wb") as f:
            for chunk in r.iter_bytes():
                f.write(chunk)
    part.replace(path)
    return path


def read_zip(path: Path) -> Iterator[dict]:
    """Rows of the bulk file's data CSV (the member named like the zip)."""
    with zipfile.ZipFile(path) as z:
        member = next(n for n in z.namelist() if n.endswith("(Normalized).csv"))
        with z.open(member) as raw:
            yield from csv.DictReader(io.TextIOWrapper(raw, encoding="utf-8", errors="replace"))


def m49_iso3(rows: Iterable[dict]) -> dict[str, str]:
    """UN M49 numeric code -> ISO3, from the UN WPP location columns."""
    return {r["LocID"].zfill(3): r["ISO3_code"] for r in rows if r.get("ISO3_code")}


def _value(row: dict) -> float | None:
    try:
        return float(row["Value"]) if row.get("Value") not in (None, "") else None
    except ValueError:
        return None


def _key(row: dict, iso3: dict[str, str], first: int, last: int) -> tuple[str, int] | None:
    country = iso3.get(row.get("Area Code (M49)", "").lstrip("'"))
    try:
        year = int(row["Year"])
    except (KeyError, ValueError):
        return None
    return (country, year) if country and first <= year <= last else None


def production_cells(rows: Iterable[dict], iso3, first, last) -> dict[str, dict]:
    """(iso3, year) -> area per crop, production per crop, stocks, slaughtered heads, cereals."""
    cells: dict[tuple, dict] = defaultdict(lambda: defaultdict(dict))
    for row in rows:
        element = row.get("Element")
        if element not in ("Area harvested", "Production", "Stocks", "Producing Animals/Slaughtered", "Yield"):
            continue
        key, value = _key(row, iso3, first, last), _value(row)
        if key is None or value is None:
            continue
        item, unit, code = row["Item"], row.get("Unit", ""), int(row["Item Code"])
        scale = 1000.0 if unit.startswith("1000") else 1.0
        if element == "Area harvested" and code < AGGREGATE_ITEM:
            cells[key]["area"][item] = value
        elif element == "Production" and code < AGGREGATE_ITEM and unit == "t":
            cells[key]["production"][item] = value
        elif element == "Stocks":
            cells[key]["stocks"][item] = value * scale
        elif element == "Producing Animals/Slaughtered":
            cells[key]["slaughtered"][item] = value * scale
        if item == "Cereals, primary" and element in ("Production", "Yield"):
            cells[key]["cereals"][element] = value / 1000 if element == "Yield" and unit == "kg/ha" else value
    return cells


def value_cells(rows: Iterable[dict], iso3, first, last) -> dict[tuple, dict]:
    """(iso3, year) -> {item: gross production value, current US$}."""
    cells: dict[tuple, dict] = defaultdict(dict)
    for row in rows:
        if row.get("Element Code") != GPV_CURRENT_USD:
            continue
        key, value = _key(row, iso3, first, last), _value(row)
        if key is not None and value is not None:
            cells[key][row["Item"].replace(" (indigenous)", "")] = value * 1000  # thousand US$
    return cells


def references(production: dict, value: dict) -> dict[str, dict[tuple, dict]]:
    """ref_id -> {(iso3, year): {"value": v, "categories": {...}}} combining both domains."""
    out: dict[str, dict] = defaultdict(dict)
    for key, gpv in value.items():
        for ref_id, item in (("fao_agri_production_value", "Agriculture"), ("fao_crops_production_value", "Crops"),
                             ("fao_livestock_production_value", "Livestock")):
            if gpv.get(item):
                out[ref_id][key] = {"value": round(gpv[item])}
    for key, cell in production.items():
        gpv = value.get(key, {})
        area = {i: a for i, a in cell["area"].items() if a > 0}
        if area:
            out["fao_crop_area_harvested"][key] = {"value": round(sum(area.values())),
                                                   "categories": {i: round(a) for i, a in area.items()}}
        valued = {i: a for i, a in area.items() if gpv.get(i)}
        if valued:
            per_crop = {i: {"usd_per_ha": round(gpv[i] / a, 2),
                            "t_per_ha": round(cell["production"][i] / a, 3) if cell["production"].get(i) else None}
                        for i, a in valued.items()}
            out["fao_crop_value_per_ha"][key] = {"value": round(sum(gpv[i] for i in valued) / sum(valued.values()), 2),
                                                 "categories": per_crop}
        if "Production" in cell["cereals"]:
            out["fao_cereal_production"][key] = {"value": cell["cereals"]["Production"]}
        if "Yield" in cell["cereals"]:
            out["fao_cereal_yield"][key] = {"value": round(cell["cereals"]["Yield"], 4)}
        stocks = cell["stocks"]
        herd = {s: stocks[s] for s in SPECIES if stocks.get(s)}
        if herd:
            out["fao_livestock_heads"][key] = {
                "value": round(sum(herd.values())),
                "categories": {s: round(stocks[s]) for s in list(SPECIES) + OTHER_STOCKS if stocks.get(s)}}
            per_head = {s: round(gpv[m] / cell["slaughtered"][m], 2) for s, m in SPECIES.items()
                        if s in herd and gpv.get(m) and cell["slaughtered"].get(m)}
            if per_head:
                weight = sum(herd[s] for s in per_head)
                out["fao_livestock_value_per_head"][key] = {
                    "value": round(sum(per_head[s] * herd[s] for s in per_head) / weight, 2), "categories": per_head}
            if gpv.get("Livestock"):
                out["fao_livestock_output_per_head"][key] = {"value": round(gpv["Livestock"] / sum(herd.values()), 2)}
    return out


def write(ref_id: str, cells: dict, countries: dict[str, str], dry_run: bool, seen: set) -> dict:
    today = datetime.date.today().isoformat()
    domain = DOMAIN_OF.get(ref_id, "production")
    files = FILES["value"] if domain == "value" else f"{FILES['production']} + {FILES['value']}"
    if ref_id == GROUP:
        name, description, reftype, metric, aggre = ("FAOSTAT agriculture", ("FAOSTAT values used to assess "
                                                     "agricultural damage and loss"), "economic", "number", "none")
    else:
        name, description, reftype, metric, aggre = REFERENCES[ref_id]
    body = {"name": name, "description": description, "reftype": reftype, "metric": metric, "aggre_function": aggre,
            "disagg_function": "none", "status": "active", "update_frequency": "yearly",
            "parent_id": None if ref_id == GROUP else GROUP,
            "citation": CITATION.format(domain="Production and Value of Agricultural Production", file=files,
                                        date=today)}
    items = []
    for (iso3, year), cell in sorted(cells.items()):
        if geo_id := countries.get(iso3):
            items.append({"geo_id": geo_id, "year_ini": year, "value": cell["value"],
                          "categories": cell.get("categories")})
            seen.add(iso3)
    years = sorted({i["year_ini"] for i in items})
    summary = {"ref_id": ref_id, "items": len(items), "countries": len({i["geo_id"] for i in items}),
               "years": f"{years[0]}-{years[-1]}" if years else None}
    if not dry_run:
        q.upsert_reference(ref_id, body)
        q.set_reference_source(ref_id, {"source": "faostat", "files": files, "url": settings.fao_url,
                                        "retrieved": today}, None)
        q.replace_items(ref_id, items)
    log.info("%s %s", "would write" if dry_run else "wrote", summary)
    return summary


def run(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(prog="dix-ref-fao", description="Import FAOSTAT agriculture data as references")
    p.add_argument("--from", dest="first", type=int, default=1961, help="first year (default 1961)")
    p.add_argument("--to", dest="last", type=int, default=datetime.date.today().year)
    p.add_argument("--cache", default=str(Path(".cache") / "fao"), help="where the FAOSTAT files are kept")
    p.add_argument("--refresh", action="store_true", help="download the FAOSTAT files again")
    p.add_argument("--dry-run", action="store_true", help="read and match, write nothing")
    a = p.parse_args(argv)
    logging.basicConfig(level=settings.log_level.upper(), format="%(asctime)s %(message)s", stream=sys.stdout)
    logging.getLogger("httpx").setLevel(logging.WARNING)
    db.init_pool(settings.conninfo, 1, 4, "dix-ref-fao")
    try:
        countries = q.country_units()
        wpp = unpop.fetch(unpop.FILES["indicators"], Path(a.cache).parent / "unpop", a.refresh)
        iso3 = m49_iso3(unpop.read_rows(wpp))
        cache = Path(a.cache)
        log.info("reading FAOSTAT production")
        production = production_cells(read_zip(fetch(FILES["production"], cache, a.refresh)), iso3, a.first, a.last)
        log.info("reading FAOSTAT value of production")
        value = value_cells(read_zip(fetch(FILES["value"], cache, a.refresh)), iso3, a.first, a.last)
        cells = references(production, value)
        seen: set = set()
        result = [write(GROUP, {}, countries, a.dry_run, seen)]
        result += [write(ref_id, cells.get(ref_id, {}), countries, a.dry_run, seen) for ref_id in REFERENCES]
        print(json.dumps({"references": result, "dix_regions_without_data": sorted(set(countries) - seen)}, indent=1))
    finally:
        db.close_pool()
