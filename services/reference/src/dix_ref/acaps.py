# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: `dix-ref-acaps` - imports ACAPS datasets (api.acaps.org) as
# references: INFORM Severity Index and humanitarian access scores (monthly,
# per country), access events (per admin 1 and country, per year), the
# country indicators behind INFORM Severity and the ACAPS risk list. Every
# run replaces the values of the references it imports. Fetching and
# reshaping are SQL-free; writes go through queries.py.

import argparse
import datetime
import difflib
import json
import logging
import re
import sys
import time
from collections import defaultdict
from collections.abc import Iterable, Iterator

import httpx
from dix_common import db

from dix_ref import csv_import as ci
from dix_ref import queries as q
from dix_ref.config import settings

log = logging.getLogger("dix_ref.acaps")

MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
FIRST_MONTH = (2019, 1)  # INFORM Severity starts in January 2019
CITATION = "ACAPS, {dataset}, https://api.acaps.org (retrieved {date})"

# Monthly per-crisis datasets: (ref_id, name, field, description) - the first is the parent.
SEVERITY = [
    ("acaps_isi", "INFORM Severity Index (ACAPS)", "INFORM Severity Index",
     "Severity of the humanitarian crisis in the country, 0-10 (higher is worse)"),
    ("acaps_isi_category", "INFORM Severity category (ACAPS)", "INFORM Severity category (numeric)",
     "1 Very low, 2 Low, 3 Medium, 4 High, 5 Very high"),
    ("acaps_isi_impact", "INFORM Severity - impact of the crisis (ACAPS)", "Impact of the crisis",
     "Geographical and human impact, 0-10"),
    ("acaps_isi_conditions", "INFORM Severity - conditions of affected people (ACAPS)",
     "Conditions of affected people", "People in need and concentration of conditions, 0-10"),
    ("acaps_isi_complexity", "INFORM Severity - complexity (ACAPS)", "Complexity",
     "Society and safety, operating environment, 0-10"),
    ("acaps_isi_pin", "INFORM Severity - people in need score (ACAPS)", "People in need",
     "Score of the number of people in need, 0-10"),
]
ACCESS = [
    ("acaps_access", "Humanitarian access constraints (ACAPS)", "ACCESS",
     "ACAPS Humanitarian Access score, 0 no constraints to 5 extreme constraints"),
    ("acaps_access_p1", "Access of relief actors to people in need (ACAPS)", "P1",
     "Pillar 1 of the access score, 0-5"),
    ("acaps_access_p2", "Access of people in need to aid (ACAPS)", "P2", "Pillar 2 of the access score, 0-5"),
    ("acaps_access_p3", "Security and physical constraints (ACAPS)", "P3", "Pillar 3 of the access score, 0-5"),
]
DATASETS = ["severity", "access", "events", "indicators", "risks"]
# ACAPS codes that differ from DIX region ids
ISO3_ALIASES = {"RKS": "XKX"}


# ---------------------------------------------------------------- client

class Acaps:
    """Token-authenticated client; follows `next` pages and keeps under ACAPS's 60 requests a minute."""

    def __init__(self, base: str, user: str, password: str, interval: float = 1.05):
        self.base = base.rstrip("/")
        self.interval = interval
        self.http = httpx.Client(timeout=60)
        self._last = 0.0
        r = self.http.post(f"{self.base}/token-auth/", json={"username": user, "password": password})
        if r.status_code != 200:
            raise SystemExit(f"ACAPS authentication failed ({r.status_code}): {r.text[:200]}")
        self.http.headers["Authorization"] = f"Token {r.json()['token']}"

    def _get(self, url: str) -> dict:
        for attempt in range(5):
            wait = self.interval - (time.monotonic() - self._last)
            if wait > 0:
                time.sleep(wait)
            self._last = time.monotonic()
            r = self.http.get(url)
            if r.status_code == 429:
                time.sleep(float(r.headers.get("Retry-After") or 60))
                continue
            if r.status_code == 400:
                return {"results": []}  # a month the dataset does not cover
            r.raise_for_status()
            return r.json()
        raise RuntimeError(f"ACAPS kept throttling {url}")

    def all(self, path: str) -> Iterator[dict]:
        url: str | None = f"{self.base}/{path.lstrip('/')}"
        while url:
            page = self._get(url)
            yield from page.get("results") or []
            url = page.get("next")


def month_labels(first: tuple[int, int], today: datetime.date) -> list[tuple[int, int, str]]:
    """(year, month, 'Oct2026') from `first` to this month."""
    out, (y, m) = [], first
    while (y, m) <= (today.year, today.month):
        out.append((y, m, f"{MONTHS[m - 1]}{y}"))
        y, m = (y + 1, 1) if m == 12 else (y, m + 1)
    return out


# --------------------------------------------------------------- reshaping

def _number(value) -> float | None:
    try:
        return None if value is None or value == "" else float(value)
    except (TypeError, ValueError):
        return None


def country_crisis(rows: list[dict]) -> dict[str, dict]:
    """
    One crisis row per country: the one ACAPS flags `country_level` = Yes
    (the only crisis, or the 'Multiple crises in ...' aggregate); without
    that flag (early months), the most severe crisis of the country.
    """
    best: dict[str, tuple[int, float, dict]] = {}
    for r in rows:
        iso3s = r.get("iso3") or []
        if len(iso3s) != 1:
            continue  # regional crises have no single country value
        rank = 1 if r.get("country_level") == "Yes" else 0
        score = _number(r.get("INFORM Severity Index")) or _number(r.get("ACCESS")) or 0.0
        if iso3s[0] not in best or (rank, score) > best[iso3s[0]][:2]:
            best[iso3s[0]] = (rank, score, r)
    return {iso3: row for iso3, (_, _, row) in best.items()}


def latest_per_year(monthly: dict[tuple[str, int, int], dict]) -> dict[tuple[str, int], dict]:
    """
    {(iso3, year, month): {"value", "crisis_id"}} -> one item per country and
    year: the latest month's value, with the whole monthly series kept in
    categories (references hold one value per year).
    """
    out: dict[tuple[str, int], dict] = {}
    for (iso3, year, month), cell in sorted(monthly.items()):
        item = out.setdefault((iso3, year), {"categories": {"monthly": {}}})
        item["categories"]["monthly"][f"{year}-{month:02d}"] = cell["value"]
        item.update(value=cell["value"], months=str(month))
        item["categories"]["crisis_id"] = cell.get("crisis_id")
    return out


def monthly_scores(snapshots: Iterable[tuple[int, int, list[dict]]], fields: list[str]) -> dict[str, dict]:
    """Per field: {(iso3, year, month): {"value", "crisis_id"}} from the monthly snapshots."""
    out: dict[str, dict] = {f: {} for f in fields}
    for year, month, rows in snapshots:
        for iso3, row in country_crisis(rows).items():
            for f in fields:
                v = _number(row.get(f))
                if v is not None:
                    out[f][(iso3, year, month)] = {"value": v, "crisis_id": row.get("crisis_id")}
    return out


def year_of(*dates) -> int | None:
    """Year of the first date given, if plausible (ACAPS has typos such as 2205)."""
    for d in dates:
        m = re.match(r"^(\d{4})-\d{2}", str(d or ""))
        if m and 1990 <= int(m.group(1)) <= datetime.date.today().year + 1:
            return int(m.group(1))
    return None


def close_match(name: str, names: dict[str, str]) -> str | None:
    """
    The geo_id of the one unit whose normalized name is a close spelling of
    `name`: the same without spaces ('Homa Bay' ~ 'HOMABAY'), or the same
    number of words, each close ('Tillabery' ~ 'TILLABERI', 'Sind' ~ 'Sindh',
    but not 'Centre-Ouest' ~ 'Centre-Est'). None when several units are that close.
    """
    def ratio(a: str, b: str) -> float:
        return difflib.SequenceMatcher(None, a, b).ratio()

    norm = ci.normalize(name)
    words = norm.split()
    ids = set()
    for candidate, geo_id in names.items():
        other = candidate.split()
        if candidate.replace(" ", "") == norm.replace(" ", "") or (
                len(other) == len(words) and ratio(norm, candidate) >= 0.88
                and all(ratio(a, b) >= 0.8 for a, b in zip(words, other))):
            ids.add(geo_id)
    return ids.pop() if len(ids) == 1 else None


def indicator_values(rows: Iterable[dict]) -> tuple[dict[str, dict[tuple[str, int], dict]], int]:
    """country-log -> {indicator: {(iso3, year): item}}, the latest entry of each year; and rows without a date."""
    out: dict[str, dict] = defaultdict(dict)
    undated = 0
    for r in sorted(rows, key=lambda r: (str(r.get("date") or ""), r.get("id") or 0)):
        value = _number(r.get("value"))
        if value is None or not r.get("iso3") or not r.get("indicator"):
            continue
        # `year` is the period the value covers ('2019' or '2006-2018'); else the year of the entry
        year, year_end = ci.parse_year(r["year"]) if r.get("year") else (year_of(r.get("date")), None)
        if not year:
            undated += 1
            continue
        out[r["indicator"].strip()][(r["iso3"], year)] = {
            "value": value, "year_end": year_end, "months": None, "categories": {"date": r.get("date")}}
    return dict(out), undated


def event_counts(events: Iterable[dict]) -> dict[tuple[str, str | None, int], dict]:
    """
    Access events -> {(iso3, adm1 name or None for the country, year): counts}:
    every event counts once in each of its countries and once in each named
    admin 1; categories split the count by ACAPS indicator.
    """
    out: dict = {}

    def add(key, indicators, event_id):
        cell = out.setdefault(key, {"value": 0, "categories": {"by_indicator": defaultdict(int)}, "ids": set()})
        if event_id in cell["ids"]:
            return
        cell["ids"].add(event_id)
        cell["value"] += 1
        for ind in indicators:
            cell["categories"]["by_indicator"][ind.strip()] += 1

    for e in events:
        year = year_of(e.get("event_date"), e.get("source_date"))
        if not year:
            continue
        indicators = e.get("indicator") or []
        for iso3 in e.get("iso3") or []:
            add((iso3, None, year), indicators, e.get("event_id"))
            if not e.get("country_wide"):
                for name in e.get("adm1_name") or []:
                    if name and name.strip():
                        add((iso3, name.strip(), year), indicators, e.get("event_id"))
    for cell in out.values():
        cell.pop("ids")
        cell["categories"]["by_indicator"] = dict(cell["categories"]["by_indicator"])
    return out


RISK_LEVELS = {"low": 1, "medium": 2, "high": 3}


def risk_items(risks: Iterable[dict]) -> dict[tuple[str, int], dict]:
    """Risk list -> per country and year entered: number of risks, the risks themselves in categories."""
    out: dict = {}
    for r in risks:
        year = year_of(r.get("date_entered"))
        if not year:
            continue
        for iso3 in r.get("iso3") or []:
            cell = out.setdefault((iso3, year), {"value": 0, "months": None, "categories": {"risks": []}})
            cell["value"] += 1
            cell["categories"]["risks"].append({
                k: r.get(k) for k in ("risk_id", "risk_title", "risk_type", "geographic_level", "probability",
                                      "impact", "risk_level", "status", "date_entered", "crisis_id")})
    for cell in out.values():
        cell["categories"]["highest_level"] = max(
            (RISK_LEVELS.get(str(x.get("risk_level") or "").lower(), 0) for x in cell["categories"]["risks"]),
            default=0) or None
    return out


def slug(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "_", ci.normalize(text)).strip("_")[:40]


# ------------------------------------------------------------------ import

class Places:
    """ACAPS iso3 / admin 1 names -> geo_ids (country unit of the region, level 1 units by name)."""

    def __init__(self):
        self.countries = q.country_units()
        self._matchers: dict[str, ci.GeoMatcher] = {}
        self._names: dict[str, dict[str, str]] = {}
        self.unmatched: dict[str, set] = defaultdict(set)

    def country(self, iso3: str) -> str | None:
        geo_id = self.countries.get(ISO3_ALIASES.get(iso3, iso3))
        if not geo_id:
            self.unmatched["countries"].add(iso3)
        return geo_id

    def adm1(self, iso3: str, name: str) -> str | None:
        iso3 = ISO3_ALIASES.get(iso3, iso3)
        if iso3 not in self.countries:
            return None
        if iso3 not in self._matchers:
            units = [u for u in q.region_units(iso3) if u["level"] == 1]
            self._matchers[iso3] = ci.GeoMatcher(units)
            self._names[iso3] = {n: u["geo_id"] for u in units
                                 for n in (ci.normalize(u.get(k)) for k in ("name", "label", "fullname")) if n}
        found = [c for c in self._matchers[iso3].match(name, level=1) if c["match_rank"] <= 1]
        if not found and (geo_id := close_match(name, self._names[iso3])):
            return geo_id
        if len(found) != 1:
            self.unmatched[f"{iso3} admin 1"].add(name)
            return None
        return found[0]["geo_id"]


def write(ref: dict, items: list[dict], dataset: str, endpoint: str, dry_run: bool) -> dict:
    today = datetime.date.today().isoformat()
    body = {"description": None, "reftype": "vulnerability", "metric": "number", "status": "active",
            "aggre_function": "none", "disagg_function": "none", "update_frequency": "monthly",
            "parent_id": None, "citation": CITATION.format(dataset=dataset, date=today)} | ref
    ref_id = body.pop("ref_id")
    years = sorted({i["year_ini"] for i in items})
    summary = {"ref_id": ref_id, "items": len(items), "years": f"{years[0]}-{years[-1]}" if years else None}
    if not dry_run:
        q.upsert_reference(ref_id, body)
        q.set_reference_source(ref_id, {"source": "acaps", "dataset": dataset, "endpoint": endpoint,
                                        "retrieved": today}, None)
        q.replace_items(ref_id, items)
    log.info("%s %s", "would write" if dry_run else "wrote", summary)
    return summary


def to_items(cells: dict[tuple, dict], place) -> list[dict]:
    out = []
    for key, cell in cells.items():
        geo_id = place(key)
        if geo_id:
            out.append({"geo_id": geo_id, "year_ini": key[-1], "year_end": cell.get("year_end"), "months": cell.get("months"),
                        "value": cell["value"], "categories": cell.get("categories")})
    return out


def import_monthly(api: Acaps, places: Places, dataset: str, path: str, defs: list, first, dry_run: bool) -> list:
    snapshots = []
    for year, month, label in month_labels(first, datetime.date.today()):
        rows = list(api.all(f"{path}/{label}/"))
        if rows:
            snapshots.append((year, month, rows))
    log.info("%s: %d months", dataset, len(snapshots))
    scores = monthly_scores(snapshots, [d[2] for d in defs])
    parent = defs[0][0]
    out = []
    for ref_id, name, field, description in defs:
        cells = latest_per_year(scores[field])
        items = to_items(cells, lambda k: places.country(k[0]))
        out.append(write({"ref_id": ref_id, "name": name, "description": description,
                          "parent_id": None if ref_id == parent else parent},
                         items, dataset, f"{path}/{{date}}/", dry_run))
    return out


def import_events(api: Acaps, places: Places, dry_run: bool) -> list:
    counts = event_counts(api.all("humanitarian-access/events/"))
    items = to_items(counts, lambda k: places.country(k[0]) if k[1] is None else places.adm1(k[0], k[1]))
    return [write({"ref_id": "acaps_access_events", "name": "Humanitarian access events (ACAPS)",
                   "description": "Humanitarian access events reported by ACAPS per year, by admin 1 and country "
                                  "(an event naming several admin 1 counts in each)",
                   "aggre_function": "sum", "update_frequency": "daily"},
                  items, "Humanitarian Access events", "humanitarian-access/events/", dry_run)]


def import_indicators(api: Acaps, places: Places, dry_run: bool) -> list:
    values, undated = indicator_values(api.all("inform-severity-index/country-log/"))
    if undated:
        log.info("country indicators: %d entries without a date skipped", undated)
    parent = "acaps_country_indicators"
    out = [write({"ref_id": parent, "name": "ACAPS country indicators",
                  "description": "Country indicators used by the INFORM Severity Index (complexity dimension)",
                  "update_frequency": "yearly"}, [], "INFORM Severity country log",
                 "inform-severity-index/country-log/", dry_run)]
    for indicator, cells in sorted(values.items()):
        items = to_items(cells, lambda k: places.country(k[0]))
        out.append(write({"ref_id": f"acaps_ci_{slug(indicator)}", "name": f"{indicator} (ACAPS)",
                          "reftype": "geographic" if "area" in indicator.lower() else "vulnerability",
                          "update_frequency": "yearly", "parent_id": parent},
                         items, "INFORM Severity country log", "inform-severity-index/country-log/", dry_run))
    return out


def import_risks(api: Acaps, places: Places, dry_run: bool) -> list:
    items = to_items(risk_items(api.all("risk-list/")), lambda k: places.country(k[0]))
    return [write({"ref_id": "acaps_risks", "name": "Risks identified by ACAPS",
                   "description": "Number of risks ACAPS entered in its risk list per country and year; "
                                  "categories list each risk (probability, impact, level, status)",
                   "update_frequency": "weekly"}, items, "Risk list", "risk-list/", dry_run)]


def run(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(prog="dix-ref-acaps", description=__doc__ or "Import ACAPS datasets as references")
    p.add_argument("-d", "--datasets", default=",".join(DATASETS), help=f"comma-separated: {', '.join(DATASETS)}")
    p.add_argument("--from", dest="first", default=f"{FIRST_MONTH[0]}-{FIRST_MONTH[1]:02d}",
                   help="first month for severity/access (YYYY-MM)")
    p.add_argument("--dry-run", action="store_true", help="fetch and match, write nothing")
    a = p.parse_args(argv)
    logging.basicConfig(level=settings.log_level.upper(), format="%(asctime)s %(message)s", stream=sys.stdout)
    logging.getLogger("httpx").setLevel(logging.WARNING)
    chosen = [d.strip() for d in a.datasets.split(",") if d.strip()]
    if bad := set(chosen) - set(DATASETS):
        p.error(f"unknown datasets: {', '.join(sorted(bad))}")
    if not (settings.acaps_user and settings.acaps_password):
        p.error("set ACAPS_USER and ACAPS_PASSWORD in .env")
    first = tuple(int(x) for x in a.first.split("-"))
    db.init_pool(settings.conninfo, 1, 4, "dix-ref-acaps")
    try:
        api = Acaps(settings.acaps_url, settings.acaps_user, settings.acaps_password)
        places = Places()
        result = []
        if "severity" in chosen:
            result += import_monthly(api, places, "INFORM Severity Index", "inform-severity-index", SEVERITY,
                                     first, a.dry_run)
        if "access" in chosen:
            result += import_monthly(api, places, "Humanitarian Access", "humanitarian-access", ACCESS,
                                     first, a.dry_run)
        if "events" in chosen:
            result += import_events(api, places, a.dry_run)
        if "indicators" in chosen:
            result += import_indicators(api, places, a.dry_run)
        if "risks" in chosen:
            result += import_risks(api, places, a.dry_run)
        print(json.dumps({"references": result,
                          "unmatched": {k: sorted(v) for k, v in places.unmatched.items()}}, indent=1))
    finally:
        db.close_pool()
