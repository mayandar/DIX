# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Excel export of the records matching an analysis query - the same
# records as /analysis/{target}/records (analysis.matching_records_sql), with
# everything stored for them: one sheet per record table (records with their
# headline impacts, human effects, damages by sector and asset, disruptions,
# hazards, geography) plus an "About" sheet with the query. The matching ids go
# to a temporary table once; each sheet streams its rows into XlsxWriter in
# constant-memory mode, so a large region does not build the workbook in memory.

import datetime
import os
import tempfile
from collections.abc import Iterable

import xlsxwriter
from dix_common.db import pool
from dix_common.sql import EVENT_DATE_EXPR
from psycopg.rows import tuple_row

from dix_dmg import analysis as an
from dix_dmg.config import settings

EXCEL_MAX_ROWS = 1_048_576          # a sheet's rows, header included
EXCEL_MAX_TEXT = 32_767             # characters in one cell
EXCEL_EPOCH = datetime.date(1899, 12, 30)       # day 0 of Excel's 1900 date system
EXCEL_EPOCH_DT = datetime.datetime(1899, 12, 30)
# Larger selections take minutes to write (XlsxWriter is pure Python, ~150k cells a second) and would
# outlast the dashboard proxy's timeout: such queries are refused with a message to narrow them.
MAX_EXPORT_RECORDS = 250_000

# (header, width, kind) per column; kind: text | int | num | date | datetime | bool
Column = tuple[str, int, str]

RECORDS_COLUMNS: list[Column] = [
    ("Region", 8, "text"), ("Serial", 14, "text"), ("Event date", 11, "date"),
    ("Year (reported)", 8, "int"), ("Month (reported)", 8, "int"), ("Day (reported)", 8, "int"),
    ("Duration (days)", 9, "int"),
    ("Hazards", 30, "text"), ("HIP codes", 14, "text"), ("Places", 40, "text"), ("Geography codes", 22, "text"),
    ("Deaths", 9, "num"), ("Missing", 9, "num"), ("Injured", 9, "num"),
    ("Directly affected", 10, "num"), ("Indirectly affected", 10, "num"), ("Evacuated", 10, "num"),
    ("Relocated", 10, "num"), ("Displaced", 10, "num"), ("Other human effects", 10, "num"),
    ("Assets destroyed", 10, "num"), ("Assets damaged", 10, "num"), ("Economic value of assets", 12, "num"),
    ("Economic loss (US$, reported)", 14, "num"), ("Economic loss (local currency, reported)", 14, "num"),
    ("Other losses (reported)", 30, "text"), ("Other losses given", 8, "bool"),
    ("Sources", 40, "text"), ("Comments", 40, "text"), ("Status", 10, "text"),
    ("Created", 17, "datetime"), ("Updated", 17, "datetime"), ("Card version", 8, "text"),
    ("External id", 14, "text"), ("Record UUID", 36, "text"),
]
RECORDS_SQL = f"""
WITH hz AS (
    SELECT gr.record_id, string_agg(COALESCE(g.fullname, g.name), '; ' ORDER BY g.code) AS hazards,
           string_agg(g.code, '; ' ORDER BY g.code) AS hip_codes
    FROM xr JOIN dmg.groupsrecord gr ON gr.record_id = xr.rec_uuid
    JOIN dmg.groups g ON g.id = gr.grp_id AND g.cat_id = %(cat)s
    GROUP BY gr.record_id
), pl AS (
    SELECT gg.record_id, string_agg(COALESCE(ld.fullname, ld.name, gg.geogra_id), '; ' ORDER BY gg.geogra_id) AS places,
           string_agg(gg.geogra_id, '; ' ORDER BY gg.geogra_id) AS geo_codes
    FROM xr JOIN dmg.georecord gg ON gg.record_id = xr.rec_uuid
    LEFT JOIN geo.layer_data ld ON ld.guuid = gg.geogra_id
    GROUP BY gg.record_id
)
SELECT r.reg_id, r.serial, {EVENT_DATE_EXPR} AS event_date, r.year, r.month, r.day, r.duration,
       hz.hazards, hz.hip_codes, pl.places, pl.geo_codes,
       i.deaths, i.missing, i.injured, i.directaffected, i.indirectaffected, i.evacuated,
       i.relocated, i.displaced, i.otherhuman, i.assets_destroyed, i.assets_damaged, i.economic_assets,
       r.eff_econusd, r.eff_econlcu, r.eff_other, r.eff_withother,
       r.sources, r.comments, r.status::text, r.created, r.updated, r.card_version, r.extid, r.rec_uuid
FROM xr JOIN dmg.records r ON r.rec_uuid = xr.rec_uuid
LEFT JOIN dmg.record_impacts i ON i.record_id = r.rec_uuid
LEFT JOIN hz ON hz.record_id = r.rec_uuid
LEFT JOIN pl ON pl.record_id = r.rec_uuid
ORDER BY xr.n"""

HUMAN_COLUMNS: list[Column] = [
    ("Region", 8, "text"), ("Serial", 14, "text"), ("Event date", 11, "date"),
    ("Effect id", 16, "text"), ("Effect", 34, "text"), ("Effect type", 14, "text"),
    ("Defined by", 10, "text"), ("Value", 10, "num"), ("withaffect", 8, "bool"), ("Record UUID", 36, "text"),
]
HUMAN_SQL = f"""
SELECT r.reg_id, r.serial, {EVENT_DATE_EXPR} AS event_date, h.humaneff_id,
       COALESCE(he.name, he.description, h.humaneff_id) AS effect, he.type::text AS effect_type,
       CASE WHEN h.humaneff_id LIKE '%%=%%' THEN 'region' ELSE 'standard' END AS defined_by,
       h.value, h.withaffect, r.rec_uuid
FROM xr JOIN dmg.records r ON r.rec_uuid = xr.rec_uuid
JOIN dmg.human h ON h.record_id = r.rec_uuid
LEFT JOIN dmg.humaneff he ON he.id = h.humaneff_id
ORDER BY xr.n, h.humaneff_id"""

DAMAGES_COLUMNS: list[Column] = [
    ("Region", 8, "text"), ("Serial", 14, "text"), ("Event date", 11, "date"),
    ("Sector id", 9, "text"), ("Sector", 26, "text"), ("Asset id", 12, "text"), ("Asset", 30, "text"),
    ("Kind", 9, "text"), ("Unit", 12, "text"),
    ("Total", 10, "num"), ("Damaged", 10, "num"), ("Destroyed", 10, "num"), ("Economic value", 12, "num"),
    ("External id", 14, "text"), ("Record UUID", 36, "text"),
]
DAMAGES_SQL = f"""
SELECT r.reg_id, r.serial, {EVENT_DATE_EXPR} AS event_date, a.sector_id, s.name AS sector,
       d.asset_id, a.name AS asset, a.kind, a.measure,
       d.total, d.damaged, d.destroyed, d.economic, d.extid, r.rec_uuid
FROM xr JOIN dmg.records r ON r.rec_uuid = xr.rec_uuid
JOIN dmg.damages d ON d.record_id = r.rec_uuid
LEFT JOIN dmg.assets a ON a.id = d.asset_id
LEFT JOIN dmg.sectors s ON s.id = a.sector_id
ORDER BY xr.n, a.sector_id, d.asset_id"""

DISRUPTIONS_COLUMNS: list[Column] = [
    ("Region", 8, "text"), ("Serial", 14, "text"), ("Event date", 11, "date"),
    ("Sector id", 9, "text"), ("Sector", 30, "text"), ("Disruptions", 10, "int"),
    ("External id", 14, "text"), ("Record UUID", 36, "text"),
]
DISRUPTIONS_SQL = f"""
SELECT r.reg_id, r.serial, {EVENT_DATE_EXPR} AS event_date, x.sector_id, s.name AS sector,
       x.disruptnum, x.extid, r.rec_uuid
FROM xr JOIN dmg.records r ON r.rec_uuid = xr.rec_uuid
JOIN dmg.disruptions x ON x.record_id = r.rec_uuid
LEFT JOIN dmg.sectors s ON s.id = x.sector_id
ORDER BY xr.n, x.sector_id"""

HAZARDS_COLUMNS: list[Column] = [
    ("Region", 8, "text"), ("Serial", 14, "text"), ("Event date", 11, "date"),
    ("HIP id", 12, "text"), ("HIP code", 10, "text"), ("Hazard", 34, "text"), ("Level", 6, "int"),
    ("Level name", 14, "text"), ("Information", 30, "text"), ("Record UUID", 36, "text"),
]
HAZARDS_SQL = f"""
SELECT r.reg_id, r.serial, {EVENT_DATE_EXPR} AS event_date, g.id, g.code, COALESCE(g.fullname, g.name),
       g.level, NULL AS level_name, gr.grp_info, r.rec_uuid
FROM xr JOIN dmg.records r ON r.rec_uuid = xr.rec_uuid
JOIN dmg.groupsrecord gr ON gr.record_id = r.rec_uuid
JOIN dmg.groups g ON g.id = gr.grp_id AND g.cat_id = %(cat)s
ORDER BY xr.n, g.code"""

GEOGRAPHY_COLUMNS: list[Column] = [
    ("Region", 8, "text"), ("Serial", 14, "text"), ("Event date", 11, "date"),
    ("Geography code", 22, "text"), ("Admin level", 6, "int"), ("Layer", 12, "text"), ("Unit code", 10, "text"),
    ("Name", 26, "text"), ("Full name", 44, "text"), ("Location (reported)", 30, "text"), ("Record UUID", 36, "text"),
]
GEOGRAPHY_SQL = f"""
SELECT r.reg_id, r.serial, {EVENT_DATE_EXPR} AS event_date, gg.geogra_id, NULL AS admin_level, ld.lay_id,
       ld.code, ld.name, ld.fullname, gg.location, r.rec_uuid
FROM xr JOIN dmg.records r ON r.rec_uuid = xr.rec_uuid
JOIN dmg.georecord gg ON gg.record_id = r.rec_uuid
LEFT JOIN geo.layer_data ld ON ld.guuid = gg.geogra_id
ORDER BY xr.n, gg.geogra_id"""

SHEETS = [
    ("Records", RECORDS_COLUMNS, RECORDS_SQL),
    ("Human effects", HUMAN_COLUMNS, HUMAN_SQL),
    ("Damages", DAMAGES_COLUMNS, DAMAGES_SQL),
    ("Disruptions", DISRUPTIONS_COLUMNS, DISRUPTIONS_SQL),
    ("Hazards", HAZARDS_COLUMNS, HAZARDS_SQL),
    ("Geography", GEOGRAPHY_COLUMNS, GEOGRAPHY_SQL),
]

NOTES = [
    ("Records: one row per record matching the query (the same records as the dashboard's records list), "
    "newest first. Headline impacts (deaths ... economic value of assets) follow DIX's headline rules "
    "(dmg.record_impacts): standard effects only, totals at least their breakdowns, no overlaps."),
    ("Human effects, Damages, Disruptions: every value stored for those records, as reported. Human effects "
    "include the Sendai disaggregations (by sex, age...) and region-defined effects ('Defined by' = region), "
    "so adding the whole Value column double counts: filter one effect id, or use the Records sheet."),
    ("Damages: 'Kind' = asset for physical assets; other kinds (money, people, indicator...) are not added to "
    "asset totals. Units differ by asset (hectares, houses, km...): add Total/Damaged/Destroyed per asset only."),
    ("Economic values are in the currency each record reported: US$ and local currency columns in Records; "
    "Damages 'Economic value' as entered per asset."),
    ("Event date: the reported year/month/day made a valid date, as in every DIX analysis: a missing or "
    "invalid month counts as June, day as the 15th, a day past the month's end as its last day, year as "
    "1900. The reported parts are kept in Records (Year/Month/Day reported)."),
    "Hazards: the current HIPs catalogue only.",
]


def _rows_with_levels(sheet: str, rows: Iterable[tuple]) -> Iterable[tuple]:
    """Fills the columns computed in Python: hazard level names and admin levels."""
    if sheet == "Hazards":
        for r in rows:
            yield r[:7] + (an.HAZARD_LEVEL_LABELS.get(r[6]) if r[6] else None,) + r[8:]
    elif sheet == "Geography":
        for r in rows:
            yield r[:4] + ((an.admin_level_of(r[5]) if r[5] else None),) + r[5:]
    else:
        yield from rows


class _Book:
    def __init__(self, path: str):
        self.wb = xlsxwriter.Workbook(path, {
            "constant_memory": True, "strings_to_numbers": False, "strings_to_formulas": False,
            "strings_to_urls": False, "default_date_format": "yyyy-mm-dd",
        })
        self.head = self.wb.add_format({"bold": True, "bg_color": "#E8F0E8", "text_wrap": True, "valign": "top",
                                        "border": 1, "border_color": "#C0C0C0"})
        self.date = self.wb.add_format({"num_format": "yyyy-mm-dd"})
        self.datetime = self.wb.add_format({"num_format": "yyyy-mm-dd hh:mm"})
        self.num = self.wb.add_format({"num_format": "#,##0.##"})
        self.wrap = self.wb.add_format({"text_wrap": True, "valign": "top"})
        self.bold = self.wb.add_format({"bold": True})

    def _sheet(self, name: str, columns: list[Column]):
        ws = self.wb.add_worksheet(name[:31])
        for j, (title, width, _) in enumerate(columns):
            ws.set_column(j, j, width)
            ws.write_string(0, j, title, self.head)
        ws.freeze_panes(1, 0)
        return ws

    def write_table(self, name: str, columns: list[Column], rows: Iterable[tuple]) -> int:
        """Writes rows (tuples in column order); a sheet that fills up continues in 'name (2)'..."""
        ws, part, i, total = self._sheet(name, columns), 1, 1, 0
        # one (value -> cell) converter per column, chosen once; dates are written as Excel serial numbers
        cells = [{"date": (lambda v: float((v - EXCEL_EPOCH).days), self.date),
                  "datetime": (lambda v: (v - EXCEL_EPOCH_DT).total_seconds() / 86400, self.datetime),
                  "int": (float, None), "num": (float, self.num), "bool": (bool, None),
                  "text": (lambda v: str(v)[:EXCEL_MAX_TEXT], None)}[k] for _, _, k in columns]
        writers = [ws.write_boolean if k == "bool" else ws.write_string if k == "text" else ws.write_number
                   for _, _, k in columns]
        for row in rows:
            if i == EXCEL_MAX_ROWS:
                ws.autofilter(0, 0, i - 1, len(columns) - 1)
                part += 1
                ws, i = self._sheet(f"{name} ({part})", columns), 1
                writers = [getattr(ws, w.__name__) for w in writers]
            for j, v in enumerate(row):
                if v is not None and v != "":
                    conv, fmt = cells[j]
                    writers[j](i, j, conv(v), fmt)
            i += 1
            total += 1
        ws.autofilter(0, 0, max(i - 1, 1), len(columns) - 1)
        return total

    def write_about(self, about: list[tuple[str, str]], counts: dict[str, int]) -> None:
        ws = self.wb.add_worksheet("About")
        ws.set_column(0, 0, 26)
        ws.set_column(1, 1, 110)
        ws.write_string(0, 0, "DIX - matching records export", self.bold)
        i = 2
        for k, v in about:
            ws.write_string(i, 0, k, self.bold)
            ws.write_string(i, 1, v[:EXCEL_MAX_TEXT], self.wrap)
            i += 1
        i += 1
        ws.write_string(i, 0, "Rows per sheet", self.bold)
        for k, n in counts.items():
            i += 1
            ws.write_string(i, 0, k)
            ws.write_number(i, 1, n, self.num)
        i += 2
        ws.write_string(i, 0, "Notes", self.bold)
        for n in NOTES:
            i += 1
            ws.write_string(i, 1, n, self.wrap)

    def close(self) -> None:
        self.wb.close()


def _about(target: str, reg_id: str, f: an.Filters, metric: str, currency: str, n: int) -> list[tuple[str, str]]:
    hips = an.hips_index()
    hazards = "; ".join(f"{hips[h]['code']} {hips[h]['fullname'] or hips[h]['name']}" if h in hips else h
                        for h in f.hips_ids or [])
    return [
        ("Generated", datetime.datetime.now().strftime("%Y-%m-%d %H:%M")),
        ("Region(s)", reg_id),
        ("Analysis target", target + (f" (metric: {metric})" if target == "assets" else "")
         + (f" (currency: {currency})" if target == "economic" else "")),
        ("Records matching", f"{n:,}"),
        ("Dates", f"{f.date_from or 'any'} to {f.date_to or 'any'}"),
        ("Hazards (with sub-hazards)", hazards or "all"),
        ("Geography (with sub-units)", "; ".join(f.geo_ids or []) or "all"),
        ("Sectors", "; ".join(f.sector_ids or []) or "all"),
        ("Assets", "; ".join(f.asset_ids or []) or ("all physical assets" if target == "assets" else "all")),
        ("Human effects", "; ".join(f.humaneff_ids or []) or ("headline effects" if target == "human" else "all")),
        ("HIPs catalogue", settings.hips_catalogue),
    ]


def records_xlsx(target: str, reg_id: str, f: an.Filters, metric: str = "total", currency: str = "usd") -> str:
    """Writes the workbook of the records matching the query to a temporary file and returns its path
    (the caller deletes it)."""
    match_sql, params = an.matching_records_sql(target, reg_id, f, metric, currency)
    fd, path = tempfile.mkstemp(prefix="dix_records_", suffix=".xlsx")
    os.close(fd)
    book = _Book(path)
    try:
        with pool().connection() as conn, conn.transaction(), conn.cursor() as cur:
            cur.execute(f"CREATE TEMP TABLE xr ON COMMIT DROP AS {match_sql}", params)
            cur.execute("ALTER TABLE xr ADD PRIMARY KEY (rec_uuid)")
            cur.execute("ANALYZE xr")
            n = cur.execute("SELECT count(*) AS n FROM xr").fetchone()["n"]
            if n > MAX_EXPORT_RECORDS:
                raise ValueError(f"{n:,} records match: the Excel export takes at most {MAX_EXPORT_RECORDS:,}. "
                                 "Narrow the query (dates, hazards, geography) and download in parts.")
            counts = {}
            with conn.cursor(row_factory=tuple_row) as tc:  # tuples, in column order
                for name, columns, sql in SHEETS:
                    rows = _rows_with_levels(name, tc.stream(sql, {"cat": settings.hips_catalogue}))
                    counts[name] = book.write_table(name, columns, rows)
        book.write_about(_about(target, reg_id, f, metric, currency, n), counts)
        book.close()
    except BaseException:
        try:
            book.close()
        finally:
            os.unlink(path)
        raise
    return path
