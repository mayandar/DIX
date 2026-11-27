# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Reference CSV import - the logic behind DIX_4's 3-step
# wizard (preview, resolve geography, import) without SQL: parsing with
# delimiter sniffing, long (one value column) and wide (one column per
# year) layouts, tolerant year/number parsing, and matching raw place
# values (geo_id, admin code, ISO code or name, accents and case ignored,
# optionally under a parent column) to the region's admin units.

import csv
import io
import re
import unicodedata
from collections.abc import Iterable
from dataclasses import dataclass

YEAR_RE = re.compile(r"^\s*(\d{4})\s*$")
YEAR_RANGE_RE = re.compile(r"^\s*(\d{4})\s*[-/–]\s*(\d{4})\s*$")
DATE_RE = re.compile(r"^\s*(\d{4})-\d{1,2}(-\d{1,2})?")
MISSING = {"", "-", "..", "na", "n/a", "nan", "null", "none", "#n/a"}
MAX_ISSUES = 200
# geo_map key for a (parent, value) pair when a parent column is used
KEY_SEP = "\u001f"


def parse_csv_text(csv_text: str) -> tuple[list[str], list[dict]]:
    """Sniffs the delimiter (, ; tab; falls back to comma); returns (columns, rows)."""
    # Normalize line endings first and give csv a newline="" stream (mixed CRLF/CR files break it otherwise).
    normalized = csv_text.lstrip("﻿").replace("\r\n", "\n").replace("\r", "\n")
    try:
        dialect = csv.Sniffer().sniff(normalized[:8192], delimiters=",;\t")
    except csv.Error:
        dialect = csv.excel
    reader = csv.DictReader(io.StringIO(normalized, newline=""), dialect=dialect)
    columns = [c.strip() for c in reader.fieldnames or []]
    reader.fieldnames = columns
    rows = [r for r in reader if any((v or "").strip() for k, v in r.items() if k is not None)]
    return columns, rows


def year_columns(columns: Iterable[str]) -> list[str]:
    """Columns whose header is a year (wide layout, e.g. World Bank downloads)."""
    return [c for c in columns if YEAR_RE.match(c) or YEAR_RANGE_RE.match(c)]


def suggest_mapping(columns: list[str]) -> dict:
    """A first guess for the wizard's column mapping: wide if 2+ headers are years, else long by header words."""
    years = year_columns(columns)
    others = [c for c in columns if c not in years]

    def pick(*words, avoid=()):
        # words in order of preference, so the first word found wins whatever the column order
        for w in words:
            for c in others:
                if c not in avoid and w in normalize(c).split():
                    return c
        return None

    # codes match exactly, so prefer them over names; finer places before coarser ones
    geo = (pick("geo", "guuid", "code", "codigo", "cod", "divipola", "iso", "iso3")
           or pick("municipio", "municipality", "district", "distrito", "place", "admin", "name", "nombre",
                   "departamento", "province", "provincia", "state", "estado", "region", "country", "pais")
           or (others[0] if others else None))
    parent = pick("departamento", "department", "province", "provincia", "state", "estado", "region", avoid=(geo,))
    if len(years) >= 2:
        return {"layout": "wide", "geo_column": geo, "parent_column": parent, "year_columns": years}
    year = pick("year", "ano", "anio", "periodo", "period", "date", "fecha", avoid=(geo,))
    value = pick("value", "valor", "total", "amount", "population", "poblacion", avoid=(geo, year, parent))
    return {"layout": "long", "geo_column": geo, "parent_column": parent, "year_column": year, "value_column": value}


def parse_year(raw) -> tuple[int | None, int | None]:
    """'2020', '2020.0', '2018-2020', '2020-06-30' -> (year_ini, year_end or None); (None, None) if invalid."""
    text = str(raw or "").strip()
    m = YEAR_RANGE_RE.match(text)
    if m:
        a, b = int(m.group(1)), int(m.group(2))
        return (a, b) if b >= a else (None, None)
    m = DATE_RE.match(text)
    if m and not YEAR_RE.match(text):
        return int(m.group(1)), None
    try:
        year = float(text)
    except ValueError:
        return None, None
    if not year.is_integer() or not 1000 <= year <= 3000:
        return None, None
    return int(year), None


def parse_number(raw, decimal: str = "auto") -> float | None:
    """
    '1234.5', '1,234.5', '1.234,5', '1234,5', '12 345', '45%' -> float.
    decimal='auto' takes the last of '.'/',' as the decimal mark when both
    appear, and a lone ',' as decimal unless it groups thousands ('1,234,567').
    Raises ValueError for text that is not a number; returns None for blanks.
    """
    text = str(raw if raw is not None else "").strip().replace(" ", "").replace(" ", "").rstrip("%")
    if text.lower() in MISSING:
        return None
    if decimal == ",":
        text = text.replace(".", "").replace(",", ".")
    elif decimal == ".":
        text = text.replace(",", "")
    elif "," in text and "." in text:
        if text.rfind(",") > text.rfind("."):
            text = text.replace(".", "").replace(",", ".")
        else:
            text = text.replace(",", "")
    elif "," in text:
        if re.fullmatch(r"-?\d{1,3}(,\d{3}){2,}", text):
            text = text.replace(",", "")
        else:
            text = text.replace(",", ".")
    return float(text)


def normalize(text) -> str:
    """Lower case, accents removed, punctuation folded to single spaces."""
    text = unicodedata.normalize("NFKD", str(text or "")).encode("ascii", "ignore").decode()
    return re.sub(r"[^a-z0-9]+", " ", text.lower()).strip()


def geo_key(value: str, parent: str | None = None) -> str:
    return f"{parent}{KEY_SEP}{value}" if parent is not None else value


# ------------------------------------------------------------------ matching

@dataclass
class _Unit:
    geo_id: str
    level: int | None
    names: set[str]
    codes: set[str]
    row: dict


class GeoMatcher:
    """
    Matches raw place values to a region's admin units (rows with geo_id,
    level, code, iso_code, name, label, fullname, lay_id). Rank 0: geo_id,
    admin code or ISO code; 1: whole name; 2: name contains the value.
    """

    def __init__(self, units: list[dict]):
        self.units: list[_Unit] = []
        self.by_code: dict[str, list[_Unit]] = {}
        self.by_name: dict[str, list[_Unit]] = {}
        # numeric codes lose leading zeros in spreadsheets ('5001' for DANE '05001')
        self.by_number: dict[str, list[_Unit]] = {}
        for u in units:
            unit = _Unit(
                geo_id=u["geo_id"],
                level=u.get("level"),
                names={n for n in (normalize(u.get(k)) for k in ("name", "label", "fullname")) if n},
                codes={c for c in (str(u.get(k) or "").strip().lower() for k in ("geo_id", "code", "iso_code")) if c},
                row=u,
            )
            self.units.append(unit)
            for c in unit.codes:
                self.by_code.setdefault(c, []).append(unit)
                if c.isdigit():
                    self.by_number.setdefault(c.lstrip("0"), []).append(unit)
            for n in unit.names:
                self.by_name.setdefault(n, []).append(unit)

    def match(self, value: str, level: int | None = None, within: list[str] | None = None,
              limit: int = 5) -> list[dict]:
        """Candidates for `value`, best first; `within` restricts to descendants of those geo_ids."""

        def ok(u: _Unit) -> bool:
            if level is not None and u.level != level:
                return False
            return within is None or any(u.geo_id.startswith(p) and u.geo_id != p for p in within)

        raw = str(value or "").strip()
        norm = normalize(raw)
        if not norm:
            return []
        seen: set[str] = set()
        out: list[tuple[int, _Unit]] = []

        def add(rank: int, units: Iterable[_Unit]):
            for u in sorted(units, key=lambda u: (len(u.geo_id), u.geo_id)):
                if u.geo_id not in seen and ok(u):
                    seen.add(u.geo_id)
                    out.append((rank, u))

        add(0, self.by_code.get(raw.lower(), []))
        if raw.isdigit():
            add(0, self.by_number.get(raw.lstrip("0"), []))
        add(1, self.by_name.get(norm, []))
        if len(out) < limit and len(norm) >= 3:
            add(2, (u for u in self.units if any(norm in n for n in u.names)))
        return [self._candidate(u, rank) for rank, u in out[:limit]]

    @staticmethod
    def _candidate(u: _Unit, rank: int) -> dict:
        r = u.row
        return {
            "geo_id": u.geo_id,
            "geo_name": r.get("label") or r.get("fullname") or r.get("name") or u.geo_id,
            "fullname": r.get("fullname"),
            "code": r.get("code"),
            "iso_code": r.get("iso_code"),
            "lay_id": r.get("lay_id"),
            "level": u.level,
            "match_rank": rank,
        }


def resolve(rows: list[dict], geo_column: str, matcher: GeoMatcher, level: int | None = None,
            parent_column: str | None = None, parent_level: int | None = None) -> list[dict]:
    """
    One entry per distinct place value (or parent + value pair) with its
    candidates and a status: 'matched' (one clear best candidate),
    'ambiguous' or 'unmatched'. `key` is what the import's geo_map uses.
    """
    out: list[dict] = []
    seen: set[str] = set()
    parent_cache: dict[str, list[str]] = {}
    for row in rows:
        value = (row.get(geo_column) or "").strip()
        parent = (row.get(parent_column) or "").strip() if parent_column else None
        key = geo_key(value, parent)
        if not value or key in seen:
            continue
        seen.add(key)
        within = None
        if parent_column:
            if parent not in parent_cache:
                parent_cache[parent] = [c["geo_id"] for c in matcher.match(parent, parent_level, limit=3)
                                        if c["match_rank"] < 2] if parent else []
            within = parent_cache[parent] or None
        matches = matcher.match(value, level, within)
        best = [m for m in matches if m["match_rank"] == (matches[0]["match_rank"] if matches else -1)]
        status = "unmatched" if not matches else "matched" if len(best) == 1 and best[0]["match_rank"] < 2 else "ambiguous"
        out.append({"key": key, "value": value, "parent": parent, "status": status, "matches": matches})
    return out


# -------------------------------------------------------------------- rows

@dataclass
class Mapping:
    geo_column: str
    year_column: str | None = None       # long layout
    value_column: str | None = None      # long layout
    year_end_column: str | None = None
    months_column: str | None = None
    year_columns: list[str] | None = None  # wide layout: one value column per year
    parent_column: str | None = None
    decimal: str = "auto"


def check_mapping(columns: list[str], m: Mapping) -> None:
    """Raises ValueError when the mapping names missing or conflicting columns."""
    wide = bool(m.year_columns)
    if not wide and not (m.year_column and m.value_column):
        raise ValueError("Give year_column and value_column, or year_columns for a wide CSV")
    named = [m.geo_column, m.parent_column, m.year_end_column, m.months_column]
    named += list(m.year_columns or []) if wide else [m.year_column, m.value_column]
    missing = [c for c in named if c and c not in columns]
    if missing:
        raise ValueError(f"Column(s) not found in CSV: {', '.join(missing)}")
    used = [c for c in named if c]
    if len(used) != len(set(used)):
        raise ValueError("Each mapped column must be different")
    if wide:
        bad = [c for c in m.year_columns if parse_year(c) == (None, None)]
        if bad:
            raise ValueError(f"Not year headers: {', '.join(bad[:10])}")
    if m.decimal not in ("auto", ".", ","):
        raise ValueError("decimal must be auto, '.' or ','")


def build_items(rows: list[dict], m: Mapping, geo_map: dict[str, str]) -> tuple[list[dict], list[dict], int]:
    """
    CSV rows -> ref_items rows (geo_id, year_ini, year_end, months, value).
    Returns (items, issues, skipped): a row (or a wide cell) whose place is
    not in geo_map, or whose year/value cannot be read, is skipped and
    reported; a later duplicate of the same place and years is skipped too.
    Blank values are skipped silently in wide CSVs (empty years are normal).
    """
    items: list[dict] = []
    issues: list[dict] = []
    skipped = 0
    first_row: dict[tuple, int] = {}

    def skip(row_no: int, reason: str, column: str | None = None):
        nonlocal skipped
        skipped += 1
        if len(issues) < MAX_ISSUES:
            issues.append({"row": row_no, "column": column, "reason": reason})

    for row_no, row in enumerate(rows, start=2):  # row 1 is the header
        value = (row.get(m.geo_column) or "").strip()
        parent = (row.get(m.parent_column) or "").strip() if m.parent_column else None
        geo_id = geo_map.get(geo_key(value, parent))
        if not geo_id:
            skip(row_no, f"No geography for '{value}'" + (f" in '{parent}'" if parent else ""))
            continue
        months = ((row.get(m.months_column) or "").strip() or None) if m.months_column else None

        if m.year_columns:
            cells = [(c, *parse_year(c), row.get(c)) for c in m.year_columns]
        else:
            ini, end = parse_year(row.get(m.year_column))
            if ini is None:
                skip(row_no, f"Invalid year '{row.get(m.year_column)}'", m.year_column)
                continue
            if m.year_end_column and (row.get(m.year_end_column) or "").strip():
                end, _ = parse_year(row.get(m.year_end_column))
                if end is None or end < ini:
                    skip(row_no, f"Invalid year end '{row.get(m.year_end_column)}'", m.year_end_column)
                    continue
            cells = [(m.value_column, ini, end, row.get(m.value_column))]

        for column, ini, end, raw in cells:
            try:
                number = parse_number(raw, m.decimal)
            except ValueError:
                skip(row_no, f"Invalid value '{raw}'", column)
                continue
            if number is None:
                if not m.year_columns:
                    skip(row_no, "Empty value", column)
                continue
            end = end if end != ini else None
            pair = (geo_id, ini, end)
            if pair in first_row:
                skip(row_no, f"Duplicate of row {first_row[pair]} (same place and years)", column)
                continue
            first_row[pair] = row_no
            items.append({"geo_id": geo_id, "year_ini": ini, "year_end": end, "months": months, "value": number})
    return items, issues, skipped
