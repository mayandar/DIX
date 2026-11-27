# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: `dix-ref-unpop` - imports the UN Population Division's World
# Population Prospects (WPP 2024, the data behind population.un.org/dataportal)
# as references per country and year: population (total, by sex, age groups),
# density, and demographic / societal indicators (median age, growth,
# fertility, mortality, life expectancy, migration, dependency ratios).
# Reads the open WPP CSV files (the Data Portal API needs a token); medium
# variant, estimates to 2023 and projections after. Every run replaces the
# values of the references it imports. Reshaping is SQL-free; writes go
# through queries.py.

import argparse
import csv
import datetime
import gzip
import json
import logging
import sys
from collections import defaultdict
from collections.abc import Iterable, Iterator
from pathlib import Path

import httpx
from dix_common import db

from dix_ref import queries as q
from dix_ref.config import settings

log = logging.getLogger("dix_ref.unpop")

EDITION = "WPP2024"
LAST_ESTIMATE = 2023  # WPP 2024: estimates 1950-2023, projections 2024-2100
FILES = {
    "indicators": f"{EDITION}_Demographic_Indicators_Medium.csv.gz",
    "ages": f"{EDITION}_PopulationByAge5GroupSex_Medium.csv.gz",
}
DATASETS = list(FILES)
CITATION = ("United Nations, Department of Economic and Social Affairs, Population Division (2024). "
            "World Population Prospects 2024, {file}, https://population.un.org/wpp (retrieved {date})")
THOUSANDS = 1000.0  # WPP counts are in thousands

POPULATION = "unpop_population"
INDICATORS = "unpop_indicators"
# (ref_id, column, scale, name, description, reftype, metric, aggre_function, parent)
INDICATOR_DEFS = [
    (POPULATION, "TPopulation1July", THOUSANDS, "Total population (UN WPP)",
     "Population on 1 July, persons", "exposure", "number", "sum", None),
    ("unpop_population_male", "TPopulationMale1July", THOUSANDS, "Male population (UN WPP)",
     "Male population on 1 July, persons", "exposure", "number", "sum", POPULATION),
    ("unpop_population_female", "TPopulationFemale1July", THOUSANDS, "Female population (UN WPP)",
     "Female population on 1 July, persons", "exposure", "number", "sum", POPULATION),
    ("unpop_pop_density", "PopDensity", 1, "Population density (UN WPP)",
     "Persons per square km, 1 July", "exposure", "rate", "none", POPULATION),
    ("unpop_median_age", "MedianAgePop", 1, "Median age (UN WPP)",
     "Median age of the population, years", "vulnerability", "number", "none", INDICATORS),
    ("unpop_pop_growth", "PopGrowthRate", 1, "Population growth rate (UN WPP)",
     "Average annual rate of population change, percent", "vulnerability", "percentage", "none", INDICATORS),
    ("unpop_sex_ratio", "PopSexRatio", 1, "Sex ratio (UN WPP)",
     "Males per 100 females, 1 July", "vulnerability", "rate", "none", INDICATORS),
    ("unpop_tfr", "TFR", 1, "Total fertility rate (UN WPP)",
     "Live births per woman", "vulnerability", "rate", "none", INDICATORS),
    ("unpop_cbr", "CBR", 1, "Crude birth rate (UN WPP)",
     "Births per 1,000 population", "vulnerability", "rate", "none", INDICATORS),
    ("unpop_cdr", "CDR", 1, "Crude death rate (UN WPP)",
     "Deaths per 1,000 population", "vulnerability", "rate", "none", INDICATORS),
    ("unpop_births", "Births", THOUSANDS, "Births (UN WPP)",
     "Live births in the year", "vulnerability", "number", "sum", INDICATORS),
    ("unpop_deaths", "Deaths", THOUSANDS, "Deaths (UN WPP)",
     "Deaths in the year, all causes", "vulnerability", "number", "sum", INDICATORS),
    ("unpop_life_expectancy", "LEx", 1, "Life expectancy at birth (UN WPP)",
     "Years, both sexes", "vulnerability", "number", "none", INDICATORS),
    ("unpop_life_expectancy_male", "LExMale", 1, "Life expectancy at birth, male (UN WPP)",
     "Years", "vulnerability", "number", "none", INDICATORS),
    ("unpop_life_expectancy_female", "LExFemale", 1, "Life expectancy at birth, female (UN WPP)",
     "Years", "vulnerability", "number", "none", INDICATORS),
    ("unpop_imr", "IMR", 1, "Infant mortality rate (UN WPP)",
     "Infant deaths per 1,000 live births", "vulnerability", "rate", "none", INDICATORS),
    ("unpop_u5mr", "Q5", 1, "Under-five mortality rate (UN WPP)",
     "Deaths under age 5 per 1,000 live births", "vulnerability", "rate", "none", INDICATORS),
    ("unpop_net_migration", "NetMigrations", THOUSANDS, "Net migration (UN WPP)",
     "Immigrants minus emigrants in the year, persons", "vulnerability", "number", "sum", INDICATORS),
    ("unpop_net_migration_rate", "CNMR", 1, "Net migration rate (UN WPP)",
     "Net migrants per 1,000 population", "vulnerability", "rate", "none", INDICATORS),
]
# Age groups from the 5-year file: (ref_id, first age, last age or None, name, description)
AGE_DEFS = [
    ("unpop_pop_0_4", 0, 4, "Population aged 0-4 (UN WPP)", "Children under 5, persons, 1 July"),
    ("unpop_pop_0_14", 0, 14, "Population aged 0-14 (UN WPP)", "Children under 15, persons, 1 July"),
    ("unpop_pop_15_64", 15, 64, "Population aged 15-64 (UN WPP)", "Working-age population, persons, 1 July"),
    ("unpop_pop_65plus", 65, None, "Population aged 65+ (UN WPP)", "Older persons, 1 July"),
    ("unpop_pop_80plus", 80, None, "Population aged 80+ (UN WPP)", "Oldest persons, 1 July"),
]
# Dependency ratios computed from the age groups: (ref_id, numerator ref_ids, name, description)
RATIO_DEFS = [
    ("unpop_dependency_ratio", ["unpop_pop_0_14", "unpop_pop_65plus"], "Total dependency ratio (UN WPP)",
     "Persons aged 0-14 and 65+ per 100 persons aged 15-64"),
    ("unpop_child_dependency_ratio", ["unpop_pop_0_14"], "Child dependency ratio (UN WPP)",
     "Persons aged 0-14 per 100 persons aged 15-64"),
    ("unpop_old_age_dependency_ratio", ["unpop_pop_65plus"], "Old-age dependency ratio (UN WPP)",
     "Persons aged 65+ per 100 persons aged 15-64"),
]


def fetch(name: str, cache: Path, refresh: bool) -> Path:
    """The WPP file from the cache directory, downloading it when missing (or when refresh)."""
    path = cache / name
    if path.exists() and not refresh:
        return path
    cache.mkdir(parents=True, exist_ok=True)
    url = f"{settings.unpop_url}/{name}"
    log.info("downloading %s", url)
    part = path.with_suffix(path.suffix + ".part")
    with httpx.stream("GET", url, timeout=httpx.Timeout(60, read=600), follow_redirects=True) as r:
        r.raise_for_status()
        with part.open("wb") as f:
            for chunk in r.iter_bytes():
                f.write(chunk)
    part.replace(path)
    return path


def read_rows(path: Path) -> Iterator[dict]:
    with gzip.open(path, "rt", encoding="utf-8-sig", newline="") as f:
        yield from csv.DictReader(f)


def country_rows(rows: Iterable[dict], first: int, last: int) -> Iterator[tuple[str, int, dict]]:
    """(iso3, year, row) of the country rows (aggregates such as regions and income groups have no ISO3)."""
    for row in rows:
        iso3, year = row.get("ISO3_code"), row.get("Time")
        if iso3 and year and row.get("Variant") == "Medium" and first <= int(year) <= last:
            yield iso3, int(year), row


def _number(text: str | None) -> float | None:
    try:
        return float(text) if text not in (None, "") else None
    except ValueError:
        return None


def indicator_values(rows: Iterable[tuple[str, int, dict]]) -> dict[str, dict[tuple[str, int], float]]:
    """ref_id -> {(iso3, year): value} for INDICATOR_DEFS, counts converted from thousands."""
    out: dict[str, dict] = defaultdict(dict)
    for iso3, year, row in rows:
        for ref_id, column, scale, *_ in INDICATOR_DEFS:
            value = _number(row.get(column))
            if value is not None:
                out[ref_id][(iso3, year)] = round(value * scale, 4)
    return out


def age_start(group: str) -> int:
    return int(group.rstrip("+").split("-")[0])


def age_values(rows: Iterable[tuple[str, int, dict]]) -> dict[str, dict[tuple[str, int], float]]:
    """ref_id -> {(iso3, year): value} for AGE_DEFS (persons) and RATIO_DEFS (per 100 aged 15-64)."""
    out: dict[str, dict] = defaultdict(lambda: defaultdict(float))
    for iso3, year, row in rows:
        total = _number(row.get("PopTotal"))
        if total is None:
            continue
        start = age_start(row["AgeGrp"])
        for ref_id, low, high, *_ in AGE_DEFS:
            if start >= low and (high is None or start <= high):
                out[ref_id][(iso3, year)] += total * THOUSANDS
    result = {ref_id: {k: round(v) for k, v in cells.items()} for ref_id, cells in out.items()}
    working = result.get("unpop_pop_15_64", {})
    for ref_id, parts, *_ in RATIO_DEFS:
        result[ref_id] = {key: round(100 * sum(result[p].get(key, 0) for p in parts) / base, 2)
                          for key, base in working.items() if base}
    return result


def write(ref: dict, cells: dict[tuple[str, int], float], countries: dict[str, str], file: str,
          first: int, last: int, dry_run: bool, seen: dict[str, set]) -> dict:
    today = datetime.date.today().isoformat()
    body = {"status": "active", "disagg_function": "none", "update_frequency": "yearly",
            "citation": CITATION.format(file=file, date=today)} | ref
    ref_id = body.pop("ref_id")
    items = []
    for (iso3, year), value in sorted(cells.items()):
        if geo_id := countries.get(iso3):
            items.append({"geo_id": geo_id, "year_ini": year, "value": value})
            seen["matched"].add(iso3)
        else:
            seen["unmatched"].add(iso3)
    years = sorted({i["year_ini"] for i in items})
    summary = {"ref_id": ref_id, "items": len(items), "countries": len({i["geo_id"] for i in items}),
               "years": f"{years[0]}-{years[-1]}" if years else None}
    if not dry_run:
        q.upsert_reference(ref_id, body)
        q.set_reference_source(ref_id, {"source": "un_population_division", "edition": EDITION, "file": file,
                                        "url": f"{settings.unpop_url}/{file}", "retrieved": today},
                               {"variant": "Medium", "estimates_to": LAST_ESTIMATE,
                                "projections_from": LAST_ESTIMATE + 1, "years": [first, last]})
        q.replace_items(ref_id, items)
    log.info("%s %s", "would write" if dry_run else "wrote", summary)
    return summary


def ref_body(ref_id, name, description, reftype, metric, aggre, parent) -> dict:
    return {"ref_id": ref_id, "name": name, "description": description, "reftype": reftype, "metric": metric,
            "aggre_function": aggre, "parent_id": parent}


def import_indicators(path: Path, countries, first, last, dry_run, seen) -> list:
    values = indicator_values(country_rows(read_rows(path), first, last))
    out = [write(ref_body(INDICATORS, "UN WPP demographic indicators",
                          "Demographic and societal indicators of the UN World Population Prospects 2024",
                          "vulnerability", "number", "none", None),
                 {}, countries, path.name, first, last, dry_run, seen)]
    for ref_id, _, _, name, description, reftype, metric, aggre, parent in INDICATOR_DEFS:
        out.append(write(ref_body(ref_id, name, description, reftype, metric, aggre, parent),
                         values.get(ref_id, {}), countries, path.name, first, last, dry_run, seen))
    return out


def import_ages(path: Path, countries, first, last, dry_run, seen) -> list:
    values = age_values(country_rows(read_rows(path), first, last))
    out = []
    for ref_id, _, _, name, description in AGE_DEFS:
        out.append(write(ref_body(ref_id, name, description, "exposure", "number", "sum", POPULATION),
                         values.get(ref_id, {}), countries, path.name, first, last, dry_run, seen))
    for ref_id, _, name, description in RATIO_DEFS:
        out.append(write(ref_body(ref_id, name, description, "vulnerability", "rate", "none", INDICATORS),
                         values.get(ref_id, {}), countries, path.name, first, last, dry_run, seen))
    return out


def run(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(prog="dix-ref-unpop",
                                description="Import UN World Population Prospects 2024 as references")
    p.add_argument("-d", "--datasets", default=",".join(DATASETS), help=f"comma-separated: {', '.join(DATASETS)}")
    p.add_argument("--from", dest="first", type=int, default=1950, help="first year (default 1950)")
    p.add_argument("--to", dest="last", type=int, default=2050,
                   help=f"last year (default 2050; after {LAST_ESTIMATE} values are medium-variant projections)")
    p.add_argument("--cache", default=str(Path(".cache") / "unpop"), help="where the WPP files are kept")
    p.add_argument("--refresh", action="store_true", help="download the WPP files again")
    p.add_argument("--dry-run", action="store_true", help="read and match, write nothing")
    a = p.parse_args(argv)
    logging.basicConfig(level=settings.log_level.upper(), format="%(asctime)s %(message)s", stream=sys.stdout)
    logging.getLogger("httpx").setLevel(logging.WARNING)
    chosen = [d.strip() for d in a.datasets.split(",") if d.strip()]
    if bad := set(chosen) - set(DATASETS):
        p.error(f"unknown datasets: {', '.join(sorted(bad))}")
    if not 1950 <= a.first <= a.last <= 2100:
        p.error("years must satisfy 1950 <= --from <= --to <= 2100")
    db.init_pool(settings.conninfo, 1, 4, "dix-ref-unpop")
    try:
        countries = q.country_units()
        seen: dict[str, set] = {"matched": set(), "unmatched": set()}
        result = []
        importers = {"indicators": import_indicators, "ages": import_ages}
        for dataset in chosen:
            path = fetch(FILES[dataset], Path(a.cache), a.refresh)
            result += importers[dataset](path, countries, a.first, a.last, a.dry_run, seen)
        print(json.dumps({"references": result, "countries_without_dix_region": sorted(seen["unmatched"]),
                          "dix_regions_without_data": sorted(set(countries) - seen["matched"])}, indent=1))
    finally:
        db.close_pool()

