# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Dasymetric estimation over footprints with the land use / land
# cover raster (Esri / Impact Observatory / Microsoft Sentinel-2 10 m annual
# LULC, the product behind the lulc_*_ha references). A count known per admin
# unit (population, houses, crop production...) is spread inside each unit in
# proportion to a weight per land cover class (population -> built area, crop
# production -> crops...) and summed over any polygon: a basin, a hazard event
# footprint, a buffer drawn by the user. For a target t and the admin units u
# it touches:
#     estimate(t) = sum_u value(u) * W(u n t) / W(u),  W(z) = sum over pixels in z of weight(class) * area
# A unit without any weighted pixel falls back to its area share (method
# "area"); the plain areal-weighting estimate is returned too, for comparison.
# The raster comes from a local GeoTIFF / VRT / folder (REF_LULC_PATH, with
# {year} in it when there is one per year) or, by default, from Microsoft's
# Planetary Computer (STAC collection io-lulc-annual-v02, Cloud-Optimized
# GeoTIFFs read by window, no key). Each unit is read once on a WGS84 grid
# over its bounding box, at 10 m or coarser so it stays under
# REF_LULC_MAX_PIXELS, and numerator and denominator come from that same grid,
# so the shares of a unit's pieces add up to 1. Raster work is SQL-free; the
# geography and the values are read through queries.py.

import argparse
import csv
import datetime
import importlib.util
import json
import logging
import math
import os
import sys
import threading
import time
from collections import OrderedDict
from collections.abc import Callable
from pathlib import Path

# rasterio ships its own PROJ database (see worldpop.py)
_spec = importlib.util.find_spec("rasterio")
_proj = Path(_spec.origin).parent / "proj_data" if _spec and _spec.origin else None
if _proj and _proj.is_dir():
    os.environ.pop("PROJ_LIB", None)
    os.environ["PROJ_DATA"] = str(_proj)

import httpx
import numpy as np
import rasterio
from rasterio.enums import Resampling
from rasterio.features import rasterize
from rasterio.transform import from_origin
from rasterio.warp import reproject, transform_bounds
from rasterio.windows import Window, from_bounds

log = logging.getLogger("dix_ref.dasymetric")

# io-lulc-annual-v02 classes (0 = no data); lulc_<name>_ha are the DIX references of the same product
CLASSES = {1: "water", 2: "trees", 4: "flooded_vegetation", 5: "crops", 7: "built_area",
           8: "bare_ground", 9: "snow_ice", 10: "clouds", 11: "rangeland"}
CLASS_IDS = {v: k for k, v in CLASSES.items()}
LAND = [c for c in CLASSES.values() if c not in ("water", "clouds")]
# Weight per class: only ratios matter inside a unit. Starting points, to be tuned per country.
PRESETS: dict[str, dict] = {
    "population": {"description": "People, houses, buildings: mostly built area, a little in farmland",
                   "weights": {"built_area": 1.0, "crops": 0.05, "rangeland": 0.02, "bare_ground": 0.01,
                               "trees": 0.005, "flooded_vegetation": 0.005}},
    "built": {"description": "Only built area (infrastructure, urban assets)", "weights": {"built_area": 1.0}},
    "crops": {"description": "Crop area, production and losses", "weights": {"crops": 1.0}},
    "agriculture": {"description": "Crops and pastures (agricultural GDP, rural livelihoods)",
                    "weights": {"crops": 1.0, "rangeland": 0.5}},
    "livestock": {"description": "Animals: rangeland, some in cropland", "weights": {"rangeland": 1.0, "crops": 0.2}},
    "forest": {"description": "Forest area and products", "weights": {"trees": 1.0}},
    "land": {"description": "Areal weighting on land (water, clouds and no data excluded)",
             "weights": {c: 1.0 for c in LAND}},
}
NATIVE_DEG = 10 / 111_320  # 10 m in degrees (latitude)
M_PER_DEG = 111_320.0
TOKEN_TTL = 40 * 60  # Planetary Computer SAS tokens last about an hour
GDAL_ENV = {"GDAL_DISABLE_READDIR_ON_OPEN": "EMPTY_DIR", "CPL_VSIL_CURL_ALLOWED_EXTENSIONS": ".tif,.tiff,.vrt",
            "GDAL_HTTP_MAX_RETRY": "3", "GDAL_HTTP_RETRY_DELAY": "2", "VSI_CACHE": "TRUE"}


class DasymetricError(ValueError):
    """A request that cannot be answered as asked (bad weights, no raster, wrong reference)."""


# ---------------------------------------------------------------- weights

def resolve_weights(weights: str | dict | None) -> tuple[str | None, dict[str, float]]:
    """(preset name or None, {class name: weight}) from a preset name or a {class: weight} dict;
    class ids (5) and names (crops) are both accepted."""
    if weights is None or weights == "":
        weights = "population"
    if isinstance(weights, str):
        if weights not in PRESETS:
            raise DasymetricError(f"unknown preset '{weights}' (use {', '.join(PRESETS)} or a {{class: weight}} object)")
        return weights, dict(PRESETS[weights]["weights"])
    out: dict[str, float] = {}
    for k, v in weights.items():
        name = CLASSES.get(int(k)) if str(k).isdigit() else str(k).lower().replace(" ", "_")
        if name not in CLASS_IDS:
            raise DasymetricError(f"unknown land cover class '{k}' (use {', '.join(CLASS_IDS)})")
        try:
            w = float(v)
        except (TypeError, ValueError):
            raise DasymetricError(f"weight of {name} is not a number") from None
        if not math.isfinite(w) or w < 0:
            raise DasymetricError(f"weight of {name} must be zero or positive")
        out[name] = w
    if not any(out.values()):
        raise DasymetricError("every weight is zero")
    return None, out


def weight_table(weights: dict[str, float]) -> np.ndarray:
    """Lookup table class id -> weight (256 entries, no data and unlisted classes weigh 0)."""
    lut = np.zeros(256, dtype="float64")
    for name, w in weights.items():
        lut[CLASS_IDS[name]] = w
    return lut


# ---------------------------------------------------------------- raster grid

def bounds_of(geojson: dict) -> tuple[float, float, float, float]:
    xs, ys = [], []

    def walk(c):
        if c and isinstance(c[0], (int, float)):
            xs.append(c[0])
            ys.append(c[1])
        else:
            for x in c:
                walk(x)

    geoms = geojson.get("geometries") if geojson.get("type") == "GeometryCollection" else [geojson]
    for g in geoms:
        walk(g["coordinates"])
    if not xs:
        raise DasymetricError("empty geometry")
    return min(xs), min(ys), max(xs), max(ys)


def grid_for(bounds: tuple, max_pixels: int, min_deg: float = NATIVE_DEG) -> tuple:
    """(transform, shape, degrees per pixel) of a WGS84 grid over bounds: 10 m, coarser when needed."""
    w, s, e, n = bounds
    lat = math.cos(math.radians((s + n) / 2)) or 1e-6
    # x pixels of the same ground size as y pixels: 10 m both ways
    res_y = min_deg
    res_x = min_deg / max(lat, 0.05)
    cols, rows = max(1, math.ceil((e - w) / res_x)), max(1, math.ceil((n - s) / res_y))
    if cols * rows > max_pixels:
        f = math.sqrt(cols * rows / max_pixels)
        res_x, res_y = res_x * f, res_y * f
        cols, rows = max(1, math.ceil((e - w) / res_x)), max(1, math.ceil((n - s) / res_y))
    return from_origin(w, n, res_x, res_y), (rows, cols), res_y


def row_areas_ha(transform, rows: int) -> np.ndarray:
    """Hectares of one pixel in each row of a WGS84 grid (shrinks with the cosine of the latitude)."""
    lats = transform.f + transform.e * (np.arange(rows) + 0.5)
    return (abs(transform.a) * M_PER_DEG * np.cos(np.radians(lats))) * (abs(transform.e) * M_PER_DEG) / 10_000


# ---------------------------------------------------------------- raster sources

class LulcSource:
    """Reads the LULC classes of a year over WGS84 bounds onto a grid: read(bounds, year, max_pixels) ->
    (uint8 classes, transform, info{source, year, resolution_m})."""

    name = "lulc"
    max_pixels = 16_000_000

    def datasets(self, bounds: tuple, year: int) -> tuple[int, list[str]]:
        raise NotImplementedError

    def read(self, bounds: tuple, year: int, max_pixels: int | None = None):
        lulc_year, paths = self.datasets(bounds, year)
        transform, shape, _ = grid_for(bounds, max_pixels or self.max_pixels)
        dst = np.zeros(shape, dtype="uint8")
        with rasterio.Env(**GDAL_ENV):
            for path in paths:
                paint(path, dst, transform)
        lat = (bounds[1] + bounds[3]) / 2
        info = {"source": self.name, "year": lulc_year,
                "resolution_m": round(abs(transform.e) * M_PER_DEG, 1),
                "pixels": int(dst.size), "files": len(paths)}
        log.debug("read %s %s at lat %.2f: %s", bounds, year, lat, info)
        return dst, transform, info


def paint(path: str, dst: np.ndarray, transform) -> None:
    """Writes one source raster's classes into dst (WGS84 grid), leaving pixels it has no data for.
    The source is read by window, decimated close to the grid's resolution (COG overviews)."""
    rows, cols = dst.shape
    bounds = (transform.c, transform.f + transform.e * rows, transform.c + transform.a * cols, transform.f)
    with rasterio.open(path) as src:
        b = transform_bounds("EPSG:4326", src.crs, *bounds, densify_pts=21)
        w = from_bounds(*b, transform=src.transform)
        c0, r0 = max(0, math.floor(w.col_off)), max(0, math.floor(w.row_off))
        c1 = min(src.width, math.ceil(w.col_off + w.width))
        r1 = min(src.height, math.ceil(w.row_off + w.height))
        if c1 <= c0 or r1 <= r0:  # the file does not cover the grid
            return
        win = Window(c0, r0, c1 - c0, r1 - r0)
        # source pixel size in metres, to read no finer than the grid
        src_m = abs(src.transform.a) * (M_PER_DEG if src.crs and src.crs.is_geographic else 1)
        dst_m = abs(transform.e) * M_PER_DEG
        f = max(1.0, dst_m / src_m / 1.5)
        out_shape = (max(1, int(win.height / f)), max(1, int(win.width / f)))
        arr = src.read(1, window=win, out_shape=out_shape, resampling=Resampling.nearest)
        src_t = src.window_transform(win) @ rasterio.Affine.scale(win.width / out_shape[1], win.height / out_shape[0])
        nodata = src.nodata if src.nodata is not None else 0
        crs = src.crs
    if nodata != 0:
        arr = np.where(arr == nodata, 0, arr)
    reproject(arr.astype("uint8"), dst, src_transform=src_t, src_crs=crs, src_nodata=0,
              dst_transform=transform, dst_crs="EPSG:4326", dst_nodata=0, init_dest_nodata=False,
              resampling=Resampling.nearest)


class LocalLulc(LulcSource):
    """A GeoTIFF / VRT, or a folder of them, per year: REF_LULC_PATH with {year} (e.g.
    D:/lulc/{year}.vrt or D:/lulc/{year}/); without {year} the same raster serves every year."""

    name = "local"

    def __init__(self, template: str, years: range = range(2017, 2031)):
        self.template = template
        self.years = years
        self._index: dict[str, list[tuple[str, tuple]]] = {}

    def _files(self, path: Path) -> list[tuple[str, tuple]]:
        key = str(path)
        if key not in self._index:
            files = sorted([*path.glob("*.tif"), *path.glob("*.tiff"), *path.glob("*.vrt")]) if path.is_dir() else [path]
            out = []
            for f in files:
                with rasterio.open(f) as src:
                    out.append((str(f), transform_bounds(src.crs, "EPSG:4326", *src.bounds, densify_pts=21)))
            self._index[key] = out
        return self._index[key]

    def datasets(self, bounds, year):
        if "{year}" not in self.template:
            candidates = [(year, Path(self.template))]
        else:
            ys = sorted(self.years, key=lambda y: (abs(y - year), -y))
            candidates = [(y, Path(self.template.format(year=y))) for y in ys]
        for y, path in candidates:
            if path.exists():
                hits = [f for f, b in self._files(path) if intersects(b, bounds)]
                return y, hits
        raise DasymetricError(f"no land cover raster at {self.template} near {year}")


class PlanetaryLulc(LulcSource):
    """Microsoft Planetary Computer: STAC search of io-lulc-annual-v02 items over the bounds for the year
    (nearest year with items when the year has none), assets signed with an anonymous SAS token."""

    name = "planetary-computer"

    def __init__(self, stac_url: str, sas_url: str, collection: str, years: range = range(2017, 2031)):
        self.stac_url, self.sas_url, self.collection, self.years = stac_url.rstrip("/"), sas_url.rstrip("/"), collection, years
        self._token: tuple[float, str] | None = None
        self._lock = threading.Lock()
        self._search: OrderedDict = OrderedDict()

    def token(self) -> str:
        with self._lock:
            if not self._token or self._token[0] < time.monotonic():
                r = httpx.get(f"{self.sas_url}/token/{self.collection}", timeout=30)
                r.raise_for_status()
                self._token = (time.monotonic() + TOKEN_TTL, r.json()["token"])
            return self._token[1]

    def items(self, bounds: tuple, year: int) -> list[str]:
        key = (tuple(round(v, 4) for v in bounds), year)
        if key not in self._search:
            body = {"collections": [self.collection], "bbox": list(bounds),
                    "datetime": f"{year}-01-01T00:00:00Z/{year}-12-31T23:59:59Z", "limit": 100}
            r = httpx.post(f"{self.stac_url}/search", json=body, timeout=60)
            r.raise_for_status()
            hrefs = [f["assets"]["data"]["href"] for f in r.json().get("features") or [] if "data" in f.get("assets", {})]
            self._search[key] = hrefs
            while len(self._search) > 512:
                self._search.popitem(last=False)
        return self._search[key]

    def datasets(self, bounds, year):
        for y in sorted(self.years, key=lambda y: (abs(y - year), -y)):
            if y > datetime.date.today().year:
                continue
            hrefs = self.items(bounds, y)
            if hrefs:
                token = self.token()
                return y, [f"{h}{'&' if '?' in h else '?'}{token}" for h in hrefs]
        raise DasymetricError(f"no {self.collection} land cover over {bounds} near {year}")


def intersects(a: tuple, b: tuple) -> bool:
    return a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3]


_SOURCE: LulcSource | None = None


def default_source() -> LulcSource:
    """The configured raster (REF_LULC_PATH if set, else the Planetary Computer), created once."""
    global _SOURCE
    if _SOURCE is None:
        from dix_ref.config import settings
        _SOURCE = (LocalLulc(settings.ref_lulc_path) if settings.ref_lulc_path else
                   PlanetaryLulc(settings.ref_lulc_stac_url, settings.ref_lulc_sas_url, settings.ref_lulc_collection))
        _SOURCE.max_pixels = settings.ref_lulc_max_pixels
    return _SOURCE


# ---------------------------------------------------------------- estimation (SQL-free)

def class_hectares(classes: np.ndarray, mask: np.ndarray, areas: np.ndarray) -> dict[str, float]:
    """{class name: hectares} of the pixels under mask (areas = hectares of a pixel per row)."""
    rows = np.broadcast_to(areas[:, None], classes.shape)[mask]
    sums = np.bincount(classes[mask], weights=rows, minlength=256)
    return {CLASSES[c]: round(float(sums[c]), 2) for c in CLASSES if sums[c] > 0}


def estimate(units: list[dict], targets: list[dict], weights: dict[str, float],
             read: Callable, max_pixels: int | None = None) -> dict:
    """
    units:   [{geo_id, geo_name, value, geojson}] admin units holding the count (geojson: dict or str)
    targets: [{id, name, geojson}] footprints
    read:    (bounds, max_pixels) -> (uint8 classes, transform, info)
    Returns {targets: [...], lulc: [info per unit read], unmatched_units: [...]}.
    """
    lut = weight_table(weights)
    tgs = [{**t, "geojson": _geom(t["geojson"])} for t in targets]
    for t in tgs:
        t["bounds"] = bounds_of(t["geojson"])
        t["_units"], t["_class_ha"], t["_area"] = [], {}, 0.0
    infos = []
    for u in units:
        if u.get("value") is None:
            continue
        geom = _geom(u["geojson"])
        ub = bounds_of(geom)
        touching = [t for t in tgs if intersects(ub, t["bounds"])]
        if not touching:
            continue
        classes, transform, info = read(ub, max_pixels)
        infos.append({"geo_id": u["geo_id"], **info})
        shape = classes.shape
        areas = row_areas_ha(transform, shape[0])
        mask_u = rasterize([(geom, 1)], out_shape=shape, transform=transform, fill=0, dtype="uint8") == 1
        if not mask_u.any():  # unit thinner than a pixel: the pixels it touches
            mask_u = rasterize([(geom, 1)], out_shape=shape, transform=transform, fill=0, dtype="uint8",
                               all_touched=True) == 1
        area_px = np.broadcast_to(areas[:, None], shape)
        weight_px = lut[classes] * area_px
        valid = classes > 0
        w_u = float(weight_px[mask_u].sum())
        a_u = float(area_px[mask_u & valid].sum())
        for t in touching:
            mask_t = rasterize([(t["geojson"], 1)], out_shape=shape, transform=transform, fill=0, dtype="uint8") == 1
            m = mask_u & mask_t
            if not m.any():
                continue
            w_ut = float(weight_px[m].sum())
            a_ut = float(area_px[m & valid].sum())
            if w_u > 0:
                share, method = w_ut / w_u, "dasymetric"
            elif a_u > 0:
                share, method = a_ut / a_u, "area"
            else:
                share, method = 0.0, "no_data"
            areal = a_ut / a_u if a_u > 0 else 0.0
            t["_units"].append({"geo_id": u["geo_id"], "geo_name": u.get("geo_name"), "value": u["value"],
                                "share": round(share, 6), "estimate": u["value"] * share,
                                "areal_estimate": u["value"] * areal, "method": method,
                                "area_ha": round(a_ut, 2), "lulc_year": info.get("year")})
            t["_area"] += a_ut
            for c, ha in class_hectares(classes, m, areas).items():
                t["_class_ha"][c] = round(t["_class_ha"].get(c, 0) + ha, 2)
    out = []
    for t in tgs:
        us = sorted(t["_units"], key=lambda x: -x["estimate"])
        out.append({"id": t["id"], "name": t.get("name"), "estimate": sum(x["estimate"] for x in us),
                    "areal_estimate": sum(x["areal_estimate"] for x in us), "area_ha": round(t["_area"], 2),
                    "class_ha": dict(sorted(t["_class_ha"].items(), key=lambda kv: -kv[1])), "units": us})
    return {"targets": out, "lulc": infos}


def _geom(g) -> dict:
    g = json.loads(g) if isinstance(g, str) else g
    if g.get("type") == "Feature":
        g = g["geometry"]
    return g


def targets_from_geojson(obj) -> list[dict]:
    """[{id, name, geojson}] from a geometry, a Feature or a FeatureCollection (WGS84)."""
    obj = json.loads(obj) if isinstance(obj, str) else obj
    if not isinstance(obj, dict) or "type" not in obj:
        raise DasymetricError("geojson must be a geometry, a Feature or a FeatureCollection")
    feats = obj["features"] if obj["type"] == "FeatureCollection" else [obj]
    out = []
    for i, f in enumerate(feats, start=1):
        geom = f["geometry"] if f.get("type") == "Feature" else f
        if not geom or geom.get("type") not in ("Polygon", "MultiPolygon", "GeometryCollection"):
            raise DasymetricError(f"feature {i}: only polygons can be footprints")
        props = (f.get("properties") or {}) if f.get("type") == "Feature" else {}
        out.append({"id": str(f.get("id") or props.get("id") or i), "name": props.get("name"), "geojson": geom})
    return out


# ---------------------------------------------------------------- service entry (reads through queries.py)

def run_estimate(ref_id: str, year: int, reg_id: str, *, lay_id: str | None = None, geo_ids: list[str] | None = None,
                 geojson=None, weights: str | dict | None = None, level: int | None = None,
                 lulc_year: int | None = None, max_pixels: int | None = None, max_targets: int | None = 200,
                 source: LulcSource | None = None) -> dict:
    """Dasymetric estimate of a reference (a count, aggre_function sum) over footprints: the features of a
    geo layer (lay_id, optionally geo_ids) and/or a GeoJSON. Values come from the reference at `level`
    (default: the deepest admin level with values that year)."""
    from dix_ref import queries as q

    ref = q.reference_head(ref_id)
    if not ref:
        raise LookupError(f"reference {ref_id} not found")
    if (ref.get("aggre_function") or "").lower() != "sum":
        raise DasymetricError(f"{ref_id} is not a count (aggre_function '{ref.get('aggre_function')}'): "
                              "only values that add up (aggre_function sum) can be spread over land cover")
    preset, w = resolve_weights(weights)
    targets = []
    if lay_id:
        targets += q.layer_footprints(lay_id, geo_ids)
        if not targets:
            raise DasymetricError(f"layer {lay_id} has no features with a geometry" + (" among geo_ids" if geo_ids else ""))
    if geojson:
        targets += targets_from_geojson(geojson)
    if not targets:
        raise DasymetricError("give the footprints: lay_id (and geo_ids) or geojson")
    if max_targets and len(targets) > max_targets:
        raise DasymetricError(f"{len(targets)} footprints; at most {max_targets} per request (pass geo_ids, or use "
                              "the dix-ref-dasymetric command for a whole layer)")
    if level is None:
        level = q.deepest_level(ref_id, reg_id, year)
        if level is None:
            raise DasymetricError(f"{ref_id} has no values in {reg_id} for {year}")
    values = {u["geo_id"]: u for u in q.aggregate(ref_id, reg_id, level, year)["units"]}
    units = q.units_intersecting(reg_id, level, [json.dumps(_geom(t["geojson"])) for t in targets])
    for u in units:
        v = values.get(u["geo_id"]) or {}
        u["value"], u["value_source"] = v.get("value"), v.get("source")
    src = source or default_source()
    result = estimate(units, targets, w,
                      lambda b, mp: src.read(b, lulc_year or year, mp), max_pixels)
    no_value = sorted(u["geo_id"] for u in units if u["value"] is None)
    years = sorted({i["year"] for i in result["lulc"] if i.get("year")})
    res = [i["resolution_m"] for i in result["lulc"]]
    return {
        "ref_id": ref_id, "reg_id": reg_id, "year": year, "level": level, "preset": preset, "weights": w,
        "lulc": {"source": src.name, "years": years, "resolution_m": [min(res), max(res)] if res else None,
                 "units_read": len(result["lulc"])},
        "total": sum(t["estimate"] for t in result["targets"]),
        "targets": result["targets"],
        "units_without_value": no_value,
        "notes": _notes(years, lulc_year or year, no_value),
    }


def _notes(years, asked, no_value) -> list[str]:
    notes = []
    if years and years != [asked]:
        notes.append(f"land cover of {', '.join(map(str, years))} used for {asked} (nearest available)")
    if no_value:
        notes.append(f"{len(no_value)} admin units touched by the footprints have no value that year; their part is missing")
    return notes


# ---------------------------------------------------------------- CLI

def run(argv: list[str] | None = None) -> None:
    from dix_common import db

    from dix_ref.config import settings

    p = argparse.ArgumentParser(prog="dix-ref-dasymetric",
                                description="Dasymetric estimate of a reference over footprints with Sentinel-2 land cover")
    p.add_argument("-r", "--ref", required=True, help="reference id (a count), e.g. worldpop_population")
    p.add_argument("-y", "--year", type=int, required=True)
    p.add_argument("--reg", default=settings.default_reg_id, help="region id (default %(default)s)")
    p.add_argument("--layer", help="geo layer whose features are the footprints, e.g. COL_basins")
    p.add_argument("--geo-ids", help="comma-separated features of the layer (default all)")
    p.add_argument("--geojson", type=Path, help="GeoJSON file with the footprints (WGS84)")
    p.add_argument("-w", "--weights", default="population",
                   help=f"preset ({', '.join(PRESETS)}) or JSON such as '{{\"built_area\":1,\"crops\":0.1}}'")
    p.add_argument("-l", "--level", type=int, help="admin level of the values (default the deepest with values)")
    p.add_argument("--lulc-year", type=int, help="land cover year (default the reference year or the nearest)")
    p.add_argument("--max-pixels", type=int, help=f"pixels per unit read (default {settings.ref_lulc_max_pixels:,})")
    p.add_argument("-o", "--out", type=Path, help="write .csv (one row per footprint) or .json; default stdout JSON")
    a = p.parse_args(argv)
    logging.basicConfig(level=settings.log_level.upper(), format="%(asctime)s %(message)s", stream=sys.stderr)
    logging.getLogger("httpx").setLevel(logging.WARNING)
    weights = json.loads(a.weights) if a.weights.strip().startswith("{") else a.weights
    db.init_pool(settings.conninfo, 1, 4, "dix-ref-dasymetric")
    try:
        out = run_estimate(a.ref, a.year, a.reg, lay_id=a.layer,
                           geo_ids=[g.strip() for g in a.geo_ids.split(",") if g.strip()] if a.geo_ids else None,
                           geojson=a.geojson.read_text(encoding="utf-8") if a.geojson else None,
                           weights=weights, level=a.level, lulc_year=a.lulc_year, max_pixels=a.max_pixels,
                           max_targets=None)
    except (DasymetricError, LookupError) as e:
        p.exit(2, f"dix-ref-dasymetric: {e}\n")
    finally:
        db.close_pool()
    if a.out and a.out.suffix.lower() == ".csv":
        write_csv(out, a.out)
    else:
        text = json.dumps(out, indent=1, ensure_ascii=False, default=str)
        a.out.write_text(text, encoding="utf-8") if a.out else print(text)
    log.info("%s footprints, total %s", len(out["targets"]), f"{out['total']:,.0f}")


def write_csv(out: dict, path: Path) -> None:
    classes = sorted({c for t in out["targets"] for c in t["class_ha"]})
    with path.open("w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["id", "name", "estimate", "areal_estimate", "area_ha", "units", *[f"{c}_ha" for c in classes]])
        for t in out["targets"]:
            w.writerow([t["id"], t["name"] or "", round(t["estimate"], 2), round(t["areal_estimate"], 2), t["area_ha"],
                        len(t["units"]), *[t["class_ha"].get(c, 0) for c in classes]])


# ---------------------------------------------------------------- worker for the Rust Reference service

def worker() -> None:
    """`dix-ref-dasymetric-worker`: one estimate per process for the Rust Reference service (the raster work
    stays in Python with rasterio). Reads {ref_id, year, reg_id, lay_id, geo_ids, geojson, weights, level,
    lulc_year, max_pixels, max_targets} as JSON on stdin; writes {"result": ...} or {"error", "status"} (404
    unknown reference, 400 a request that cannot be answered) as JSON on stdout. Logs go to stderr."""
    from dix_common import db

    from dix_ref.config import settings

    logging.basicConfig(level=settings.log_level.upper(), format="%(asctime)s %(message)s", stream=sys.stderr)
    logging.getLogger("httpx").setLevel(logging.WARNING)
    req = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    db.init_pool(settings.conninfo, 1, 2, "dix-ref-dasymetric-worker")
    try:
        out = {"result": run_estimate(
            req["ref_id"], req["year"], req.get("reg_id") or settings.default_reg_id, lay_id=req.get("lay_id"),
            geo_ids=req.get("geo_ids"), geojson=req.get("geojson"), weights=req.get("weights", "population"),
            level=req.get("level"), lulc_year=req.get("lulc_year"), max_pixels=req.get("max_pixels"),
            max_targets=req.get("max_targets", 200))}
    except LookupError as e:
        out = {"error": str(e), "status": 404}
    except DasymetricError as e:
        out = {"error": str(e), "status": 400}
    finally:
        db.close_pool()
    sys.stdout.buffer.write(json.dumps(out, ensure_ascii=False, default=str).encode("utf-8"))
