# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: `dix-dmg-ungrd` - imports UNGRD's yearly "Consolidado de
# atención de emergencias" (REPORTE DE EMERGENCIAS sheet of the .xls files
# published at portal.gestiondelriesgo.gov.co) into Damages records of
# Colombia, source UNGRD-EMERGENCIAS: one record per row. Columns are found
# by header name (they move between years); the AFECTACIÓN block is used
# (2023-2024 also carry a RUD block of families/people, kept in eff_other).
# Places by DIVIPOLA code, else by name as dix-dmg-rud (rows abroad are
# skipped). Events -> HIPs as
# COL's DesInventar records of the same event (rud.EVENTS) plus the events
# only this report has. A row whose date, place and HIP match a COL record
# of another source (the DesInventar UNGRD cards up to 2018) is skipped; in
# reports before 2017 also a near match (OtherSources.near), and rows dated in
# an earlier year (support to older events). 1998-2016 files say DEPTO;
# 2013-2014 are .xlsx files named .xls (_XlsxBook).
# Record ids are uuid5 of the row (file year, date, place, event and its
# occurrence), so importing a newer copy of a year updates its records.
# Files saved with Excel's default write protection (no password asked
# when opened) are decrypted with that default key.

import argparse
import datetime
import hashlib
import io
import json
import logging
import re
import sys
import uuid
from collections import Counter
from pathlib import Path
from typing import ClassVar

from dix_common import db

from dix_dmg import queries as q
from dix_dmg.config import settings
from dix_dmg.rud import EVENTS as RUD_EVENTS
from dix_dmg.rud import Places, norm

log = logging.getLogger("dix_dmg.ungrd")

SOURCE = "UNGRD-EMERGENCIAS"
REGION = "COL"
SHEET = "REPORTE DE EMERGENCIAS"
NAMESPACE = uuid.UUID("5f0c1d1e-6a52-4b8e-9d1a-554e47524400")  # fixed: record ids stay the same across runs
EXCEL_DEFAULT_KEY = "VelvetSweatshop"  # what Excel uses for workbooks protected without a password

TRANSPORT, OTHER = ("ACCIDENT", "hips210_1093"), ("OTHER", "hips210_1043")
# Report events not in rud.EVENTS -> (DesInventar COL label, HIP)
EVENTS = {**RUD_EVENTS, 
    "REMOCION EN MASA": ("LANDSLIDE", "hips210_94093"), "DELIZAMIENTO": ("LANDSLIDE", "hips210_94093"),
    "AVALANCHA": ("SPATE", "hips210_78571"), "CRECIENTE": ("SPATE", "hips210_78571"),
    "REPRESAMIENTO": ("FLOOD", "hips210_94492"),
    "INCENDIO DE RESIDUO VEGETAL": ("FORESTFIRE", "hips210_78521"), "QUEMA": ("FORESTFIRE", "hips210_78521"),
    "INCENDIO VEHICULAR": ("FIRE", "hips210_78665"), "INCENDIO OTROS": ("FIRE", "hips210_78665"),
    "CONATO": ("FIRE", "hips210_78665"),
    "TEMPORAL": ("RAIN", "hips210_94464"), "LLUVIAS": ("RAIN", "hips210_94464"), "ONDA TROPICAL": ("RAIN", "hips210_94464"),
    "GRANIZADA": ("HAILSTORM", "hips210_78601"),
    "CICLON TROPICAL DEPRESION TORMENTA HURACAN": ("HURRICANE", "hips210_78622"),
    "MAREJADA": ("SURGE", "hips210_78592"), "MAR DE LEVA": ("SURGE", "hips210_78592"),
    "MAREA ALTA": ("SURGE", "hips210_78592"),
    "EROSION COSTERA": ("EROSION", "hips210_78514"), "SOCAVACION": ("EROSION", "hips210_78514"),
    "ACTIVACION VOLCANICA": ("ERUPTION", "hips210_1069"), "ACTIVIDAD VOLCANICA": ("ERUPTION", "hips210_1069"),
    "ERUPCION VOLCANICA": ("ERUPTION", "hips210_1069"), "ERUPCION": ("ERUPTION", "hips210_1069"),
    "DIAPIRISMO": ("OTHERGEO", "hips210_1070"), "FALLA GEOLOGICA": ("OTHERGEO", "hips210_1070"),
    "COLAPSO": ("STRUCTURE", "hips210_1086"), "FALLA ESTRUCTURAL": ("STRUCTURE", "hips210_1086"),
    "EXPLOSION": ("EXPLOSION", "hips210_78662"),
    "DERRAME": ("LEAK", "hips210_78663"), "FUGA": ("LEAK", "hips210_78663"), "MATPEL": ("LEAK", "hips210_78663"),
    "CONTAMINACION": ("POLLUTION", "hips210_78661"), "CONTAMINACION AMBIENTAL": ("POLLUTION", "hips210_78661"),
    "INTOXICACION MASIVA": ("INTOXICACION", "hips210_78403"),
    "COVID 19": ("EPIDEMIC", "hips210_78417"),
    "ACCIDENTE MINERO": ("MINING", "hips210_78666"),
    "DESABASTECIMIENTO DE AGUA": ("WATERSUPPLY", "hips210_78649"), "RACIONAMIENTO": ("WATERSUPPLY", "hips210_78649"),
    "ACCIDENTE TRANSPORTE TERRESTRE": ("ROAD", "hips210_78685"), "ACCIDENTE DE TRANSPORTE TERRESTRE": ("ROAD", "hips210_78685"),
    "ACCIDENTE DE TRANSITO": ("ROAD", "hips210_78685"), "ACCIDENTE TRANSITO": ("ROAD", "hips210_78685"),
    "ACCIDENTE TRANSPORTE MARITIMO O FLUVIAL": ("Naufragio", "hips210_78682"),
    "ACCIDENTE FLUVIAL": ("Naufragio", "hips210_78682"), "NAUFRAGIO": ("Naufragio", "hips210_78682"),
    "ACCIDENTE MARITIMO": TRANSPORT, "ACCIDENTE TRANSPORTE AEREO": TRANSPORT, "ACCIDENTE AEREO": TRANSPORT,
    "ACCIDENTE": ("ACCIDENT", "hips210_1044"), "ACCIDENTE TECNOLOGICO": ("ACCIDENT", "hips210_1044"),
    "AGLOMERACION DE PUBLICO": ("PANIC", "hips210_78632"), "EVENTO MASIVO": ("PANIC", "hips210_78632"),
    # 2006-2010 reports
    "MAREJADAS": ("SURGE", "hips210_78592"), "MAR DELEVA": ("SURGE", "hips210_78592"),
    "EVENTO VOLCANICO": ("ERUPTION", "hips210_1069"), "TORNADO": ("TORNADO", "hips210_78624"),
    "HURACAN": ("HURRICANE", "hips210_78622"), "ACCIDENTE TERRESTRE": ("ROAD", "hips210_78685"),
    "PLAGA": ("BIOLOGICAL", "hips210_1037"),
    # 1998-2005 and 2011-2016 reports
    "INC ESTRUCTURAL": ("FIRE", "hips210_78665"), "INC FORESTAL": ("FORESTFIRE", "hips210_78521"),
    "DERRAME DE HIDROCARBUROS": ("LEAK", "hips210_78663"), "DERRAME QUIMICO": ("LEAK", "hips210_78663"),
    "ACCIDENTE EN MINA": ("MINING", "hips210_78666"), "EPIDEMIA": ("EPIDEMIC", "hips210_1053"),
    "INTOXICACION": ("INTOXICACION", "hips210_78403"), "DEPRESION TROPICAL": ("HURRICANE", "hips210_78622"),
    # two events in one cell: the first one; misspellings; human-caused without more detail (review 2026-11-17)
    "SEQUIA INCENDIOS FORESTALES": ("DROUGHT", "hips210_78600"),
    "VENDAVAL INCENDIO ESTRUCTURAL": ("STRONGWIND", "hips210_78625"),
    "EROSION INCENDIO ESTRUCTURAL": ("EROSION", "hips210_78514"),
    "ANTROPICO": ("ACCIDENT", "hips210_1044"), "ANTROPOGENICO NO INTENCIONAL": ("ACCIDENT", "hips210_1044"),
}
# the HIP the review of 2026-11-17 changed, per event: duplicate checks try it too, so rows skipped before stay skipped
PREVIOUS_HIP = {"INCENDIO": "hips210_78521", **{e: OTHER[1] for e in (
    "SEQUIA INCENDIOS FORESTALES", "VENDAVAL INCENDIO ESTRUCTURAL", "EROSION INCENDIO ESTRUCTURAL",
    "ANTROPICO", "ANTROPOGENICO NO INTENCIONAL")}}
# misspellings of events that keep the Societal type (no closer HIP): counted with them
EVENT_ALIASES = {"IMERSION": "INMERSION"}
# a bare INCENDIO is a wildfire only when the row speaks of vegetation or burnt hectares; otherwise buildings,
# vehicles, landfills and dumps (review 2026-11-17: 7 of 43 imported rows were wildfires)
FIRE = ("FIRE", "hips210_78665")
WILDFIRE_WORDS = re.compile(r"FORESTAL|VEGETAL|COBERTURA|PASTO|BOSQUE|HECTAREA|MONTE|RASTROJO|PAJONAL|CERRO|PREDIO")
# anything else (CASO FORTUITO, OTROS, INMERSION, CAIDA DE ARBOL, ...) gets the Societal type
SKIP_EVENTS = {"", "TOTAL"}

# AFECTACIÓN columns -> DIX effect, as COL's DesInventar UNGRD cards (PERSONAS: directly affected, as dix-dmg-rud)
HUMAN = {"MUERTOS": "a2a_tot", "HERIDOS": "b2_tot", "DESAPA": "a3a_tot", "PERSONAS": "victims",
         "FAMILIAS": "COL=ext_eef004"}
ASSETS = {"HECTAREAS": "C2C", "C SALUD": "C5A", "C EDUCAT": "C5B", "VIAS": "COL=ext_eef107",
          "PTES VEHIC": "COL=ext_eef005", "PTES PEAT": "COL=ext_eef006", "ACUED": "COL=ext_eef007",
          "ALCANT": "COL=ext_eef095", "C COMUNIT": "COL=ext_eef008"}
HOUSES = {"VIV DESTRU": "destroyed", "VIV AVER": "damaged"}
HEADER_ALIASES = {"DEPTO": "DEPARTAMENTO"}  # 1998-2016 reports
# Reports before 2017 overlap COL's DesInventar cards (DPAD / DGR, built from these same reports): besides an exact
# (date, place, HIP) match, a row is already in DIX when a card of the same place lies within NEAR_DAYS with the
# same HIP or both rain-related (DesInventar often coded the same event as flood, landslide or spate) and the row
# has no figures or the same deaths, persons or families. Rows dated up to EARLIER_YEARS before the file's year
# are support to older events, skipped.
OVERLAP_UNTIL, NEAR_DAYS, EARLIER_YEARS = 2017, 15, 5
RAIN_HIPS = {"hips210_94492", "hips210_94093", "hips210_78571", "hips210_78615", "hips210_94464", "hips210_94403"}
NEEDED = ["FECHA", "DEPARTAMENTO", "MUNICIPIO", "EVENTO", "MUERTOS"]


# ------------------------------------------------------------------ xls

class _Cell:
    __slots__ = ("value",)

    def __init__(self, value):
        self.value = value


class _XlsxSheet:
    """The few xlrd sheet methods read_report uses, over one sheet of an .xlsx (standard library only)."""

    def __init__(self, rows: list[list]):
        self.rows, self.nrows = rows, len(rows)

    def row(self, i: int) -> list[_Cell]:
        return [_Cell(v) for v in self.rows[i]]

    def row_len(self, i: int) -> int:
        return len(self.rows[i])

    def cell_value(self, i: int, j: int):
        return self.rows[i][j]


class _XlsxBook:
    """An .xlsx workbook (2013 and 2014 reports are .xlsx saved with an .xls name): sheets by name, numbers as
    floats (dates stay Excel serials, datemode 0), text as str."""

    datemode = 0

    def __init__(self, path: Path):
        import xml.etree.ElementTree as ET
        import zipfile
        ns = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
              "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships"}
        self._zip, self._ns, self._et = zipfile.ZipFile(path), ns, ET
        wb = ET.fromstring(self._zip.read("xl/workbook.xml"))
        rels = ET.fromstring(self._zip.read("xl/_rels/workbook.xml.rels"))
        target = {r.get("Id"): r.get("Target") for r in rels}
        self._sheets = {s.get("name"): "xl/" + target[s.get(f"{{{ns['r']}}}id")].lstrip("/").removeprefix("xl/")
                        for s in wb.find("m:sheets", ns)}
        self._shared = []
        if "xl/sharedStrings.xml" in self._zip.namelist():
            for si in ET.fromstring(self._zip.read("xl/sharedStrings.xml")).findall("m:si", ns):
                self._shared.append("".join(t.text or "" for t in si.iter(f"{{{ns['m']}}}t")))

    def sheet_names(self) -> list[str]:
        return list(self._sheets)

    def sheet_by_name(self, name: str) -> _XlsxSheet:
        m = self._ns["m"]
        rows: list[list] = []
        for _, el in self._et.iterparse(self._zip.open(self._sheets[name])):
            if el.tag != f"{{{m}}}row":
                continue
            i = int(el.get("r")) - 1
            cells = {}
            for c in el.findall(f"{{{m}}}c"):
                kind, v = c.get("t"), c.find(f"{{{m}}}v")
                if kind == "s" and v is not None:
                    val = self._shared[int(v.text)]
                elif kind == "inlineStr":
                    val = "".join(t.text or "" for t in c.iter(f"{{{m}}}t"))
                elif kind in ("str", "e") and v is not None:
                    val = v.text or ""
                elif v is not None:
                    try:
                        val = float(v.text)
                    except ValueError:
                        val = v.text
                else:
                    continue
                cells[_col_index(c.get("r"))] = val
            rows.extend([] for _ in range(i - len(rows)))
            rows.append([cells.get(j, "") for j in range(max(cells) + 1)] if cells else [])
            el.clear()
        return _XlsxSheet(rows)


def _col_index(ref: str) -> int:
    n = 0
    for ch in re.match(r"[A-Z]+", ref).group():
        n = n * 26 + ord(ch) - 64
    return n - 1


def open_book(path: Path):
    """The workbook (xlrd); one with Excel's default write protection is decrypted in memory first; an .xlsx
    (whatever its extension) is read with _XlsxBook."""
    import xlrd
    with path.open("rb") as f:
        if f.read(4) == b"PK\x03\x04":
            return _XlsxBook(path)
    try:
        return xlrd.open_workbook(path, on_demand=True, ragged_rows=True)  # 2010's sheet has rows past its dimension
    except xlrd.biffh.XLRDError as e:
        if "encrypted" not in str(e).lower():
            raise
        import msoffcrypto
        office = msoffcrypto.OfficeFile(path.open("rb"))
        office.load_key(password=EXCEL_DEFAULT_KEY)
        out = io.BytesIO()
        office.decrypt(out)
        return xlrd.open_workbook(file_contents=out.getvalue(), on_demand=True, ragged_rows=True)


def columns(header: list[str]) -> dict[str, int]:
    """Header name -> column. The effects are the ones after MUERTOS (2023-2024 have a RUD block before it);
    the first COMENTARIOS is the event description."""
    cols, start = {}, header.index("MUERTOS")
    for j, name in enumerate(header):
        if not name:
            continue
        key = "DIVIPOLA" if name.startswith("CODIFICACION") else HEADER_ALIASES.get(name, name)
        if (key in HUMAN or key in ASSETS or key in HOUSES or key == "OTROS") and j < start:
            cols.setdefault(f"RUD {key}", j)
            continue
        cols.setdefault(key, j)
    return cols


def _num(value) -> float | None:
    """A count cell: a number, or text holding only a number ('12', '1.234', '3,5'); else None."""
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value)
    s = str(value or "").strip()
    if re.fullmatch(r"\d{1,3}(\.\d{3})+", s):
        s = s.replace(".", "")
    s = s.replace(",", ".")
    return float(s) if re.fullmatch(r"\d+(\.\d+)?", s) else None


def _parse_date(value, datemode: int) -> tuple[int | None, int | None, int | None]:
    """(year, month, day) of an Excel serial or dd/mm/yyyy text, None where not readable."""
    import xlrd
    y = m = d = None
    if isinstance(value, float) and value > 0:
        y, m, d = xlrd.xldate_as_tuple(value, datemode)[:3]
    else:
        parts = re.findall(r"\d+", str(value or ""))
        if len(parts) == 3:
            d, m, y = (int(p) for p in parts)
            if not 1 <= m <= 12:
                m = None
            if not 1 <= d <= 31:
                d = None
    return y, m, d


def _date(value, datemode: int, year: int) -> tuple[int | None, int | None, int | None, str]:
    """(year, month, day, note). A year other than the file's is a typo (2008 in the 2018 report): the file's
    year is kept and the original goes to the note."""
    y, m, d = _parse_date(value, datemode)
    note = ""
    if y != year:
        note = f"Fecha original: {value!s}. "
        y = year
    return y, m, d, note


def read_report(path: Path) -> dict:
    """{'file', 'year', 'rows': [dict]} of one yearly report."""
    book = open_book(path)
    sheet = book.sheet_by_name(SHEET)
    at = next(i for i in range(20) if "FECHA" in [norm(c.value) for c in sheet.row(i)])
    header = [norm(c.value) for c in sheet.row(at)]
    cols = columns(header)
    missing = [c for c in NEEDED if c not in cols]
    if missing:
        raise ValueError(f"{path.name}: columns not found: {', '.join(missing)}")
    year = int(re.search(r"((?:19|20)\d\d)", path.name).group(1))
    cell = lambda i, key: sheet.cell_value(i, cols[key]) if key in cols and cols[key] < sheet.row_len(i) else ""
    rows, earlier = [], []
    for i in range(at + 1, sheet.nrows):
        event = norm(cell(i, "EVENTO"))
        if event in SKIP_EVENTS:
            continue
        raw_year = _parse_date(cell(i, "FECHA"), book.datemode)[0]
        if year < OVERLAP_UNTIL and raw_year and year - EARLIER_YEARS <= raw_year < year:
            earlier.append(i + 1)  # support given this year to an older event (2010 report: 2006-2009 events)
            continue
        y, m, d, note = _date(cell(i, "FECHA"), book.datemode, year)
        code = _num(cell(i, "DIVIPOLA"))
        rows.append({
            "line": i + 1, "year": y, "month": m, "day": d, "date_note": note,
            "department": str(cell(i, "DEPARTAMENTO")).strip(), "municipality": str(cell(i, "MUNICIPIO")).strip(),
            "divipola": f"{int(code):05d}" if code else "", "event": event, "event_text": str(cell(i, "EVENTO")).strip(),
            "counts": {k: _num(cell(i, k)) for k in (*HUMAN, *ASSETS, *HOUSES)},
            "rud": {k: _num(cell(i, f"RUD {k}")) for k in ("FAMILIAS", "PERSONAS") if f"RUD {k}" in cols},
            "other": str(cell(i, "OTROS")).strip(), "comments": str(cell(i, "COMENTARIOS")).strip(),
        })
    return {"file": path.name, "year": year, "rows": rows, "earlier_events": earlier}


# ------------------------------------------------------------------ records

class Units:
    """COL municipalities by DIVIPOLA code (geo.layer_data code of COL_lev2), then dix-dmg-rud's name matching,
    then a municipality name unique in the country (a wrong or garbled department: CUNDINAMARCA / BOGOTA, D.C.)."""

    ALIASES: ClassVar[dict[str, str]] = {"BOYACA|SOGAMOSO": "SOGAMOSOS"}  # DIX Geography spells it Sogamosos
    DEPARTMENTS: ClassVar[dict[str, str]] = {"VALLE": "VALLE DEL CAUCA", "GUAJIRA": "LA GUAJIRA",
                                             "SAN ANDRES ISLAS": "SAN ANDRES"}  # 1998-2016 reports
    # 2006-2010 report spellings, old names and cabeceras -> DIVIPOLA (by code: several DIX names are misspelt,
    # e.g. Meceo, Cucunbá, Cachetá, Quiple, Cumarral, Salita, Barrana de Upía, Cavarachía, Gachené)
    CODES: ClassVar[dict[str, str]] = {
        "ANTIOQUIA|ABREAQUI": "05004", "ANTIOQUIA|CAUCACIA": "05154", "ANTIOQUIA|CRACOLI": "05142",
        "ANTIOQUIA|MACEO": "05425", "ANTIOQUIA|PUEBLORICO": "05576", "ANTIOQUIA|SAN ANDRES": "05647",
        "ANTIOQUIA|SEGOBIA": "05736",
        "BOLIVAR|ARENAL SUR": "13042", "BOLIVAR|MARIALABAJA": "13442", "BOLIVAR|MOMPOX": "13468",
        "BOLIVAR|SAN ESTANISLAO DE KOSTA": "13647", "BOLIVAR|SANTA ROSA DE LIMA": "13683",
        "BOLIVAR|SOPLAVIENTO": "13760", "BOLIVAR|TIQUISIO": "13810",
        "BOYACA|COVARACHIA": "15218", "BOYACA|SUTAMARCHAN": "15776", "BOYACA|VENATAQUEMADA": "15861",
        "BOYACA|VILLA DE LEIVA": "15407",
        "CALDAS|SAN JOSE CALDAS": "17665", "CAQUETA|SOLITA": "18785", "CASANARE|AGUA AZUL": "85010",
        "CAUCA|EL BORDO": "19532", "CAUCA|PAEZ BELALCAZAR": "19517", "CAUCA|PAISPAMBA SOTARA": "19760",
        "CAUCA|PURACE COCONUCO": "19585", "CAUCA|GUACHENE": "19300",
        "CESAR|CODAZZI": "20013",
        "CHOCO|BAJO ABUDO": "27077", "CHOCO|PIZARRO": "27077", "CHOCO|ITSMINA": "27361",
        "CUNDINAMARCA|ANAPIOMA": "25035", "CUNDINAMARCA|CUCUNUBA": "25224", "CUNDINAMARCA|GACHETA": "25297",
        "CUNDINAMARCA|MESITAS DEL COLEGIO": "25245", "CUNDINAMARCA|QUIPILE": "25596", "CUNDINAMARCA|UBATE": "25843",
        "LA GUAJIRA|DIBUYA": "44090", "MAGDALENA|EL DIFICIL": "47058",
        "META|BARRANCA DE UPIA": "50110", "META|CUBARRAL": "50223", "META|CUMARAL": "50226",
        "META|VILLAVICENDIO": "50001",
        "NARINO|COMBITARA": "52233", "NARINO|MAGUI PAYAN": "52427", "NARINO|SAN JOSE ALBAN": "52019",
        "NARINO|SAN JOSE DE ALBAN": "52019", "NARINO|SANTA BARBARA DE ISCUANDE": "52696",
        "NARINO|SANTA BARBARA ISCUANDE": "52696", "NARINO|SANTACRUZ DE GUACHAVES": "52699",
        "NARINO|SOTOMAYOR": "52418", "NARINO|TUMACO": "52835",
        "NORTE DE SANTANDER|SALAZAR DE LAS PALMAS": "54660",
        "PUTUMAYO|LA HORMIGA": "86865", "PUTUMAYO|VALLE DEL GUAMUEZ": "86865",
        "QUINDIO|FINLANDIA": "63272", "RISARALDA|SANTA ROSA": "66682",
        "SUCRE|SINCE": "70742", "SUCRE|TOLU": "70820",
        "TOLIMA|ARMERO GUAYABAL": "73055", "TOLIMA|GUAYABAL": "73055", "TOLIMA|HERBEO": "73347",
        "TOLIMA|MARIQUITA": "73443", "TOLIMA|VILLARICA": "73873",
        "VALLE DEL CAUCA|BUGA": "76111", "VALLE DEL CAUCA|BUGA LA GRANDE": "76113",
        "VALLE DEL CAUCA|CALIMA DARIEN": "76126", "VALLE DEL CAUCA|EL DARIEN": "76126",
        # 1998-2005 and 2011-2016 reports
        "ANTIOQUIA|ANGELOPILIS": "05036", "ANTIOQUIA|EL CARMEN DE VIVORAL": "05148", "ANTIOQUIA|PUERTO VALDIVIA": "05854",
        "ANTIOQUIA|SANTO DOMINIGO": "05690", "ANTIOQUIA|VIJIA DEL FUERTE": "05873", "ANTIOQUIA|ZARAGOSA": "05895",
        "ATLANTICO|BARRANQUILA": "08001",
        "BOLIVAR|CARTAGENA DE INDIAS": "13001", "BOLIVAR|GAMBOTE": "13052", "BOLIVAR|SAN ESTANISLAO DE KOTSCA": "13647",
        "BOLIVAR|SAN ETANISLAO DE KOSTKA": "13647", "BOLIVAR|SAN PABLO SUR": "13670", "BOLIVAR|TALAIGUA": "13780",
        "BOYACA|CIENEGA": "15189", "BOYACA|MUZU": "15480", "BOYACA|TENSA": "15798",
        "CALDAS|PENSIVANIA": "17541", "CALDAS|SAN JOSE DE RISARALDA": "17665", "CALDAS|VILLLAMARIA": "17873",
        "CASANARE|NUNCHA": "85225", "CASANARE|SAN LUIS": "85325", "CAUCA|PENDAMO": "19548",
        "CESAR|VALEDUPAR": "20001", "CESAR|VALLEDURAR": "20001",
        "CHOCO|ALTO BAUDO PIE DE PATO": "27025", "CHOCO|ANDAGOYA": "27450", "CHOCO|BAJO BAUDO PIZARRO": "27077",
        "CHOCO|UNGIA": "27800",
        "CORDOBA|SAN BERNARDO": "23675", "CORDOBA|SANTA CRUZ DE LORICA": "23417",
        "CUNDINAMARCA|GUATIQUI": "25324", "CUNDINAMARCA|SANTA FE DE BOGOTA": "11001",
        "GUAINIA|PUERTO INIRIDA": "94001", "LA GUAJIRA|SANJUAN": "44650", "HUILA|SALODOBLANCO": "41660",
        "MAGDALENA|CHIBOLO": "47170", "MAGDALENA|SAN JOSE DE ARIGUANI": "47058", "META|FUENTEDEORO": "50287",
        "NARINO|COLON DE GENOVA": "52203", "NARINO|GUACHAVES": "52699", "NARINO|LOS ANDES SOTOMAYOR": "52418",
        "NARINO|RANCISCO PIZARRO": "52520", "NARINO|SANTA CRUZ DE GUACHAQUEZ": "52699",
        "NORTE DE SANTANDER|LA PLAYA DE BELEN": "54398", "NORTE DE SANTANDER|SAN CALISTO": "54670",
        "QUINDIO|CIRCACIA": "63190", "RISARALDA|BELEN": "66088", "RISARALDA|PUERTO CALDAS": "66001",
        "SAN ANDRES|SAN ANDRES ISLA": "88001", "SAN ANDRES|PROVIDENCIA SANTA CATALINA": "88564",
        "SANTANDER|BAJO RIONEGRO": "68615", "SANTANDER|CARMEN": "68235", "SANTANDER|CERRIT0": "68162",
        "SANTANDER|CERRITOS": "68162", "SANTANDER|EL PALYON": "68255", "SUCRE|SAN BENITO ABBAD": "70678",
        "VALLE DEL CAUCA|CALIMA EL DARIEN": "76126", "VALLE DEL CAUCA|CERRIT0": "76248",
        "VALLE DEL CAUCA|JUMBO": "76892", "VALLE DEL CAUCA|OVANDO": "76497",
    }

    def __init__(self):
        units = db.fetch_all("""SELECT guuid, lay_id, name, label, code, guuid_parent FROM geo.layer_data
                                WHERE lay_id IN (%s, %s)""", (f"{REGION}_lev1", f"{REGION}_lev2"))
        munis = [u for u in units if u["lay_id"].endswith("_lev2")]
        self.by_code = {str(u["code"]): u for u in munis}
        self.by_name = Places(units)
        names = Counter()
        for u in munis:
            names.update({self._key(u.get(k)) for k in ("name", "label") if u.get(k)})
        self.unique = {self._key(u.get(k)): u for u in munis for k in ("name", "label")
                       if u.get(k) and names[self._key(u.get(k))] == 1}

    @staticmethod
    def _key(name) -> str:
        return re.sub(r" D C$", "", norm(name))

    def find(self, row: dict) -> tuple[dict | None, str]:
        if row["divipola"] in self.by_code:
            return self.by_code[row["divipola"]], "divipola"
        dept = self.DEPARTMENTS.get(norm(row["department"]), row["department"])
        place = f"{norm(dept)}|{norm(row['municipality'])}"
        if self.CODES.get(place) in self.by_code:
            return self.by_code[self.CODES[place]], "alias"
        alias = self.ALIASES.get(place)
        unit, how = self.by_name.find(dept, alias or row["municipality"])
        if how in ("department", "none") and self._key(row["municipality"]) in self.unique:
            return self.unique[self._key(row["municipality"])], "unique_name"
        return unit, how


def _int(v: float | None) -> int | None:
    return round(v) if v and v > 0 else None


def event_of(row: dict) -> tuple[str, str]:
    """(DesInventar label, HIP) of a report row."""
    event = EVENT_ALIASES.get(row["event"], row["event"])
    if event == "INCENDIO":
        text = norm(f"{row.get('comments') or ''} {row.get('other') or ''}")
        return EVENTS[event] if (row["counts"].get("HECTAREAS") or 0) > 0 or WILDFIRE_WORDS.search(text) else FIRE
    return EVENTS.get(event, OTHER)


def record_body(row: dict, report: dict, unit: dict | None, how: str, serial: str) -> dict:
    label, hip = event_of(row)
    c = row["counts"]
    human = [{"humaneff_id": hid, "value": _int(c[col]), "withaffect": True}
             for col, hid in HUMAN.items() if _int(c[col])]
    damages = []
    if _int(c["VIV DESTRU"]) or _int(c["VIV AVER"]):
        damages.append({"asset_id": "C4", "total": None, "destroyed": _int(c["VIV DESTRU"]),
                        "damaged": _int(c["VIV AVER"]), "economic": None})
    for col, aid in ASSETS.items():
        v = c[col]
        if v and v > 0:
            damages.append({"asset_id": aid, "total": round(v, 2) if col == "HECTAREAS" else _int(v),
                            "destroyed": None, "damaged": None, "economic": None})
    other = [f"Otros: {row['other']}"] if row["other"] and _num(row["other"]) != 0 else []
    if any(row["rud"].values()):
        other.append("RUD: " + ", ".join(f"{k.lower()} {_int(v) or 0}" for k, v in row["rud"].items()))
    location = f"municipio: {row['municipality']}" if how in ("department", "none") else ""
    return {
        "reg_id": REGION, "serial": serial,
        "year": row["year"], "month": row["month"], "day": row["day"],
        "sources": SOURCE, "status": "published",
        "eff_other": "; ".join(other) or None, "eff_withother": None,
        "card_version": hashlib.md5(json.dumps(row, sort_keys=True, ensure_ascii=False, default=str).encode()).hexdigest(),
        "card_userdate": f"dix-dmg-ungrd|{datetime.date.today().isoformat()}",
        "comments": (f"{row['date_note']}{row['comments']} (UNGRD, consolidado anual de atención de emergencias "
                     f"{report['year']}, archivo {report['file']}, fila {row['line']}; evento: {row['event_text']})").strip(),
        "georecord": [{"geogra_id": unit["guuid"], "location": location}] if unit else [],
        "groupsrecord": [{"grp_id": hip, "grp_info": f"event:{row['event_text'].title()},cause:,magnitude=,label={label}"}],
        "human": human, "damages": damages, "disruptions": [],
    }


class OtherSources:
    """COL records of other sources in the reports' years, to skip rows already in DIX."""

    def __init__(self, years: list[int]):
        rows = db.fetch_all("""SELECT r.year, r.month, r.day, g.geogra_id, gr.grp_id,
                                      (SELECT array_agg(h.value) FROM dmg.human h WHERE h.record_id = r.rec_uuid
                                       AND h.humaneff_id IN ('a2a_tot', 'victims', 'indaffected', 'COL=ext_eef004')) figures,
                                      (SELECT sum(h.value) FROM dmg.human h WHERE h.record_id = r.rec_uuid
                                       AND h.humaneff_id = 'a2a_tot') deaths
                               FROM dmg.records r
                               JOIN dmg.georecord g ON g.record_id = r.rec_uuid JOIN dmg.groupsrecord gr ON gr.record_id = r.rec_uuid
                               WHERE r.reg_id = %s AND r.year = ANY(%s) AND coalesce(r.sources, '') <> %s""",
                            (REGION, sorted(set(years)), SOURCE))
        self.exact = {(r["year"], r["month"], r["day"], r["geogra_id"], r["grp_id"]) for r in rows}
        self.by_place: dict[str, list[dict]] = {}
        for r in rows:
            r["date"] = _day(r["year"], r["month"], r["day"])
            if r["date"]:
                self.by_place.setdefault(r["geogra_id"], []).append(r)

    def __contains__(self, key: tuple) -> bool:  # (year, month, day, geogra_id, grp_id), as before
        return key in self.exact

    def near(self, row: dict, geogra_id: str, hip: str) -> bool:
        """A card of the place within NEAR_DAYS with the same deaths (any HIP: DesInventar coded mine accidents as
        floods or landslides), or with the same or a rain-related HIP and no figures in the row or the same deaths,
        persons or families. Same = within 1 or 5%."""
        date = _day(row["year"], row["month"], row["day"])
        if not date:
            return False
        c = row["counts"]
        figures = [c[k] for k in ("MUERTOS", "PERSONAS", "FAMILIAS") if c[k]]
        no_figures = not any(c.values())
        same = lambda v, f: v and abs(v - f) <= max(1, 0.05 * f)
        for r in self.by_place.get(geogra_id, []):
            if abs((r["date"] - date).days) > NEAR_DAYS:
                continue
            if c["MUERTOS"] and same(r["deaths"], c["MUERTOS"]):
                return True
            if r["grp_id"] != hip and not (r["grp_id"] in RAIN_HIPS and hip in RAIN_HIPS):
                continue
            if no_figures or any(same(v, f) for f in figures for v in (r["figures"] or [])):
                return True
        return False


def _day(y, m, d) -> datetime.date | None:
    try:
        return datetime.date(y, m or 1, d or 1)
    except (TypeError, ValueError):
        return None


def build(reports: list[dict], units: Units, existing_other: OtherSources) -> tuple[list[tuple[str, dict]], dict]:
    out, checks = [], {"files": [], "places": Counter(), "department_only": Counter(), "no_place": Counter(),
                       "societal_events": Counter(), "in_other_source": Counter(), "near_other_source": Counter(),
                       "earlier_events": {r["file"]: len(r.get("earlier_events", [])) for r in reports},
                       "date_fixed": 0, "no_day": 0}
    for rep in reports:
        seen = Counter()
        for row in rep["rows"]:
            unit, how = units.find(row)
            checks["places"][how] += 1
            if how in ("department", "none"):
                checks["department_only" if how == "department" else "no_place"][f"{row['department']} / {row['municipality']}"] += 1
            if how == "none":  # abroad (PERÚ, IRAK- IRAN, OCEANO_PACIFICO): not a Colombian record
                continue
            label, hip = event_of(row)
            if hip == OTHER[1]:
                checks["societal_events"][row["event_text"]] += 1
            # already in DIX under its HIP or the one it had before the 2026-11-17 review (rows skipped then stay
            # skipped)
            hips = {hip, PREVIOUS_HIP.get(row["event"], hip)}
            if unit and any((row["year"], row["month"], row["day"], unit["guuid"], h) in existing_other for h in hips):
                checks["in_other_source"][rep["year"]] += 1
                continue
            if unit and rep["year"] < OVERLAP_UNTIL and any(existing_other.near(row, unit["guuid"], h) for h in hips):
                checks["near_other_source"][rep["year"]] += 1
                continue
            checks["date_fixed"] += bool(row["date_note"])
            checks["no_day"] += row["day"] is None
            place = row["divipola"] or norm(f"{row['department']} {row['municipality']}").replace(" ", "")
            key = f"{rep['year']}|{row['year']}-{row['month']}-{row['day']}|{place}|{row['event']}"
            n = seen[key]
            seen[key] += 1
            rid = str(uuid.uuid5(NAMESPACE, f"{SOURCE}|{REGION}|{key}|{n}"))
            date = f"{row['year']}{row['month'] or 0:02d}{row['day'] or 0:02d}"
            serial = f"UNGRD-{date}-{(unit or {}).get('code') or place}-{label}" + (f"-{n + 1}" if n else "")
            out.append((rid, record_body(row, rep, unit, how, serial)))
        checks["files"].append({"file": rep["file"], "year": rep["year"], "rows": len(rep["rows"]),
                                "records": sum(1 for _, b in out if b["comments"].find(f"archivo {rep['file']}") >= 0)})
    for k in ("department_only", "no_place", "societal_events"):
        checks[k] = dict(checks[k].most_common(30))
    return out, checks


def run(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(prog="dix-dmg-ungrd",
                                description="Import UNGRD yearly emergency reports (.xls) as Colombia records")
    p.add_argument("files", nargs="+", type=Path, help="REPORTE / EMERGENCIAS .xls files, one per year")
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
    reports = []
    for f in files:
        reports.append(read_report(f))
        log.info("%s: %s rows", f.name, len(reports[-1]["rows"]))
    db.init_pool(settings.conninfo, 1, 2, "dix-dmg-ungrd")
    try:
        bad_hips = sorted({h for _, h in [*EVENTS.values(), OTHER]} - set(q.hips_index()))
        if bad_hips:
            raise SystemExit(f"HIPs not in {settings.hips_catalogue}: {', '.join(bad_hips)}")
        records, checks = build(reports, Units(), OtherSources([r["year"] for r in reports]))
        existing = q.record_versions(REGION)
        hips_now = q.record_hips(REGION, SOURCE)
        withdrawn = q.withdrawn_records(REGION)  # not published (e.g. superseded): left as they are
        stats = Counter()
        errors: dict[str, list[str]] = {}
        for rid, body in records:
            if rid in withdrawn:
                stats["not_published_kept"] += 1
                continue
            if rid in existing:
                same_hip = hips_now.get(rid, set()) == {g["grp_id"] for g in body["groupsrecord"]}
                if existing[rid] == body["card_version"] and same_hip:
                    stats["unchanged"] += 1
                    continue
                if a.keep_existing:
                    stats["kept_existing"] += 1
                    continue
                kind = "updated"
            else:
                kind = "new"
            errs = q.validate_record(body)
            if not errs and not a.dry_run:
                q.upsert_record(rid, body)
            if errs:
                stats["failed"] += 1
                for e in errs:
                    errors.setdefault(e, []).append(body["serial"])
            else:
                stats[f"would_be_{kind}" if a.dry_run else kind] += 1
            if sum(stats.values()) % 2000 == 0:
                log.info("%s", dict(stats))
        refreshed = q.refresh_views() if not a.dry_run and (stats["new"] or stats["updated"]) else None
        out = {"dry_run": a.dry_run, "records": len(records), **dict(stats),
               "refreshed": bool(refreshed), "errors": {k: v[:20] for k, v in errors.items()},
               **{k: (dict(v) if isinstance(v, Counter) else v) for k, v in checks.items()}}
        print(json.dumps(out, indent=1, ensure_ascii=False, default=str))
    finally:
        db.close_pool()


if __name__ == "__main__":
    run()
