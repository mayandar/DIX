# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: `dix-dmg-rud` - imports UNGRD's Registro Único de Damnificados
# (RUD, "Reporte consolidado de afectación", .xlsx downloaded from the RUD
# portal) into Damages records of Colombia: one record per row (municipality
# x event date x event type), source UNGRD-RUD. personas -> victims
# (directly affected), familias -> COL=ext_eef004 (Familias afectadas),
# viviendas destruidas / averiadas -> C4 (houses) destroyed / damaged;
# viviendas habitables / no habitables, which RUD reports on another axis,
# are kept in eff_other. Record ids are derived from the row's place, date
# and event, so importing a newer report of the same events updates them
# (unchanged rows are skipped). Places are matched by department and
# municipality name (accents and case ignored, plus the aliases below);
# a municipality DIX does not have is linked to its department. The
# .xlsx is read with the standard library (no openpyxl).

import argparse
import datetime
import hashlib
import json
import logging
import re
import sys
import unicodedata
import uuid
import zipfile
from collections import Counter, defaultdict
from pathlib import Path
from xml.etree import ElementTree as ET

from dix_common import db

from dix_dmg import queries as q
from dix_dmg.config import settings

log = logging.getLogger("dix_dmg.rud")

SOURCE = "UNGRD-RUD"
REGION = "COL"
NAMESPACE = uuid.UUID("5f0c1d1e-6a52-4b8e-9d1a-52554400c0de")  # fixed: record ids stay the same across runs

# RUD "evento" -> (DesInventar COL label, HIP). The HIPs are the ones COL's DesInventar records of the
# same event name already use in DIX; INCENDIO in the dry season reports is a vegetation fire (structural
# fires come as INCENDIO ESTRUCTURAL).
EVENTS = {
    "INUNDACION": ("FLOOD", "hips210_94492"),                 # Flooding
    "VENDAVAL": ("STRONGWIND", "hips210_78625"),              # Wind
    "MOVIMIENTO EN MASA": ("LANDSLIDE", "hips210_94093"),     # Gravitational Mass Movement
    "DESLIZAMIENTO": ("LANDSLIDE", "hips210_94093"),
    "AVENIDA TORRENCIAL": ("SPATE", "hips210_78571"),         # Flash Flooding
    "CRECIENTE SUBITA": ("SPATE", "hips210_78571"),
    "SISMO": ("EARTHQUAKE", "hips210_78531"),                 # Earthquake
    "INCENDIO": ("FORESTFIRE", "hips210_78521"),              # Wildfires
    "INCENDIO FORESTAL": ("FORESTFIRE", "hips210_78521"),
    "INCENDIO DE COBERTURA VEGETAL": ("FORESTFIRE", "hips210_78521"),
    "INCENDIO ESTRUCTURAL": ("FIRE", "hips210_78665"),        # Fire (technological)
    "SEQUIA": ("DROUGHT", "hips210_78600"),                   # Drought
    "TORMENTA ELECTRICA": ("ELECTRICSTORM", "hips210_78567"), # Lightning
    "EROSION": ("EROSION", "hips210_78514"),                  # Coastal Erosion and Accretion (as COL's DI)
    "HELADA": ("FROST", "hips210_78611"),                     # Ground Frost
    "HELADAS": ("FROST", "hips210_78611"),
    "COLAPSO ESTRUCTURAL": ("STRUCTURE", "hips210_1086"),     # Structural Failure
}

# RUD (DANE) municipality name -> DIX name, where they differ (normalized, "DEPARTMENT|MUNICIPALITY")
ALIASES = {
    "ANTIOQUIA|SAN VICENTE FERRER": "SAN VICENTE",
    "ANTIOQUIA|SANTA FE DE ANTIOQUIA": "SANTAFE DE ANTIOQUIA",
    "BOGOTA D C|BOGOTA D C": "BOGOTA",
    "CAUCA|LOPEZ DE MICAY": "LOPEZ",
    "CAUCA|PIENDAMO TUNIA": "PIENDAMO",
    "CAUCA|SOTARA PAISPAMBA": "SOTARA",
    "CHOCO|EL LITORAL DEL SAN JUAN": "EL LITORAL DE SAN JUAN",
    "CHOCO|NUEVO BELEN DE BAJIRA": "BELEN DE BAJIRA",
    "CORDOBA|PURISIMA DE LA CONCEPCION": "PURISIMA",
    "CUNDINAMARCA|SAN JUAN DE RIOSECO": "SAN JUAN DE RIO SECO",
    "NARINO|CUASPUD CARLOSAMA": "CUASPUD",
    "NORTE DE SANTANDER|SAN JOSE DE CUCUTA": "CUCUTA",
    "SUCRE|SAN BENITO ABAD": "SAN BENITO DE ABAD",
}

COLUMNS = ["departamento", "municipio", "fecha_evento", "evento", "familias", "personas",
           "viviendas_habitables", "viviendas_no_habitables", "viviendas_destruidas", "viviendas_averiadas"]
COUNTS = COLUMNS[4:]


def norm(text) -> str:
    """Upper case, no accents, only letters and digits separated by single spaces."""
    s = unicodedata.normalize("NFKD", str(text or "")).encode("ascii", "ignore").decode().upper()
    return re.sub(r"[^A-Z0-9]+", " ", s).strip()


def _loose(name: str) -> str:
    """Name without spaces and the words DE / DEL / LA / EL, for a second, looser comparison."""
    return "".join(w for w in name.split() if w not in ("DE", "DEL", "LA", "EL", "LOS", "LAS"))


# ------------------------------------------------------------------ xlsx

_NS = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}


def _col(ref: str) -> int:
    n = 0
    for ch in re.match(r"[A-Z]+", ref).group():
        n = n * 26 + ord(ch) - 64
    return n - 1


def read_xlsx(path: Path) -> list[list]:
    """Rows of the first sheet as lists of strings/numbers (shared, inline and plain values)."""
    with zipfile.ZipFile(path) as z:
        shared = []
        if "xl/sharedStrings.xml" in z.namelist():
            for si in ET.fromstring(z.read("xl/sharedStrings.xml")).findall("m:si", _NS):
                shared.append("".join(t.text or "" for t in si.iter(f"{{{_NS['m']}}}t")))
        sheets = sorted(n for n in z.namelist() if re.fullmatch(r"xl/worksheets/sheet\d+\.xml", n))
        root = ET.fromstring(z.read(sheets[0]))
    rows = []
    for row in root.iter(f"{{{_NS['m']}}}row"):
        cells: dict[int, object] = {}
        for c in row.findall("m:c", _NS):
            kind, v = c.get("t"), c.find("m:v", _NS)
            if kind == "s" and v is not None:
                val = shared[int(v.text)]
            elif kind == "inlineStr":
                val = "".join(t.text or "" for t in c.iter(f"{{{_NS['m']}}}t"))
            elif v is not None:
                val = v.text
            else:
                continue
            cells[_col(c.get("r"))] = val
        rows.append([cells.get(i) for i in range(max(cells) + 1)] if cells else [])
    return rows


def _count(value) -> int:
    """RUD counts: '1234', '1.234' (thousands with dots) or a number; empty = 0."""
    if value is None or str(value).strip() == "":
        return 0
    s = str(value).strip()
    if re.fullmatch(r"\d{1,3}(\.\d{3})+", s):
        s = s.replace(".", "")
    return round(float(s))


def parse_report(path: Path) -> dict:
    """{'report_date': text, 'file': name, 'rows': [dict], 'total': dict or None} of one RUD .xlsx."""
    rows = read_xlsx(path)
    title = next((str(r[0]) for r in rows if r and r[0]), "")
    m = re.search(r"Fecha de\s+reporte:\s*(.+)$", title, re.DOTALL)
    header_at = next(i for i, r in enumerate(rows) if [norm(c).lower().replace(" ", "_") for c in r[:4]]
                     == COLUMNS[:4])
    header = [norm(c).lower().replace(" ", "_") for c in rows[header_at]]
    missing = [c for c in COLUMNS if c not in header]
    if missing:
        raise ValueError(f"{path.name}: columns not found: {', '.join(missing)}")
    out, total = [], None
    for r in rows[header_at + 1:]:
        d = {c: (r[header.index(c)] if header.index(c) < len(r) else None) for c in COLUMNS}
        if norm(d["evento"]) == "TOTAL":
            total = {c: _count(d[c]) for c in COUNTS}
            continue
        if not any(d.values()):
            continue
        d = {c: (str(d[c]).strip() if d[c] is not None else "") for c in COLUMNS}
        out.append({**d, **{c: _count(d[c]) for c in COUNTS}})
    return {"file": path.name, "report_date": m.group(1).strip() if m else None, "title": " ".join(title.split()),
            "rows": out, "total": total}


# ------------------------------------------------------------------ matching

class Places:
    """COL departments and municipalities of Geography (lay_id COL_lev1 / COL_lev2), by normalized name."""

    def __init__(self, units: list[dict]):
        depts = {u["guuid"]: u for u in units if u["lay_id"].endswith("_lev1")}
        self.dept = {n: u for u in depts.values() for n in self._names(u)}
        self.muni: dict[str, dict] = {}
        self.loose: dict[str, dict[str, dict]] = defaultdict(dict)
        for u in units:
            if u["lay_id"].endswith("_lev2"):
                parent = depts.get(u.get("guuid_parent")) or depts.get(u["guuid"][:-5])
                if not parent:
                    continue
                for d in self._names(parent):
                    for m in self._names(u):
                        self.muni[f"{d}|{m}"] = u
                        self.loose[f"{d}|{_loose(m)}"][u["guuid"]] = u

    @staticmethod
    def _names(u: dict) -> set[str]:
        """The unit's name and label, normalized (DIX keeps 'Abejorral' and 'ABEJORRAL')."""
        return {norm(u.get(k)) for k in ("name", "label") if u.get(k)}

    @classmethod
    def load(cls, reg: str = REGION) -> "Places":
        return cls(db.fetch_all(
            """SELECT guuid, lay_id, name, label, code, guuid_parent FROM geo.layer_data
               WHERE lay_id IN (%s, %s)""", (f"{reg}_lev1", f"{reg}_lev2")))

    def find(self, dept: str, muni: str) -> tuple[dict | None, str]:
        """(unit, how): how = exact | alias | loose | department | none."""
        d, m = norm(dept), norm(muni)
        if f"{d}|{m}" in self.muni:
            return self.muni[f"{d}|{m}"], "exact"
        alias = ALIASES.get(f"{d}|{m}")
        if alias and f"{d}|{alias}" in self.muni:
            return self.muni[f"{d}|{alias}"], "alias"
        cands = list(self.loose.get(f"{d}|{_loose(m)}", {}).values())
        if len(cands) == 1:
            return cands[0], "loose"
        if d in self.dept:
            return self.dept[d], "department"
        return None, "none"


# ------------------------------------------------------------------ records

def record_id(row: dict) -> str:
    key = "|".join([SOURCE, REGION, norm(row["departamento"]), norm(row["municipio"]), row["fecha_evento"],
                    norm(row["evento"])])
    return str(uuid.uuid5(NAMESPACE, key))


def row_version(row: dict) -> str:
    """MD5 of what the record is built from: a newer report with other figures gives another version."""
    return hashlib.md5(json.dumps({c: row[c] for c in COLUMNS}, sort_keys=True, ensure_ascii=False)
                       .encode()).hexdigest()


def event_date(text: str) -> datetime.date:
    return datetime.datetime.strptime(text.strip(), "%d/%m/%Y").date()


def record_body(row: dict, report: dict, unit: dict | None, how: str) -> dict:
    ev = norm(row["evento"])
    label, hip = EVENTS[ev]
    date = event_date(row["fecha_evento"])
    human = [{"humaneff_id": hid, "value": row[col], "withaffect": True}
             for hid, col in (("victims", "personas"), ("COL=ext_eef004", "familias")) if row[col] > 0]
    dst, dmg = row["viviendas_destruidas"], row["viviendas_averiadas"]
    damages = [{"asset_id": "C4", "total": None, "destroyed": dst or None, "damaged": dmg or None,
                "economic": None}] if dst or dmg else []
    other = (f"Viviendas habitables: {row['viviendas_habitables']}; "
             f"viviendas no habitables: {row['viviendas_no_habitables']}")
    location = f"municipio: {row['municipio']}" if how == "department" else ""
    code = (unit or {}).get("code") or ""
    if how in ("department", "none"):  # no DIX unit for the municipality: its name keeps the serial unique
        code = "-".join(x for x in (code, norm(row["municipio"]).replace(" ", "")) if x)
    return {
        "reg_id": REGION,
        "serial": f"RUD-{date:%Y%m%d}-{code}-{label}",
        "year": date.year, "month": date.month, "day": date.day,
        "sources": SOURCE,
        "status": "published",
        "eff_other": other,
        "eff_withother": None,
        "card_version": row_version(row),
        "card_userdate": f"dix-dmg-rud|{datetime.date.today().isoformat()}",
        "comments": (f"Registro Único de Damnificados (RUD) - UNGRD, reporte consolidado de afectación"
                     f"{', fecha de reporte ' + report['report_date'] if report.get('report_date') else ''}"
                     f" (archivo {report['file']}). Evento: {row['evento']}; {row['departamento']} / "
                     f"{row['municipio']}."),
        "georecord": [{"geogra_id": unit["guuid"], "location": location}] if unit else [],
        "groupsrecord": [{"grp_id": hip, "grp_info": f"event:{row['evento'].title()},cause:,magnitude=,label={label}"}],
        "human": human,
        "damages": damages,
        "disruptions": [],
    }


def build(reports: list[dict], places: Places) -> tuple[list[tuple[str, dict]], dict]:
    """(rec_id, body) for every row, and the checks: unknown events, places, totals per file."""
    out, checks = [], {"files": [], "places": Counter(), "department_only": [], "no_place": [],
                       "unknown_events": Counter(), "events": Counter(), "duplicates": 0}
    seen = {}
    for rep in reports:
        sums = {c: sum(r[c] for r in rep["rows"]) for c in COUNTS}
        checks["files"].append({"file": rep["file"], "report_date": rep["report_date"], "rows": len(rep["rows"]),
                                "totals_match": rep["total"] == sums if rep["total"] else None, "sums": sums})
        for row in rep["rows"]:
            ev = norm(row["evento"])
            if ev not in EVENTS:
                checks["unknown_events"][row["evento"]] += 1
                continue
            unit, how = places.find(row["departamento"], row["municipio"])
            checks["places"][how] += 1
            if how == "department":
                checks["department_only"].append(f"{row['departamento']} / {row['municipio']}")
            if how == "none":
                checks["no_place"].append(f"{row['departamento']} / {row['municipio']}")
            checks["events"][row["evento"]] += 1
            rid = record_id(row)
            if rid in seen:
                checks["duplicates"] += 1  # same place, date and event in two files: the later file wins
                out[seen[rid]] = (rid, record_body(row, rep, unit, how))
                continue
            seen[rid] = len(out)
            out.append((rid, record_body(row, rep, unit, how)))
    checks["department_only"] = sorted(set(checks["department_only"]))
    checks["no_place"] = sorted(set(checks["no_place"]))
    return out, checks


def run(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(prog="dix-dmg-rud",
                                description="Import UNGRD RUD consolidated reports (.xlsx) as Colombia records")
    p.add_argument("files", nargs="+", type=Path, help="RUD 'reporte consolidado' .xlsx files")
    p.add_argument("--dry-run", action="store_true", help="read, match and compare with DIX; write nothing")
    p.add_argument("--keep-existing", action="store_true",
                   help="do not update records already in DIX even if the report changed their figures")
    a = p.parse_args(argv)
    logging.basicConfig(level=settings.log_level.upper(), format="%(asctime)s %(message)s", stream=sys.stdout)
    files = []
    for f in a.files:  # Windows shells do not expand wildcards
        matched = sorted(f.parent.glob(f.name)) if any(ch in f.name for ch in "*?[") else [f]
        if not matched:
            p.error(f"no file matches {f}")
        files += matched
    reports = [parse_report(f) for f in files]
    db.init_pool(settings.conninfo, 1, 2, "dix-dmg-rud")
    try:
        bad_hips = sorted({h for _, h in EVENTS.values()} - set(q.hips_index()))
        if bad_hips:
            raise SystemExit(f"HIPs not in {settings.hips_catalogue}: {', '.join(bad_hips)}")
        records, checks = build(reports, Places.load())
        existing = q.record_versions(REGION)
        withdrawn = q.withdrawn_records(REGION)  # not published (e.g. superseded): left as they are
        stats = Counter()
        errors: dict[str, list[str]] = {}
        for rid, body in records:
            if rid in withdrawn:
                stats["not_published_kept"] += 1
                continue
            if rid in existing:
                if existing[rid] == body["card_version"]:
                    stats["unchanged"] += 1
                    continue
                if a.keep_existing:
                    stats["kept_existing"] += 1
                    continue
                kind = "updated"
            else:
                kind = "new"
            if a.dry_run:
                stats[f"would_be_{kind}"] += 1
                errs = q.validate_record(body)
            else:
                errs = q.validate_record(body)
                if not errs:
                    q.upsert_record(rid, body)
                    stats[kind] += 1
            if errs:
                stats["failed"] += 1
                for e in errs:
                    errors.setdefault(e, []).append(body["serial"])
        refreshed = q.refresh_views() if not a.dry_run and (stats["new"] or stats["updated"]) else None
        out = {"dry_run": a.dry_run, "records": len(records), **dict(stats),
               "refreshed": bool(refreshed), "errors": {k: v[:20] for k, v in errors.items()},
               **{k: (dict(v) if isinstance(v, Counter) else v) for k, v in checks.items()}}
        print(json.dumps(out, indent=1, ensure_ascii=False, default=str))
    finally:
        db.close_pool()


if __name__ == "__main__":
    run()
