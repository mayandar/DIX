# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: `dix-ref-wb360` - imports economic indicators of the World Bank
# World Development Indicators from the Data360 API (data360.worldbank.org,
# no key) as references per country and year: GDP (current, constant, per
# capita, PPP, growth), GNI, inflation, deflator, exchange rate, economic
# structure, investment, aid, remittances, poverty and inequality, labour and
# urbanisation. These normalise disaster losses (e.g. loss as % of GDP,
# local currency to USD). Every run replaces the values of the references it
# imports. Fetching and reshaping are SQL-free; writes go through queries.py.

import argparse
import datetime
import json
import logging
import sys
import time
from collections.abc import Iterable, Iterator

import httpx
from dix_common import db

from dix_ref import queries as q
from dix_ref.config import settings

log = logging.getLogger("dix_ref.wb360")

DATABASE = "WB_WDI"
GROUP = "wb_economic_indicators"
CITATION = ("World Bank, World Development Indicators ({code}), via Data360 "
            "https://data360.worldbank.org (retrieved {date})")
# (WDI code, ref_id, name, description, reftype, metric, aggre_function)
INDICATORS = [
    ("NY.GDP.MKTP.CD", "wb_gdp_usd", "GDP, current US$ (World Bank)",
     "Gross domestic product at purchaser's prices, current US dollars", "economic", "monetary", "sum"),
    ("NY.GDP.MKTP.KD", "wb_gdp_const_usd", "GDP, constant 2015 US$ (World Bank)",
     "Gross domestic product, constant 2015 US dollars", "economic", "monetary", "sum"),
    ("NY.GDP.PCAP.CD", "wb_gdp_per_capita_usd", "GDP per capita, current US$ (World Bank)",
     "GDP divided by midyear population, current US dollars", "economic", "monetary", "none"),
    ("NY.GDP.PCAP.PP.CD", "wb_gdp_per_capita_ppp", "GDP per capita, PPP (World Bank)",
     "GDP per capita, purchasing power parity, current international dollars", "economic", "monetary", "none"),
    ("NY.GDP.MKTP.KD.ZG", "wb_gdp_growth", "GDP growth (World Bank)",
     "Annual growth of GDP at constant prices, percent", "economic", "percentage", "none"),
    ("NY.GNP.PCAP.CD", "wb_gni_per_capita_atlas", "GNI per capita, Atlas method (World Bank)",
     "Gross national income per capita, Atlas method, current US dollars", "economic", "monetary", "none"),
    ("FP.CPI.TOTL.ZG", "wb_inflation_cpi", "Inflation, consumer prices (World Bank)",
     "Annual change of the consumer price index, percent", "economic", "percentage", "none"),
    ("NY.GDP.DEFL.ZS", "wb_gdp_deflator", "GDP deflator (World Bank)",
     "GDP deflator index, base year varies by country", "economic", "rate", "none"),
    ("PA.NUS.FCRF", "wb_exchange_rate", "Official exchange rate (World Bank)",
     "Local currency units per US dollar, period average", "economic", "rate", "none"),
    ("NV.AGR.TOTL.ZS", "wb_agriculture_gdp", "Agriculture, forestry and fishing, % of GDP (World Bank)",
     "Value added, percent of GDP", "economic", "percentage", "none"),
    ("NV.IND.TOTL.ZS", "wb_industry_gdp", "Industry (incl. construction), % of GDP (World Bank)",
     "Value added, percent of GDP", "economic", "percentage", "none"),
    ("NV.SRV.TOTL.ZS", "wb_services_gdp", "Services, % of GDP (World Bank)",
     "Value added, percent of GDP", "economic", "percentage", "none"),
    ("NE.GDI.TOTL.ZS", "wb_capital_formation_gdp", "Gross capital formation, % of GDP (World Bank)",
     "Investment in fixed assets and inventories, percent of GDP", "economic", "percentage", "none"),
    ("GC.XPN.TOTL.GD.ZS", "wb_gov_expense_gdp", "Government expense, % of GDP (World Bank)",
     "Central government expense, percent of GDP", "economic", "percentage", "none"),
    ("DT.ODA.ODAT.CD", "wb_oda_received_usd", "Net ODA received, current US$ (World Bank)",
     "Net official development assistance and official aid received", "economic", "monetary", "sum"),
    ("BX.TRF.PWKR.DT.GD.ZS", "wb_remittances_gdp", "Personal remittances received, % of GDP (World Bank)",
     "Personal transfers and compensation of employees, percent of GDP", "economic", "percentage", "none"),
    ("SI.POV.DDAY", "wb_poverty_international", "Poverty headcount, international line (World Bank)",
     "Population below the international poverty line (2021 PPP), percent", "vulnerability", "percentage", "none"),
    ("SI.POV.NAHC", "wb_poverty_national", "Poverty headcount, national lines (World Bank)",
     "Population below the national poverty lines, percent", "vulnerability", "percentage", "none"),
    ("SI.POV.GINI", "wb_gini", "Gini index (World Bank)",
     "Income or consumption inequality, 0 (equal) to 100", "vulnerability", "rate", "none"),
    ("SL.UEM.TOTL.ZS", "wb_unemployment", "Unemployment, % of labour force (World Bank)",
     "Modelled ILO estimate, percent of the labour force", "vulnerability", "percentage", "none"),
    ("SL.AGR.EMPL.ZS", "wb_agriculture_employment", "Employment in agriculture, % (World Bank)",
     "Modelled ILO estimate, percent of total employment", "vulnerability", "percentage", "none"),
    ("SP.URB.TOTL.IN.ZS", "wb_urban_population_pct", "Urban population, % (World Bank)",
     "Population living in urban areas (national definitions), percent", "exposure", "percentage", "none"),
]


class Data360:
    """Data360 /data client: 1,000 observations a page, followed by `skip`."""

    def __init__(self, base: str, page: int = 1000, interval: float = 0.2):
        self.base, self.page, self.interval = base.rstrip("/"), page, interval
        self.http = httpx.Client(timeout=httpx.Timeout(30, read=120))

    def _get(self, params: dict) -> dict:
        for attempt in range(5):
            r = self.http.get(f"{self.base}/data", params=params)
            if r.status_code in (429, 500, 502, 503, 504) and attempt < 4:
                time.sleep(2 ** attempt * 2)
                continue
            r.raise_for_status()
            time.sleep(self.interval)
            return r.json()
        raise RuntimeError("unreachable")

    def series(self, code: str) -> Iterator[dict]:
        params = {"DATABASE_ID": DATABASE, "INDICATOR": series_id(code), "skip": 0}
        while True:
            body = self._get(params)
            rows = body.get("value") or []
            yield from rows
            params["skip"] += len(rows)
            if not rows or params["skip"] >= body.get("count", 0):
                return


def series_id(code: str) -> str:
    """WDI code -> Data360 indicator id (NY.GDP.MKTP.CD -> WB_WDI_NY_GDP_MKTP_CD)."""
    return f"{DATABASE}_{code.replace('.', '_')}"


def observations(rows: Iterable[dict], first: int, last: int) -> dict[tuple[str, int], float]:
    """{(iso3, year): value} of annual, all-population observations, scaled by UNIT_MULT."""
    out = {}
    for row in rows:
        if row.get("FREQ") not in (None, "A") or row.get("SEX") not in (None, "_T") or row.get("AGE") not in (None, "_T"):
            continue
        if row.get("COMP_BREAKDOWN_1") not in (None, "_Z", "_T"):
            continue
        try:
            year, value = int(str(row["TIME_PERIOD"])[:4]), float(row["OBS_VALUE"])
        except (KeyError, TypeError, ValueError):
            continue
        if first <= year <= last:
            out[(row["REF_AREA"], year)] = value * 10 ** int(row.get("UNIT_MULT") or 0)
    return out


def write(ref: dict, cells: dict[tuple[str, int], float], countries: dict[str, str], code: str | None,
          dry_run: bool, seen: dict[str, set]) -> dict:
    today = datetime.date.today().isoformat()
    body = {"status": "active", "disagg_function": "none", "update_frequency": "yearly", "parent_id": GROUP,
            "citation": CITATION.format(code=code or DATABASE, date=today)} | ref
    ref_id = body.pop("ref_id")
    items, skipped = [], set()
    for (area, year), value in sorted(cells.items()):
        if geo_id := countries.get(area):
            items.append({"geo_id": geo_id, "year_ini": year, "value": value})
            seen["matched"].add(area)
        else:
            skipped.add(area)  # World Bank aggregates (WLD, AFE...) and areas without a DIX region
    years = sorted({i["year_ini"] for i in items})
    summary = {"ref_id": ref_id, "items": len(items), "countries": len({i["geo_id"] for i in items}),
               "years": f"{years[0]}-{years[-1]}" if years else None}
    if not dry_run:
        q.upsert_reference(ref_id, body)
        q.set_reference_source(ref_id, {"source": "world_bank_data360", "database": DATABASE, "indicator": code,
                                        "series": series_id(code) if code else None,
                                        "url": settings.wb360_url, "retrieved": today}, None)
        q.replace_items(ref_id, items)
    log.info("%s %s", "would write" if dry_run else "wrote", summary)
    return summary


def run(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(prog="dix-ref-wb360",
                                description="Import World Bank WDI economic indicators (Data360) as references")
    p.add_argument("-i", "--indicators", help="comma-separated ref_ids or WDI codes (default: all "
                                              f"{len(INDICATORS)})")
    p.add_argument("--from", dest="first", type=int, default=1960, help="first year (default 1960)")
    p.add_argument("--to", dest="last", type=int, default=datetime.date.today().year)
    p.add_argument("--dry-run", action="store_true", help="fetch and match, write nothing")
    p.add_argument("--list", action="store_true", help="list the indicators and stop")
    a = p.parse_args(argv)
    if a.list:
        for code, ref_id, name, *_ in INDICATORS:
            print(f"{ref_id:28} {code:22} {name}")
        return
    chosen = INDICATORS
    if a.indicators:
        wanted = {w.strip() for w in a.indicators.split(",") if w.strip()}
        chosen = [d for d in INDICATORS if d[0] in wanted or d[1] in wanted]
        if bad := wanted - {d[0] for d in chosen} - {d[1] for d in chosen}:
            p.error(f"unknown indicators: {', '.join(sorted(bad))} (see --list)")
    logging.basicConfig(level=settings.log_level.upper(), format="%(asctime)s %(message)s", stream=sys.stdout)
    logging.getLogger("httpx").setLevel(logging.WARNING)
    db.init_pool(settings.conninfo, 1, 4, "dix-ref-wb360")
    try:
        countries = q.country_units()
        seen: dict[str, set] = {"matched": set()}
        api = Data360(settings.wb360_url)
        result = [write({"ref_id": GROUP, "name": "World Bank economic indicators",
                         "description": "World Development Indicators used to normalise disaster losses "
                                        "and describe economic vulnerability", "reftype": "economic",
                         "metric": "number", "aggre_function": "none", "parent_id": None},
                        {}, countries, None, a.dry_run, seen)]
        for code, ref_id, name, description, reftype, metric, aggre in chosen:
            cells = observations(api.series(code), a.first, a.last)
            result.append(write({"ref_id": ref_id, "name": name, "description": description, "reftype": reftype,
                                 "metric": metric, "aggre_function": aggre}, cells, countries, code, a.dry_run, seen))
        print(json.dumps({"references": result,
                          "dix_regions_without_data": sorted(set(countries) - seen["matched"])}, indent=1))
    finally:
        db.close_pool()
