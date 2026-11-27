# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: di8-import - an independent program that loads a DesInventar 8 SQLite database
# (desinventar.db with its geocarto0N shapefiles) covering one unit of a DIX region - a city's
# own inventory, e.g. IDIGER's Bogota - under that unit, through the dix REST APIs only
# (Geography and Damages write endpoints; it reads no DIX database and imports no DIX code):
#   uv run --project importers/di8_sqlite di8-import --sqlite C:\etc\Bogota --region COL \
#       --under 11001 --source IDIGER --source-name "IDIGER Bogotá (DesInventar)" [--supersede] [--dry-run]
# - geography: the database's levels become the region's next levels under the unit (Bogota is
#   COL level 2: Localidad -> 3, UPZ -> 4, Barrio/Vereda -> 5); unit codes are the unit's code +
#   the DesInventar code; boundaries from the shapefiles (read in order from the .shp, so a
#   damaged .shx does not matter), matched by the column holding the codes, else by name within
#   the parent unit found by location.
# - effects: the standard DesInventar fields go to the base effects the region links (by their
#   DesInventar variable, as DIX_ETL does); the extra (EEF) fields to base disaggregations
#   (deaths / injured of children and adults) or to region-defined effects
#   "<REG>=<source>_eefNNN", added to the region's links; text and date fields go to comments.
# - datacards: one record per card (id = uuid5 of the source and DisasterId: a re-run sends only
#   what is missing), hazard type from EVENTS (DesInventar code or Spanish name) or Societal,
#   the source in `sources` and grp_info ("source:<SOURCE>,event:...", which DIX_ETL's
#   reclassify does not touch); READY cards are drafts.
# - --supersede: the region's other published records in the unit over the cards' period are set
#   to status "revision" (out of every analysis, kept in the database; their ids are written to
#   the report so they can be set back to published).

import argparse
import hashlib
import itertools
import json
import logging
import os
import re
import sqlite3
import struct
import sys
import unicodedata
import uuid
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx
import shapefile

log = logging.getLogger("di8-import")

NAMESPACE = uuid.UUID("6f1c2e1a-9d3b-4a8e-b7a4-2c6d0e5f9b11")  # record ids of SQLite datacards
SOCIETAL_HIP = "hips210_1043"

ROAD, SOCIETAL = "hips210_78685", None  # None: Societal
# DesInventar event (predefined code or Spanish name, normalized) -> HIP; COL's importers use the same HIPs
EVENTS = {
    "ACCIDENTE DE TRANSITO": ROAD,
    "ACCIDENTE FERROVIARIO": "hips210_78684",          # Rail Accident
    "ACCIDENTE AEREO": "hips210_1093",                 # Transportation Accidents (as UNGRD's)
    "ACCIDENTE": "hips210_1044", "ACCIDENT": "hips210_1044",
    "DANOS EN LINEAS VITALES": "hips210_1086",         # Structural Failure (lifelines in general)
    "DANO ALCANTARILLADO": "hips210_1086",             # sewerage: no own HIP
    "DANO ENERGIA": "hips210_78647",                   # Power Outage / Blackout
    "DANO ACUEDUCTO": "hips210_78649",                 # Water Supply Failure
    "DANO TELECOMUNICACIONES": "hips210_78650",        # Radio and Other Telecommunication Failures
    "DANO GAS": "hips210_78667",                       # Safety Hazards Associated with Oil and Gas
    "ESCAPE DE GAS": "hips210_78663", "LEAK": "hips210_78663",                 # Leaks and Spills
    "DERRAME SUSTANCIAS QUIMICAS PELIGROSAS": "hips210_78663",
    "CONTAMINACION": "hips210_78661", "POLLUTION": "hips210_78661",
    "EXPLOSION": "hips210_78662",
    "INCENDIO": "hips210_78665", "FIRE": "hips210_78665",                      # Fire (technological)
    "INCENDIO FORESTAL": "hips210_78521", "FORESTFIRE": "hips210_78521",       # Wildfires
    "COLAPSO ESTRUCTURAL": "hips210_1086", "STRUCTURE": "hips210_1086",
    "INTOXICACION": "hips210_78403",
    "EPIDEMIA": "hips210_1053", "EPIDEMIC": "hips210_1053",
    "PLAGA": "hips210_1037", "PLAGUE": "hips210_1037",
    "ATAQUE DE ABEJAS": "hips210_78391",               # Human-Wildlife Conflict
    "EMERGENCIA EN EVENTOS MASIVOS": "hips210_78632", "PANIC": "hips210_78632",
    "FENOMENO REMOCION EN MASA": "hips210_94093", "LANDSLIDE": "hips210_94093",
    "ENCHARCAMIENTO": "hips210_78575",                 # Ponding (Drainage) Flooding
    "INUNDACION": "hips210_94492", "FLOOD": "hips210_94492",
    "AVALANCHA ALUD": "hips210_78571", "AVALANCHE": "hips210_78571",          # debris flow, as UNGRD's AVALANCHA
    "AVENIDA TORRENCIAL": "hips210_78571", "SPATE": "hips210_78571",
    "LLUVIAS": "hips210_94464", "RAIN": "hips210_94464",
    "VENDAVAL": "hips210_78625", "STRONGWIND": "hips210_78625",
    "GRANIZADA": "hips210_78601", "HAILSTORM": "hips210_78601",
    "TORMENTA ELECTRICA": "hips210_78567", "ELECTRICSTORM": "hips210_78567",
    "TORNADO": "hips210_78624",
    "SISMO": "hips210_78531", "EARTHQUAKE": "hips210_78531",
    "SEQUIA": "hips210_78600", "DROUGHT": "hips210_78600",
    "HELADA": "hips210_78611", "FROST": "hips210_78611",
    "ACTIVIDAD VOLCANICA": "hips210_1069", "ERUPTION": "hips210_1069",
    "HURACAN": "hips210_78622", "HURRICANE": "hips210_78622",
    "MAREJADA": "hips210_78592", "SURGE": "hips210_78592",
    "OTRO": SOCIETAL, "OTHER": SOCIETAL,
}

# Standard DesInventar 8 columns -> the DesInventar API variables the region's base effects use
HUMAN = {"EffectPeopleDead": ("eff_deaths", "eff_withdeaths"), "EffectPeopleMissing": ("eff_missing", "eff_withmissing"),
         "EffectPeopleInjured": ("eff_injured", "eff_withinjured"),
         "EffectPeopleHarmed": ("eff_directaffected", "eff_withdirectaffected"),        # damnificados (victims)
         "EffectPeopleAffected": ("eff_indirectaffected", "eff_withindirecaffected"),   # afectados
         "EffectPeopleEvacuated": ("eff_evacuated", "eff_withevacuated"),
         "EffectPeopleRelocated": ("eff_relocated", "eff_withrelocated")}
AMOUNTS = {"EffectHousesDestroyed": "eff_dstdwelling", "EffectHousesAffected": "eff_dmgdwelling",
           "EffectRoads": "eff_roads", "EffectFarmingAndForest": "eff_crops", "EffectLiveStock": "eff_livestock",
           "EffectEducationCenters": "eff_educationcenters", "EffectMedicalCenters": "eff_healthcenters",
           "EffectLossesValueLocal": "eff_losseslcu", "EffectLossesValueUSD": "eff_lossesusd"}
SECTORS = {"SectorTransport": "eff_transport_sec", "SectorCommunications": "eff_withcomm_sec",
           "SectorRelief": "eff_withrelief_sec", "SectorAgricultural": "eff_withagricultural_sec",
           "SectorWaterSupply": "eff_withwatersupply_sec", "SectorSewerage": "eff_withsewerage_sec",
           "SectorEducation": "eff_witheducation_sec", "SectorPower": "eff_withpowersupply_sec",
           "SectorIndustry": "eff_withindustrial_sec", "SectorHealth": "eff_withhealth_sec"}

# Extra (EEF) fields by their normalized label: ("base", variable of a base effect),
# ("human", type, English), ("asset", sector, measure, kind, English) or ("text",)
H, A = "human", "asset"
EEF = {
    "TERRENO AFECTADO M2": (A, "04", "m2", "asset", "Land affected"),
    "CONSTRUCCION AFECTADA M2": (A, "0203", "m2", "asset", "Built area damaged"),
    "CONSTRUCCION DESTRUIDA M2": (A, "0203", "m2", "asset", "Built area destroyed"),
    "VEHICULOS": (A, "0301", "units", "asset", "Vehicles"),
    "HORAS SIN SERV SANIT": (A, "0305", "hours", "indicator", "Hours without sanitation service"),
    "HORAS SIN SERV ENERGIA": (A, "0302", "hours", "indicator", "Hours without power"),
    "HORAS SIN SERV GAS": (A, "0302", "hours", "indicator", "Hours without gas service"),
    "HORAS SIN SERV EDUCAT": (A, "0202", "hours", "indicator", "Hours without education service"),
    "HORAS SIN SERV SALUD": (A, "0201", "hours", "indicator", "Hours without health service"),
    "HORAS SIN MOVILIDAD": (A, "0301", "hours", "indicator", "Hours without mobility"),
    "VIA CERRADA M": (A, "0301", "m", "asset", "Road closed"),
    "ALCANTAR AFECTADO M": (A, "0305", "m", "asset", "Sewer network affected"),
    "ACUEDUCTO AFECTADO M": (A, "0304", "m", "asset", "Water network affected"),
    "RED ENERGIA AFECTADA M": (A, "0302", "m", "asset", "Power network affected"),
    "RED GAS AFECTADA M": (A, "0302", "m", "asset", "Gas network affected"),
    "ESTUDIANTES AFECTADOS": (H, "otherhuman", "Students affected"),
    "CAMAS HOSPITAL FUERA DE SERV": (A, "0201", "units", "asset", "Hospital beds out of service"),
    "M2 DE PUENTE VEHICULAR DESTR": (A, "0301", "m2", "asset", "Vehicular bridge destroyed"),
    "M2 DE PUENTE VEHICULAR AFECT": (A, "0301", "m2", "asset", "Vehicular bridge damaged"),
    "M2 DE PUENTE PEATONAL DESTR": (A, "0301", "m2", "asset", "Pedestrian bridge destroyed"),
    "M2 DE PUENTE PEATONAL AFECT": (A, "0301", "m2", "asset", "Pedestrian bridge damaged"),
    "M2 CONSTR AFECTAD FABRICA": (A, "0102", "m2", "asset", "Factory built area damaged"),
    "M2 CONSTR DESTRUID FABRICA": (A, "0102", "m2", "asset", "Factory built area destroyed"),
    "M2 CONSTR AFECTAD LOCALES": (A, "0102", "m2", "asset", "Shop built area damaged"),
    "M2 CONSTR DESTRUID LOCALES": (A, "0102", "m2", "asset", "Shop built area destroyed"),
    "TRABAJADORES CESANTES": (H, "otherhuman", "Workers out of work"),
    "HORAS CESANTES FABR LOCALES": (A, "0102", "hours", "indicator", "Hours lost in factories and shops"),
    "MUERTOS NINOS": ("base", "ext_deaths_children"),
    "MUERTOS ADULTOS": ("base", "ext_deaths_adults"),
    "HERIDOS NINOS": ("base", "ext_injured_children"),
    "HERIDOS ADULTOS": ("base", "ext_injured_adults"),
    "AFECTADOS NINOS": (H, "indirectaffected", "Affected, children"),
    "AFECTADOS ADULTOS": (H, "indirectaffected", "Affected, adults"),
    "AFECTADOS FAMILIAS": (H, "otherhuman", "Affected families"),
    "EVACUADOS NINOS": (H, "evacuated", "Evacuated, children"),
    "EVACUADOS ADULTOS": (H, "evacuated", "Evacuated, adults"),
    "EVACUADOS FAMILIAS": (H, "otherhuman", "Evacuated families"),
    "FIN DE EVENTO": ("text",),
    "RECOMENDACIONES": ("text",),
    "HORAS SIN TELECOMUN": (A, "0303", "hours", "indicator", "Hours without telecommunications"),
    "M2 RED TELECOMUN AFECTADA": (A, "0303", "m2", "asset", "Telecommunications network affected"),
    "PERSONAS ANOS PERDIDOS": (A, "0201", "years", "indicator", "Years of life lost"),
    "VIV AFECTADAS VALOR": (A, "0203", "currency", "money", "Value of damaged dwellings"),
    "VIV DESTRUIDAS VALOR": (A, "0203", "currency", "money", "Value of destroyed dwellings"),
    "VEHICULOS VALOR": (A, "0301", "currency", "money", "Value of vehicles"),
    "AMBIENTE TONELADASCO2": (A, "04", "tCO2", "indicator", "Environment: tonnes of CO2"),
    "ACUEDUCTO INTERRUPCION": (A, "0304", "currency", "money", "Water supply: cost of the interruption"),
    "ACUEDUCTO HORAS SIN SERVICIO": (A, "0304", "hours", "indicator", "Water supply: hours without service"),
    "ALCANTARILLADO VR DANO RED": (A, "0305", "currency", "money", "Sewerage: value of network damage"),
    "ACUEDUCTO VR DANO RED": (A, "0304", "currency", "money", "Water supply: value of network damage"),
    "ELECTRICIDAD INTERRUPCION": (A, "0302", "currency", "money", "Electricity: cost of the interruption"),
    "ELECTRICIDAD HORAS SIN SERV": (A, "0302", "hours", "indicator", "Electricity: hours without service"),
    "ELECTRICIDAD VR DANO RED": (A, "0302", "currency", "money", "Electricity: value of network damage"),
    "GAS INTERRUPCION": (A, "0302", "currency", "money", "Gas: cost of the interruption"),
    "GAS HORAS SIN SERVICIO": (A, "0302", "hours", "indicator", "Gas: hours without service"),
    "GAS VR DANO RED": (A, "0302", "currency", "money", "Gas: value of network damage"),
    "TELECOMUN INTERRUPCION": (A, "0303", "currency", "money", "Telecommunications: cost of the interruption"),
    "TELECOMUN HORAS SIN SERVICIO": (A, "0303", "hours", "indicator", "Telecommunications: hours without service"),
    "TELECOMUN VR DANO RED": (A, "0303", "currency", "money", "Telecommunications: value of network damage"),
    "EDUCACION INTERRUPCION": (A, "0202", "currency", "money", "Education: cost of the interruption"),
    "EDUCACION HORAS SIN SERVICIO": (A, "0202", "hours", "indicator", "Education: hours without service"),
    "SALUD INTERRUPCION": (A, "0201", "currency", "money", "Health: cost of the interruption"),
    "SALUD HORAS SIN SERVICIO": (A, "0201", "hours", "indicator", "Health: hours without service"),
    "TRANSPORTE VR DANO VIAS PTES": (A, "0301", "currency", "money", "Transport: value of road and bridge damage"),
    "PRODUCCION VR DANOS CONSTRUC": (A, "0102", "currency", "money", "Production: value of building damage"),
    "PRODUCCION VR HORAS CESANTES": (A, "0102", "currency", "money", "Production: value of hours lost"),
    "TRANSPORTE INTERRUPCION": (A, "0301", "currency", "money", "Transport: cost of the interruption"),
    "M2 CONSTR AFECTAD COLEGIO": (A, "0202", "m2", "asset", "School built area damaged"),
    "M2 CONSTR DESTRUID COLEGIO": (A, "0202", "m2", "asset", "School built area destroyed"),
    "M2 CONSTR AFECTAD HOSPITAL": (A, "0201", "m2", "asset", "Hospital built area damaged"),
    "M2 CONSTR DESTRUID HOSPITAL": (A, "0201", "m2", "asset", "Hospital built area destroyed"),
    "EDUCACION VR DANOS COLEGIOS": (A, "0202", "currency", "money", "Education: value of school damage"),
    "SALUD VR DANOS HOSPITALES": (A, "0201", "currency", "money", "Health: value of hospital damage"),
    "PRODUCCION VR HECTAREAS": (A, "0101", "currency", "money", "Production: value of hectares"),
}

LEVEL_LABELS = {"LOCALIDAD": "Locality", "UPZ": "UPZ (zonal planning unit)", "BARRIO VEREDA": "Neighbourhood / rural area"}


def norm(text) -> str:
    """Upper case, no accents, letters and digits separated by single spaces ('Daño gas' -> 'DANO GAS')."""
    s = unicodedata.normalize("NFKD", str(text or "")).encode("ascii", "ignore").decode().upper()
    return re.sub(r"[^A-Z0-9]+", " ", s).strip()


def text(value):
    """SQLite text as DesInventar stored it: UTF-8, else Windows Latin-1; 'Ð' is a mangled 'Ñ'."""
    if isinstance(value, bytes):
        try:
            value = value.decode("utf-8")
        except UnicodeDecodeError:
            value = value.decode("cp1252", "replace")
        return value.replace("Ð", "Ñ").replace("ð", "ñ")
    return value


def _n(v) -> float | None:
    if v in (None, ""):
        return None
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def to_int(v) -> int | None:
    return None if v is None else int(v + 0.5) if v >= 0 else -int(-v + 0.5)


def codes(value: str | None) -> list[str]:
    """'=a || =b' -> ['a', 'b'] (DIX effect source codes)."""
    return [c.strip().lstrip("=") for c in (value or "").replace(" ", "").split("||") if c.strip()]


# ================================================================ DIX API

class Dix:
    """The Geography and Damages REST APIs (directly or through the dashboard)."""

    def __init__(self, geo_url: str, dmg_url: str, token: str | None, dry_run: bool):
        headers = {"User-Agent": "di8-import/1.0"}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        self.geo = httpx.Client(base_url=geo_url.rstrip("/") + "/geo/v1", headers=headers, timeout=300)
        self.dmg = httpx.Client(base_url=dmg_url.rstrip("/") + "/dmg/v1", headers=headers, timeout=300)
        self.dry_run = dry_run

    @staticmethod
    def _ok(r: httpx.Response):
        if r.status_code >= 400:
            raise RuntimeError(f"{r.request.method} {r.request.url}: {r.status_code} {r.text[:500]}")
        return r.json()

    def get(self, api, path, **params):
        return self._ok(getattr(self, api).get(path, params=params))

    def put(self, api, path, body):
        if self.dry_run:
            return None
        return self._ok(getattr(self, api).put(path, json=body))

    def post(self, api, path, body=None):
        if self.dry_run:
            return None
        return self._ok(getattr(self, api).post(path, json=body))


# =========================================================== the database

class Source:
    """The SQLite database and its shapefiles (the files next to desinventar.db)."""

    def __init__(self, path: str | Path):
        path = Path(path)
        self.db_path = path / "desinventar.db" if path.is_dir() else path
        self.dir = self.db_path.parent
        if not self.db_path.exists():
            raise SystemExit(f"{self.db_path} not found")
        self.con = sqlite3.connect(f"file:{self.db_path}?mode=ro", uri=True)
        self.con.text_factory = bytes
        self.con.row_factory = lambda cur, row: {d[0]: text(v) for d, v in zip(cur.description, row)}

    def rows(self, sql: str, params=()) -> list[dict]:
        return self.con.execute(sql, params).fetchall()

    def levels(self) -> list[dict]:
        return self.rows("""SELECT l.GeoLevelId AS level, l.GeoLevelName AS name, c.GeoLevelLayerFile AS file
                            FROM GeoLevel l LEFT JOIN GeoCarto c ON c.GeoLevelId = l.GeoLevelId ORDER BY l.GeoLevelId""")

    def geography(self) -> list[dict]:
        return self.rows("""SELECT GeographyId AS id, GeographyCode AS code, GeographyName AS name,
                                   GeographyLevel AS level FROM Geography ORDER BY GeographyId""")

    def events(self) -> dict[str, str]:
        return {r["EventId"]: r["EventName"] for r in self.rows("SELECT EventId, EventName FROM Event")}

    def causes(self) -> dict[str, str]:
        return {r["CauseId"]: r["CauseName"] for r in self.rows("SELECT CauseId, CauseName FROM Cause")}

    def eefields(self) -> list[dict]:
        return self.rows("SELECT EEFieldId AS id, EEFieldLabel AS label, EEFieldType AS type FROM EEField ORDER BY EEFieldId")

    def eef_with_data(self, fields: list[dict]) -> set[str]:
        cols = [f["id"] for f in fields]
        row = self.con.execute("SELECT " + ", ".join(
            f"sum(CASE WHEN {c} IS NOT NULL AND {c} <> '' AND {c} <> 0 THEN 1 ELSE 0 END)" for c in cols)
            + " FROM EEData").fetchone()
        return {c for c, n in zip(cols, row.values()) if n}

    def count(self) -> int:
        return self.con.execute("SELECT count(*) AS n FROM Disaster").fetchone()["n"]

    def cards(self, batch: int = 2000):
        eef = [r["name"] for r in self.rows("PRAGMA table_info(EEData)") if re.fullmatch(r"EEF\d+", r["name"] or "")]
        cur = self.con.execute("SELECT d.*" + "".join(f", e.{c}" for c in eef)
                               + " FROM Disaster d LEFT JOIN EEData e ON e.DisasterId = d.DisasterId"
                               " ORDER BY d.DisasterBeginTime, d.DisasterId")
        while rows := cur.fetchmany(batch):
            yield from rows

    def shapes(self, file: str) -> dict | None:
        """Records and polygons of a geocarto shapefile, read in order from the .shp (its .shx may be damaged)."""
        stem = self.dir / file
        shp, dbf, prj = stem.with_suffix(".shp"), stem.with_suffix(".dbf"), stem.with_suffix(".prj")
        if not shp.exists() or not dbf.exists():
            return None
        with open(dbf, "rb") as f:
            reader = shapefile.Reader(dbf=f, encoding="latin-1")
            fields = [x[0] for x in reader.fields[1:]]
            records = [dict(zip(fields, r)) for r in reader.records()]
        data = shp.read_bytes()
        shapes, off = [], 100
        for _ in records:  # one shape per dbf record
            if off >= len(data):
                break
            _num, length = struct.unpack(">2i", data[off:off + 8])
            shapes.append(_polygon(data[off + 8:off + 8 + length * 2]))
            off += 8 + length * 2
        return {"fields": fields, "records": records, "shapes": shapes, "bbox": struct.unpack("<4d", data[36:68]),
                "prj": prj.read_text("latin-1") if prj.exists() else None}


def _polygon(content: bytes) -> dict | None:
    """GeoJSON MultiPolygon of a shapefile polygon record; outer rings clockwise, holes after their ring."""
    stype = struct.unpack("<i", content[:4])[0]
    if stype == 0:
        return None
    if stype not in (5, 15, 25):
        raise SystemExit(f"shape type {stype} is not a polygon")
    nparts, npoints = struct.unpack("<2i", content[36:44])
    parts = list(struct.unpack(f"<{nparts}i", content[44:44 + 4 * nparts])) + [npoints]
    pts = struct.unpack(f"<{2 * npoints}d", content[44 + 4 * nparts:44 + 4 * nparts + 16 * npoints])
    xy = [[pts[2 * i], pts[2 * i + 1]] for i in range(npoints)]
    polys = []
    for ring in (xy[parts[i]:parts[i + 1]] for i in range(nparts)):
        area = sum(a[0] * b[1] - b[0] * a[1] for a, b in itertools.pairwise(ring))
        if area <= 0 or not polys:
            polys.append([ring])
        else:
            polys[-1].append(ring)
    return {"type": "MultiPolygon", "coordinates": polys}


def to_wgs84(shp: dict):
    """A function converting (x, y) lists to longitude/latitude, or None when they already are."""
    lonlat = lambda x, y: -180 <= x <= 180 and -90 <= y <= 90
    b = shp["bbox"]
    if not shp["prj"]:
        if not (lonlat(b[0], b[1]) and lonlat(b[2], b[3])):
            raise SystemExit(f"a shapefile without .prj whose coordinates are not longitude/latitude (bbox {b})")
        return None
    from pyproj import CRS, Transformer
    crs = CRS.from_user_input(shp["prj"])
    if crs.equals(CRS.from_epsg(4326), ignore_axis_order=True):
        return None
    t = Transformer.from_crs(crs, "EPSG:4326", always_xy=True)
    return lambda xs, ys: t.transform(xs, ys)


def project(geom: dict, conv) -> dict:
    if conv is None:
        return geom
    def rings(c):
        if c and isinstance(c[0][0], (int, float)):
            xs, ys = conv([p[0] for p in c], [p[1] for p in c])
            return [[x, y] for x, y in zip(xs, ys)]
        return [rings(p) for p in c]
    return {"type": geom["type"], "coordinates": rings(geom["coordinates"])}


def _inside(pt, geom) -> bool:
    x, y = pt
    hit = False
    for poly in geom["coordinates"]:
        for ring in poly:
            for (x1, y1), (x2, y2) in itertools.pairwise(ring):
                if (y1 > y) != (y2 > y) and x < (x2 - x1) * (y - y1) / (y2 - y1) + x1:
                    hit = not hit
    return hit


def _sample(geom, n: int = 25):
    pts = [p for poly in geom["coordinates"] for p in poly[0]]
    return pts[::max(1, len(pts) // n)]


def _bare(name) -> str:
    """Shapefile name without a 'Rural - ' / 'Urbano - ' prefix, normalized."""
    return norm(re.sub(r"^\s*(rural|urbano)\s*-\s*", "", str(name or ""), flags=re.IGNORECASE))


# ============================================================== geography

def parent_unit(dix: Dix, reg: str, under: str) -> dict:
    """The unit the database covers: a geo_id, or a code of the region's units (e.g. '11001')."""
    for level in range(7):
        units = dix.get("geo", f"/regions/{reg}/levels/{level}/units")
        if not units and level > 0:
            break
        unit = next((u for u in units if under in (u.get("geo_id"), str(u.get("code")))), None)
        if unit:
            unit["level"] = level
            return unit
    raise SystemExit(f"--under {under}: no admin unit of {reg} with that geo_id or code")


def import_geography(dix: Dix, reg: str, src: Source, parent: dict) -> tuple[dict, dict]:
    """The database's levels under `parent`; returns (stats, DesInventar GeographyId -> geo_id)."""
    units = src.geography()
    by_id = {u["id"]: u for u in units}
    code_of = lambda u: f"{parent['code']}{u['code']}"
    stats, geo_ids, matched = {}, {}, {}
    for lv in src.levels():
        level = parent["level"] + 1 + int(lv["level"])
        mine = [u for u in units if int(u["level"]) == int(lv["level"])]
        body = {"label": LEVEL_LABELS.get(norm(lv["name"]), lv["name"]),
                "units": [{"code": code_of(u), "name": u["name"], "label": norm(u["name"]),
                           "parent_code": parent["code"] if int(lv["level"]) == 0 else code_of(by_id[u["id"][:-5]])}
                          for u in mine]}
        res = dix.put("geo", f"/regions/{reg}/levels/{level}/units", body)
        out = {"units": len(mine)}
        if res:
            out.update(created=len(res.get("created") or []), updated=res.get("updated"),
                       missing_parent=(res.get("missing_parent") or [])[:20])
            have = {str(u["code"]): u["geo_id"] for u in dix.get("geo", f"/regions/{reg}/levels/{level}/units")}
            geo_ids.update({u["id"]: have[code_of(u)] for u in mine if code_of(u) in have})
        geoms, how = match_shapes(src, lv, mine, matched)
        out.update(how)
        if geoms:
            items = [(code_of(by_id[i]), g) for i, g in geoms.items()]
            done = 0
            for k in range(0, len(items), 100):
                res = dix.put("geo", f"/regions/{reg}/levels/{level}/geometries", {"geometries": dict(items[k:k + 100])})
                done += (res or {}).get("updated", 0)
            out["boundaries_stored"] = done
        stats[f"level {level} ({lv['name']})"] = out
        log.info("geography level %s (%s): %s", level, lv["name"], {k: v for k, v in out.items() if k != "units_without_boundary"})
    return stats, geo_ids


def match_shapes(src: Source, lv: dict, units: list[dict], done: dict) -> tuple[dict, dict]:
    """GeographyId -> geometry: by the shapefile column holding the codes, else by name within the parent."""
    shp = src.shapes(lv["file"]) if lv.get("file") else None
    if not shp:
        return {}, {"boundaries": "no shapefile"}
    conv = to_wgs84(shp)
    geoms = [project(g, conv) if g else None for g in shp["shapes"]]
    codes_ = {u["code"]: u["id"] for u in units}
    names = {norm(u["name"]) for u in units}
    code_col = max(shp["fields"], key=lambda f: sum(str(r[f]).strip() in codes_ for r in shp["records"]))
    name_col = max(shp["fields"], key=lambda f: sum(_bare(r[f]) in names for r in shp["records"]))
    out, stats, pending = {}, Counter(), []
    for rec, geom in zip(shp["records"], geoms):
        uid = codes_.get(str(rec[code_col]).strip())
        if geom and uid and uid not in out:
            out[uid] = geom
            stats["by code"] += 1
        elif geom:
            pending.append((rec, geom))
    by_name: dict[str, list[str]] = {}
    for u in units:
        if u["id"] not in out:
            by_name.setdefault(norm(u["name"]), []).append(u["id"])
    for rec, geom in pending:
        cands = [c for c in by_name.get(_bare(rec[name_col]), []) if c not in out]
        if cands and done:  # the candidate whose parent holds the shape
            pts = _sample(geom)
            score = lambda c, pts=pts: sum(_inside(p, done[c[:-5]]) for p in pts) if c[:-5] in done else 0
            cands.sort(key=score, reverse=True)
            if len(cands) > 1 and score(cands[0]) == score(cands[1]):
                cands = []
        if cands:
            out[cands[0]] = geom
            stats["by name"] += 1
        else:
            stats["shapes not matched"] += 1
    done.update(out)
    return out, {"code_column": code_col, "name_column": name_col, **dict(stats),
                 "units_without_boundary": [u["name"] for u in units if u["id"] not in out]}


# ================================================================ effects

def import_effects(dix: Dix, reg: str, src: Source, source: str) -> tuple[dict, dict, dict]:
    """Region-defined effects of the EEF fields with data, linked to the region.
    Returns (stats, {"vars": EEFieldId -> card variable, "texts": EEFieldId -> label}, the region's links)."""
    fields = src.eefields()
    with_data = src.eef_with_data(fields)
    catalog = dix.get("dmg", "/effects/catalog", reg_id=reg)
    humans = {h["id"]: h for h in catalog["human_effects"]}
    assets = {a["id"] for a in catalog["assets"]}
    links = [{k: lk.get(k) for k in ("humaneff_id", "sector_id", "asset_id", "extid")} for lk in catalog["links"]]
    have = {(lk["humaneff_id"], lk["sector_id"], lk["asset_id"]) for lk in links}
    eef, unknown, created = {"vars": {}, "texts": {}}, [], Counter()
    for f in fields:
        spec = EEF.get(norm(f["label"]))
        if spec is None:
            unknown.append(f"{f['id']} {f['label']}")
            continue
        if spec[0] == "text" or f["type"] in ("TEXT", "DATE"):
            eef["texts"][f["id"]] = f["label"]
            continue
        if f["id"] not in with_data:
            continue
        if spec[0] == "base":
            eef["vars"][f["id"]] = spec[1]
            base = next((h["id"] for h in humans.values() if spec[1] in codes(h["codeqt"])), None)
            if not base:
                raise SystemExit(f"{f['id']} {f['label']}: no base effect has the variable {spec[1]}")
            link = {"humaneff_id": base}
        else:
            var = f"{source}_{f['id'].lower()}"
            effid = f"{reg}={var}"
            eef["vars"][f["id"]] = var
            desc = f"{f['label']} | en: {spec[-1]} [{source.upper()}]"
            if spec[0] == H:
                if effid not in humans:
                    dix.put("dmg", f"/human-effects/{effid}", {"name": f["label"], "description": desc, "type": spec[1],
                                                             "codeqt": f"={var}"})
                    created["human_effects"] += 1
                    humans[effid] = {"id": effid, "codeqt": f"={var}", "codeql": None}
                link = {"humaneff_id": effid}
            else:
                _, sector, measure, kind, _en = spec
                if effid not in assets:
                    dix.put("dmg", f"/assets/{effid}", {"name": f["label"], "description": desc, "sector_id": sector,
                                                        "measure": measure, "codeqt_tot": f"={var}", "kind": kind})
                    created["assets"] += 1
                link = {"asset_id": effid}
        key = (link.get("humaneff_id"), link.get("sector_id"), link.get("asset_id"))
        if key not in have:
            have.add(key)
            links.append({"humaneff_id": key[0], "sector_id": key[1], "asset_id": key[2], "extid": None})
            created["links"] += 1
    if unknown:
        raise SystemExit(f"EEF fields without a mapping in EEF: {', '.join(unknown)}")
    if created["links"]:
        dix.put("dmg", f"/regions/{reg}/effects", links)  # the region's links plus the new ones
    stats = {"eef_fields": len(fields), "with_data": len(with_data), "mapped": len(eef["vars"]),
             "text_to_comments": list(eef["texts"].values()), **dict(created)}
    return stats, eef, resolve_links(dix, reg, eef, dry_run_links=links if dix.dry_run else None)


def resolve_links(dix: Dix, reg: str, eef: dict, dry_run_links=None) -> dict:
    """The region's linked effects with the source variables they read (as DIX_ETL's region_links)."""
    catalog = dix.get("dmg", "/effects/catalog", reg_id=reg)
    links = dry_run_links if dry_run_links is not None else catalog["links"]
    humans = {h["id"]: h for h in catalog["human_effects"]}
    assets = {a["id"]: a for a in catalog["assets"]}
    sectors = {s["id"]: s for s in catalog["sectors"]}
    out = {"humans": {}, "assets": {}, "sectors": {}}
    for lk in links:
        if lk.get("humaneff_id") in humans:
            h = humans[lk["humaneff_id"]]
            out["humans"][h["id"]] = {"qt": codes(h["codeqt"]), "ql": codes(h["codeql"])}
        elif lk.get("humaneff_id") and dry_run_links is not None:  # created by this run
            var = lk["humaneff_id"].split("=", 1)[1]
            out["humans"][lk["humaneff_id"]] = {"qt": [var], "ql": []}
        elif lk.get("asset_id") in assets:
            a = assets[lk["asset_id"]]
            out["assets"][a["id"]] = {k: codes(a[f"codeqt_{k}"]) for k in ("tot", "dst", "dmg", "eco")}
        elif lk.get("asset_id") and dry_run_links is not None:
            var = lk["asset_id"].split("=", 1)[1]
            out["assets"][lk["asset_id"]] = {"tot": [var], "dst": [], "dmg": [], "eco": []}
        elif lk.get("sector_id") in sectors:
            out["sectors"][lk["sector_id"]] = codes(sectors[lk["sector_id"]]["codeql"])
    return out


# ================================================================ records

def card_of(row: dict, eef: dict, events: dict, causes: dict) -> dict:
    """A SQLite datacard as the DesInventar variables the effects read (eff_deaths, eff_withdeaths...)."""
    card = {}
    for col, (qt, ql) in HUMAN.items():
        v = _n(row[col]) or 0
        card[qt] = v if v > 0 else None
        card[ql] = v > 0 or v == -1  # -1: there were, number unknown
    for col, var in AMOUNTS.items():
        v = _n(row[col]) or 0
        card[var] = v if v > 0 else None
    for col, var in SECTORS.items():
        card[var] = 1 if (_n(row[col]) or 0) != 0 else None  # -1: the sector was affected
    for fid, var in eef["vars"].items():
        v = _n(row.get(fid))
        if v and v > 0:
            card[var] = (card.get(var) or 0) + v
    return card


def first(card: dict, names: list[str]):
    return next((card[n] for n in names if card.get(n) is not None), None)


def record_of(row: dict, reg: str, card: dict, links: dict, eef: dict, hip: str, geo: str, event: str, cause: str,
              source: str, source_name: str) -> dict:
    human = []
    for hid, c in links["humans"].items():
        qt = first(card, c["qt"])
        if (qt or 0) > 0 or any(card.get(n) is True for n in c["ql"]):
            human.append({"humaneff_id": hid, "value": to_int(qt), "withaffect": True})
    damages = []
    for aid, c in links["assets"].items():
        vals = {k: first(card, c[k]) for k in ("tot", "dst", "dmg", "eco")}
        vals = {k: v if v and v > 0 else None for k, v in vals.items()}
        if any(v is not None for v in vals.values()):
            damages.append({"asset_id": aid, "total": vals["tot"], "destroyed": vals["dst"], "damaged": vals["dmg"],
                            "economic": vals["eco"]})
    disruptions = [{"sector_id": sid, "disruptnum": 1} for sid, c in links["sectors"].items() if first(card, c)]
    y, m, d = ((row["DisasterBeginTime"] or "").split("-") + [None, None, None])[:3]
    notes = [row["EventNotes"], row["CauseNotes"], row["EffectNotes"]]
    notes += [f"{label}: {str(row[fid]).strip()}" for fid, label in eef["texts"].items()
              if row.get(fid) not in (None, 0) and str(row[fid]).strip()]
    site = (row["DisasterSiteNotes"] or "").strip()
    lat, lon = _n(row["DisasterLatitude"]), _n(row["DisasterLongitude"])
    if lat and lon:
        site = f"{site} ({lat:.6f}, {lon:.6f})".strip()
    magnitude = row["EventMagnitude"] or ""
    return {
        "reg_id": reg,
        "serial": str(row["DisasterSerial"] or ""),
        "year": int(_n(y) or 0), "month": to_int(_n(m)) or None, "day": to_int(_n(d)) or None,
        "duration": to_int(_n(row["EventDuration"])),
        "sources": f"{source_name}: {row['DisasterSource']}" if row["DisasterSource"] else source_name,
        "eff_econlcu": card.get("eff_losseslcu"), "eff_econusd": card.get("eff_lossesusd"),
        "eff_other": row["EffectOtherLosses"] or None,
        "card_version": hashlib.md5(json.dumps(row, default=str, sort_keys=True).encode()).hexdigest(),
        "status": "published" if (row["RecordStatus"] or "").upper() == "PUBLISHED" else "draft",
        "card_userdate": f"{row['RecordAuthor']}|{row['RecordUpdate'] or row['RecordCreation']}",
        "comments": "\n".join(str(n).strip() for n in notes if n and str(n).strip()) or None,
        "georecord": [{"geogra_id": geo, "location": f"place: {site}" if site else ""}],
        "groupsrecord": [{"grp_id": hip, "grp_info": f"source:{source.upper()},event:{event or ''},cause:{cause or ''},"
                                                     f"magnitude={magnitude},label={row['EventId']}"}],
        "human": human, "damages": damages, "disruptions": disruptions,
    }


def import_cards(dix: Dix, reg: str, src: Source, parent: dict, geo_ids: dict, eef: dict, links: dict, source: str,
                 source_name: str, workers: int) -> dict:
    events, causes = src.events(), src.causes()
    hips = {h["id"]: h for h in dix.get("dmg", "/hips")}
    missing = sorted({h for h in [*EVENTS.values(), SOCIETAL_HIP] if h} - set(hips))
    if missing:
        raise SystemExit(f"HIPs not in the catalogue: {', '.join(missing)}")
    existing = set(dix.get("dmg", f"/regions/{reg}/record-versions"))
    stats, by_hip, errors = Counter(), Counter(), {}
    period = [None, None]

    def bodies():
        for row in src.cards():
            rec_id = str(uuid.uuid5(NAMESPACE, f"{source}:{row['DisasterId']}"))
            event, cause = events.get(row["EventId"], row["EventId"]), causes.get(row["CauseId"], row["CauseId"])
            hip = EVENTS.get(row["EventId"]) or EVENTS.get(norm(event)) or SOCIETAL_HIP
            geo = geo_ids.get(row["GeographyId"]) if row["GeographyId"] else parent["geo_id"]
            if not geo:
                stats["place not found (the unit itself)" if not dix.dry_run else "places (geography not written)"] += 1
                geo = parent["geo_id"]
            card = card_of(row, eef, events, causes)
            date = row["DisasterBeginTime"]
            if date:
                period[0] = min(period[0] or date, date)
                period[1] = max(period[1] or date, date)
            by_hip[hips[hip]["name"]] += 1
            stats["cards"] += 1
            if rec_id in existing:
                stats["in_dix"] += 1
                continue
            yield rec_id, record_of(row, reg, card, links, eef, hip, geo, event, cause, source, source_name)

    def send(item):
        rec_id, body = item
        if dix.dry_run:
            return "would_be_sent", None, body
        r = dix.dmg.put(f"/records/{rec_id}", json=body)
        if r.status_code < 400:
            return "sent", None, body
        return "failed", r.text[:300], body

    def chunks(it, n=2000):
        while batch := list(itertools.islice(it, n)):
            yield batch

    with ThreadPoolExecutor(max_workers=workers) as pool:
        for status, reason, body in (r for batch in chunks(bodies()) for r in pool.map(send, batch)):
            stats[status] += 1
            if body["human"] or body["damages"] or body["disruptions"] or body["eff_econlcu"]:
                stats["with effects"] += 1
            if reason:
                errors.setdefault(reason, []).append(body["serial"])
            done = stats["sent"] + stats["failed"] + stats["would_be_sent"]
            if done % 10000 == 0:
                log.info("%s records: %s", done, dict(stats))
    return {**dict(stats), "period": period,
            "events_to_societal": sorted({n for c, n in events.items() if c not in EVENTS and norm(n) not in EVENTS}),
            "hazard_types": dict(by_hip.most_common()), "errors": {k: v[:20] for k, v in errors.items()}}


def supersede(dix: Dix, reg: str, parent: dict, period: list, source_name: str, note: str) -> dict:
    """The region's other published records in the unit over the period -> status revision (a note in comments)."""
    y0, y1 = int(period[0][:4]), int(period[1][:4])
    found, offset = [], 0
    while True:
        page = dix.get("dmg", "/records", reg_id=reg, geo_id=parent["geo_id"], year_from=y0, year_to=y1,
                       status="published", limit=1000, offset=offset)
        found += [r for r in page["records"] if period[0] <= str(r["event_date"])[:10] <= period[1]]
        offset += 1000
        if offset >= page["total"]:
            break
    out, by_source = {"period": period, "record_ids": []}, Counter()
    for r in found:
        rec = dix.get("dmg", f"/records/{r['rec_uuid']}")
        if (rec.get("sources") or "").startswith(source_name):
            continue
        by_source[(rec.get("sources") or "")[:30]] += 1
        out["record_ids"].append(rec["rec_uuid"])
        body = {k: rec.get(k) for k in ("reg_id", "serial", "year", "card_version", "month", "day", "sources",
                                        "card_usereff", "eff_econusd", "eff_econlcu", "eff_other", "eff_withother",
                                        "duration", "extid", "card_userdate")}
        body["status"] = "revision"
        body["comments"] = "\n".join(x for x in (rec.get("comments"), f"[{note}]") if x)
        dix.put("dmg", f"/records/{rec['rec_uuid']}", body)  # children left out: kept as they are
    out["withdrawn" if not dix.dry_run else "would_be_withdrawn"] = len(out["record_ids"])
    out["by_source"] = dict(by_source.most_common(15))
    return out


# =================================================================== main

def main(argv=None) -> int:
    p = argparse.ArgumentParser(prog="di8-import", description="A DesInventar 8 SQLite database into dix, under one unit")
    p.add_argument("--sqlite", required=True, help="desinventar.db, or its folder (with the geocarto0N shapefiles)")
    p.add_argument("--region", required=True, help="DIX region id, e.g. COL")
    p.add_argument("--under", required=True, help="The unit the database covers: geo_id or code (11001 = Bogota)")
    p.add_argument("--source", required=True, help="Short source id (IDIGER): record ids, effect ids, grp_info")
    p.add_argument("--source-name", help="Source written in the records (default: '<source> (DesInventar)')")
    p.add_argument("--supersede", action="store_true",
                   help="The region's other published records in the unit over the cards' period -> status revision")
    p.add_argument("--dry-run", action="store_true", help="Read everything, write nothing")
    p.add_argument("--geo-url", default=os.environ.get("DIX_GEO_URL", "http://127.0.0.1:9004"))
    p.add_argument("--dmg-url", default=os.environ.get("DIX_DMG_URL", "http://127.0.0.1:9002"))
    p.add_argument("--token", default=os.environ.get("DIX_TOKEN"), help="Bearer token when the services have AUTH_MODE=on")
    p.add_argument("--workers", type=int, default=8, help="Records sent in parallel")
    p.add_argument("--report", help="JSON report file (default: di8-import-<source>.json in the current folder)")
    a = p.parse_args(argv)
    logging.basicConfig(format="[%(levelname)s] %(message)s", level=logging.INFO)
    logging.getLogger("httpx").setLevel(logging.WARNING)
    reg = a.region.strip().upper()
    source = re.sub(r"[^a-z0-9]+", "", a.source.lower()) or "sqlite"
    source_name = a.source_name or f"{a.source} (DesInventar)"
    src = Source(a.sqlite)
    dix = Dix(a.geo_url, a.dmg_url, a.token, a.dry_run)
    parent = parent_unit(dix, reg, a.under)
    log.info("%s (%s cards) under %s %s (level %s)%s", src.db_path, src.count(), parent["name"], parent["geo_id"],
             parent["level"], " - dry run" if a.dry_run else "")
    geo_stats, geo_ids = import_geography(dix, reg, src, parent)
    eff_stats, eef, links = import_effects(dix, reg, src, source)
    log.info("effects: %s", eff_stats)
    card_stats = import_cards(dix, reg, src, parent, geo_ids, eef, links, source, source_name, a.workers)
    report = {"source": str(src.db_path), "region": reg, "under": parent["geo_id"], "dry_run": a.dry_run,
              "geography": geo_stats, "effects": eff_stats, "datacards": card_stats}
    if a.supersede and card_stats["period"][0]:
        report["superseded"] = supersede(dix, reg, parent, card_stats["period"], source_name,
                                         f"superseded by {source_name} (di8-import)")
    if not a.dry_run:
        report["refreshed"] = dix.post("dmg", "/admin/refresh-views")
    path = Path(a.report or f"di8-import-{source}{'-dry-run' if a.dry_run else ''}.json")
    path.write_text(json.dumps(report, indent=1, ensure_ascii=False, default=str), encoding="utf-8")
    summary = {k: v for k, v in card_stats.items() if k not in ("hazard_types", "errors")}
    log.info("datacards: %s", summary)
    if "superseded" in report:
        log.info("superseded: %s", {k: v for k, v in report["superseded"].items() if k != "record_ids"})
    log.info("report: %s", path.resolve())
    return 1 if card_stats.get("failed") else 0


if __name__ == "__main__":
    sys.exit(main())
