# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Land use / land cover for the Dasymetric service. Canonical
# classes (the Esri / Impact Observatory / Microsoft Sentinel-2 10 m annual
# LULC, io-lulc-annual-v02, the product behind the lulc_*_ha references) and
# how other rasters' codes map onto them (ESA WorldCover); the weight presets
# (population -> built area, crop losses -> crops...) and their validation;
# reading a GeoTIFF by blocks on a WGS84 grid; and `dix-dsm-lulc`, which
# writes one example GeoTIFF over a region (Colombia by default) from the
# Planetary Computer's Cloud-Optimized GeoTIFFs (STAC + anonymous SAS token,
# no key), resampled to ~100 m. SQL-free; the region box comes from
# queries.py when --bbox is not given.

import argparse
import datetime
import importlib.util
import itertools
import logging
import math
import os
import sys
import time
from pathlib import Path

# rasterio ships its own PROJ database; a PROJ_LIB from PostgreSQL / QGIS would shadow it
_spec = importlib.util.find_spec("rasterio")
_proj = Path(_spec.origin).parent / "proj_data" if _spec and _spec.origin else None
if _proj and _proj.is_dir():
    os.environ.pop("PROJ_LIB", None)
    os.environ["PROJ_DATA"] = str(_proj)

import httpx
import numpy as np
import rasterio
from rasterio.enums import Resampling
from rasterio.transform import from_origin
from rasterio.warp import reproject, transform_bounds
from rasterio.windows import Window, from_bounds

log = logging.getLogger("dix_dsm.lulc")

# Canonical classes, in the order of dsm.grid_cells.class_ha (1-based in SQL arrays). New classes are only
# ever appended: a grid's stored arrays keep their positions (a shorter array reads 0 for later classes).
# After the land cover classes come the vegetation disturbance classes of OPERA DIST-ALERT (opera.py):
# vegetation observed without disturbance, and disturbance by vegetation loss (< 50 % / >= 50 %) and
# confidence (provisional: one or a few detections; confirmed: repeated).
# Then the classes of a population grid (GHS-POP, ghsl.py): land with people and without, and "people",
# which holds a count of people, not hectares (COUNT_CLASSES: left out of a piece's area).
CLASSES = ["water", "trees", "flooded_vegetation", "crops", "built_area", "bare_ground", "snow_ice", "clouds",
           "rangeland",
           "undisturbed", "dist_low_prov", "dist_low_conf", "dist_high_prov", "dist_high_conf",
           "people", "inhabited", "uninhabited"]
CLASS_INDEX = {c: i for i, c in enumerate(CLASSES)}
LAND = ["trees", "flooded_vegetation", "crops", "built_area", "bare_ground", "snow_ice", "rangeland"]
DISTURBANCE = ["dist_low_prov", "dist_low_conf", "dist_high_prov", "dist_high_conf"]
COUNT_CLASSES = ["people"]
# True for the classes measured in hectares: a piece's area is the sum of these only
AREA_MASK = np.array([c not in COUNT_CLASSES for c in CLASSES])

# Raster code -> canonical class, per product. 0 / unlisted codes = no data.
SCHEMES: dict[str, dict[int, str]] = {
    "io-lulc": {1: "water", 2: "trees", 4: "flooded_vegetation", 5: "crops", 7: "built_area", 8: "bare_ground",
                9: "snow_ice", 10: "clouds", 11: "rangeland"},
    "esa-worldcover": {10: "trees", 20: "rangeland", 30: "rangeland", 40: "crops", 50: "built_area",
                       60: "bare_ground", 70: "snow_ice", 80: "water", 90: "flooded_vegetation",
                       95: "flooded_vegetation", 100: "rangeland"},
    # the GeoTIFF dix-dsm-opera writes (its own codes, 0 = no data; see opera.recode)
    "opera-dist": {1: "undisturbed", 2: "dist_low_prov", 3: "dist_low_conf", 4: "dist_high_prov",
                   5: "dist_high_conf"},
}
# Rasters of a quantity per pixel rather than a class code: each pixel adds its value to the "count"
# class and its hectares to "positive" (value > 0) or "zero" (value 0); negative or nodata pixels are left
# out. GHS-POP: people per ~90 m pixel (ghsl.py).
QUANTITY_SCHEMES: dict[str, dict[str, str]] = {
    "ghs-pop": {"count": "people", "positive": "inhabited", "zero": "uninhabited"},
}
# Where each classification comes from: the publication that describes it, and its data
PUBLICATIONS: dict[str, dict] = {
    "io-lulc": {
        "name": "Esri / Impact Observatory / Microsoft 10 m Annual Land Use Land Cover (Sentinel-2)",
        "citation": "Karra, K. et al. (2021). Global land use / land cover with Sentinel 2 and deep learning. "
                    "IGARSS 2021",
        "url": "https://doi.org/10.1109/IGARSS47720.2021.9553499",
        "data_url": "https://planetarycomputer.microsoft.com/dataset/io-lulc-annual-v02",
    },
    "esa-worldcover": {
        "name": "ESA WorldCover 10 m",
        "citation": "Zanaga, D. et al. (2022). ESA WorldCover 10 m 2021 v200. Zenodo",
        "url": "https://doi.org/10.5281/zenodo.7254221",
        "data_url": "https://esa-worldcover.org/en",
    },
    "opera-dist": {
        "name": "OPERA Land Surface Disturbance Alert (DIST-ALERT-HLS v1, NASA JPL)",
        "citation": "Pickens, A. H. et al. (2025). Rapid monitoring of global land change. Nature Communications",
        "url": "https://doi.org/10.1038/s41467-025-64014-9",
        "data_url": "https://doi.org/10.5067/SNWG/OPERA_L3_DIST-ALERT-HLS_V1.001",
    },
    "ghs-pop": {
        "name": "GHS-POP R2023A population grid (Copernicus Emergency Management Service / JRC GHSL, 3 arcsec)",
        "citation": "Schiavina, M., Freire, S., Carioli, A., MacManus, K. (2023). GHS-POP R2023A - GHS population "
                    "grid multitemporal (1975-2030). European Commission, Joint Research Centre",
        "url": "https://doi.org/10.2905/2FF68A52-5B5B-4A22-8F40-C41DA8332CFE",
        "data_url": "https://human-settlement.emergency.copernicus.eu/download.php?ds=pop",
    },
}
# io-lulc legend colours (also written as the example GeoTIFF's colour table)
COLORS = {1: "#419bdf", 2: "#397d49", 4: "#7a87c6", 5: "#e49635", 7: "#c4281b", 8: "#a59b8f", 9: "#a8ebff",
          10: "#616161", 11: "#e3e2c3"}

# Weight per class: only ratios matter inside an admin unit. Starting points, to be tuned per country.
PRESETS: dict[str, dict] = {
    "population": {"name": "Population (built area)",
                   "description": "People, houses, buildings: mostly built area, a little in farmland",
                   "weights": {"built_area": 1.0, "crops": 0.05, "rangeland": 0.02, "bare_ground": 0.01,
                               "trees": 0.005, "flooded_vegetation": 0.005}},
    "built": {"name": "Built area", "description": "Only built area (infrastructure, urban assets)",
              "weights": {"built_area": 1.0}},
    "crops": {"name": "Crops", "description": "Crop area, production and losses", "weights": {"crops": 1.0}},
    "agriculture": {"name": "Agriculture", "description": "Crops and pastures (agricultural GDP, rural livelihoods)",
                    "weights": {"crops": 1.0, "rangeland": 0.5}},
    "livestock": {"name": "Livestock", "description": "Animals: rangeland, some in cropland",
                  "weights": {"rangeland": 1.0, "crops": 0.2}},
    "forest": {"name": "Forest", "description": "Forest area and products", "weights": {"trees": 1.0}},
    "land": {"name": "Land (areal)", "description": "Areal weighting on land (water, clouds and no data excluded)",
             "weights": {c: 1.0 for c in LAND}},
    # OPERA DIST-ALERT grids (scheme opera-dist): where vegetation was lost
    "disturbance": {"name": "Vegetation disturbance",
                    "description": "Vegetation loss (OPERA DIST-ALERT): confirmed severe loss first, provisional "
                                   "and partial loss less",
                    "weights": {"dist_high_conf": 1.0, "dist_low_conf": 0.4, "dist_high_prov": 0.3,
                                "dist_low_prov": 0.1}},
    "disturbance_confirmed": {"name": "Confirmed disturbance",
                              "description": "Only confirmed vegetation loss (OPERA DIST-ALERT), severe loss first",
                              "weights": {"dist_high_conf": 1.0, "dist_low_conf": 0.4}},
    "disturbance_severe": {"name": "Severe disturbance",
                           "description": "Only vegetation loss of 50 % or more (OPERA DIST-ALERT)",
                           "weights": {"dist_high_conf": 1.0, "dist_high_prov": 0.5}},
    "observed_land": {"name": "Observed vegetation (areal)",
                      "description": "Areal weighting on the land OPERA DIST-ALERT observed (clouds, water and no "
                                     "data excluded)",
                      "weights": {c: 1.0 for c in ["undisturbed", *DISTURBANCE]}},
    # GHS-POP grids (scheme ghs-pop): where people live
    "ghs_population": {"name": "Population (GHS-POP)",
                       "description": "In proportion to the people living on each piece (GHS-POP: census counts "
                                      "spread over built-up volume, ~90 m)",
                       "weights": {"people": 1.0}},
    "ghs_inhabited": {"name": "Inhabited land (areal)",
                      "description": "Areal weighting on the land where GHS-POP counts people",
                      "weights": {"inhabited": 1.0}},
}
LULC_PRESETS = ["population", "built", "crops", "agriculture", "livestock", "forest", "land"]
DIST_PRESETS = ["disturbance", "disturbance_confirmed", "disturbance_severe", "observed_land"]
GHS_PRESETS = ["ghs_population", "ghs_inhabited"]

M_PER_DEG = 111_320.0
GDAL_ENV = {"GDAL_DISABLE_READDIR_ON_OPEN": "EMPTY_DIR", "CPL_VSIL_CURL_ALLOWED_EXTENSIONS": ".tif,.tiff,.vrt",
            "GDAL_HTTP_MAX_RETRY": "4", "GDAL_HTTP_RETRY_DELAY": "3", "VSI_CACHE": "TRUE",
            "GDAL_CACHEMAX": 512}


class LulcError(ValueError):
    """A request that cannot be answered as asked (bad weights, unreadable raster, unknown scheme)."""


# ---------------------------------------------------------------- weights

def resolve_weights(weights: str | dict | None) -> tuple[str | None, dict[str, float]]:
    """(preset name or None, {class: weight}) from a preset name or a {class: weight} object."""
    if weights is None or weights == "":
        weights = "population"
    if isinstance(weights, str):
        if weights not in PRESETS:
            raise LulcError(f"unknown preset '{weights}' (use {', '.join(PRESETS)} or a {{class: weight}} object)")
        return weights, dict(PRESETS[weights]["weights"])
    if not isinstance(weights, dict):
        raise LulcError("weights must be a preset name or a {class: weight} object")
    out: dict[str, float] = {}
    for k, v in weights.items():
        name = str(k).strip().lower().replace(" ", "_")
        if name not in CLASS_INDEX:
            raise LulcError(f"unknown land cover class '{k}' (use {', '.join(CLASSES)})")
        try:
            w = float(v)
        except (TypeError, ValueError):
            raise LulcError(f"weight of {name} is not a number") from None
        if not math.isfinite(w) or w < 0:
            raise LulcError(f"weight of {name} must be zero or positive")
        if w:
            out[name] = w
    if not out:
        raise LulcError("every weight is zero")
    return None, out


def weight_sql(weights: dict[str, float], column: str = "c.class_ha") -> str:
    """SQL expression of a piece's weight from its hectares per class (validated floats only, no user text)."""
    terms = [f"COALESCE({column}[{CLASS_INDEX[c] + 1}], 0) * {float(w)!r}" for c, w in sorted(weights.items())
             if c in CLASS_INDEX and w]
    return "(" + " + ".join(terms) + ")" if terms else "0"


def code_table(scheme: str) -> np.ndarray:
    """Lookup raster code (0-255) -> canonical class index + 1 (0 = no data)."""
    if scheme not in SCHEMES:
        raise LulcError(f"unknown class scheme '{scheme}' (use {', '.join(SCHEMES)})")
    lut = np.zeros(256, dtype="uint8")
    for code, name in SCHEMES[scheme].items():
        lut[code] = CLASS_INDEX[name] + 1
    return lut


# ---------------------------------------------------------------- example GeoTIFF from the Planetary Computer

class PlanetaryComputer:
    """STAC search of a collection's items over a box for a year, assets signed with an anonymous SAS token."""

    def __init__(self, stac_url: str, sas_url: str, collection: str):
        self.stac_url, self.sas_url, self.collection = stac_url.rstrip("/"), sas_url.rstrip("/"), collection
        self._token: tuple[float, str] | None = None

    def token(self) -> str:
        """The collection's SAS token, renewed 2 minutes before its msft:expiry (anonymous tokens last only
        15 minutes; reads with an expired one fail with HTTP 403, which GDAL reports as a tile 'Read failed')."""
        if not self._token or self._token[0] < time.monotonic():
            r = httpx.get(f"{self.sas_url}/token/{self.collection}", timeout=30)
            r.raise_for_status()
            j = r.json()
            life = 10 * 60.0
            try:
                exp = datetime.datetime.fromisoformat(j["msft:expiry"])
                life = (exp - datetime.datetime.now(datetime.UTC)).total_seconds()
            except (KeyError, ValueError):
                pass
            self._token = (time.monotonic() + max(30.0, life - 120), j["token"])
        return self._token[1]

    def renew(self) -> None:
        """Forget the token, so the next signed URL carries a new one (after a 403)."""
        self._token = None

    def items(self, bbox: tuple, year: int) -> list[dict]:
        body = {"collections": [self.collection], "bbox": list(bbox),
                "datetime": f"{year}-01-01T00:00:00Z/{year}-12-31T23:59:59Z", "limit": 200}
        r = httpx.post(f"{self.stac_url}/search", json=body, timeout=60)
        r.raise_for_status()
        # an item's interval ends on 1 January of the next year, so the search also returns the year before
        return [{"id": f["id"], "href": f["assets"]["data"]["href"]}
                for f in r.json().get("features") or []
                if "data" in f.get("assets", {}) and str(f.get("properties", {}).get("start_datetime", "")).startswith(str(year))]

    def signed(self, href: str) -> str:
        return f"{href}{'&' if '?' in href else '?'}{self.token()}"


def paint(path: str, dst: np.ndarray, transform, overviews: bool = True) -> bool:
    """Writes one source raster's codes into dst (a WGS84 grid), leaving pixels it has no data for; the source
    is read by window, decimated close to the grid's resolution (COG overviews). overviews=False reads the
    window at full resolution and thins it here (a damaged overview tile cannot be read; its full-resolution
    tiles can). False when it does not cover dst."""
    rows, cols = dst.shape
    bounds = (transform.c, transform.f + transform.e * rows, transform.c + transform.a * cols, transform.f)
    with rasterio.open(path) as src:
        b = transform_bounds("EPSG:4326", src.crs, *bounds, densify_pts=21)
        w = from_bounds(*b, transform=src.transform)
        c0, r0 = max(0, math.floor(w.col_off)), max(0, math.floor(w.row_off))
        c1, r1 = min(src.width, math.ceil(w.col_off + w.width)), min(src.height, math.ceil(w.row_off + w.height))
        if c1 <= c0 or r1 <= r0:
            return False
        win = Window(c0, r0, c1 - c0, r1 - r0)
        src_m = abs(src.transform.a) * (M_PER_DEG if src.crs.is_geographic else 1)
        f = max(1.0, abs(transform.e) * M_PER_DEG / src_m / 1.5)
        out_shape = (max(1, int(win.height / f)), max(1, int(win.width / f)))
        if overviews:
            arr = src.read(1, window=win, out_shape=out_shape, resampling=Resampling.nearest)
            src_t = src.window_transform(win) * rasterio.Affine.scale(win.width / out_shape[1], win.height / out_shape[0])
        else:
            k = max(1, int(f))
            arr = src.read(1, window=win)[::k, ::k]
            src_t = src.window_transform(win) * rasterio.Affine.scale(k, k)
        nodata = src.nodata if src.nodata is not None else 0
        crs = src.crs
    if nodata != 0:
        arr = np.where(arr == nodata, 0, arr)
    if not arr.any():
        return False
    reproject(arr.astype("uint8"), dst, src_transform=src_t, src_crs=crs, src_nodata=0, dst_transform=transform,
              dst_crs="EPSG:4326", dst_nodata=0, init_dest_nodata=False, resampling=Resampling.nearest)
    return True


def paint_split(path: str, dst: np.ndarray, transform, parts: int = 4, depth: int = 2) -> list[int]:
    """paint() piece by piece: dst is cut into parts x parts windows, each read on its own; a piece that fails
    is cut again (depth times), so a damaged source tile costs a few km instead of the whole chunk. Returns
    the pixel counts of the pieces left as no data."""
    lost: list[int] = []
    rows, cols = dst.shape
    rs = np.linspace(0, rows, parts + 1).astype(int)
    cs = np.linspace(0, cols, parts + 1).astype(int)
    for r0, r1 in itertools.pairwise(rs):
        for c0, c1 in itertools.pairwise(cs):
            if r1 <= r0 or c1 <= c0:
                continue
            sub = dst[r0:r1, c0:c1].copy()
            t = transform * rasterio.Affine.translation(c0, r0)
            try:
                paint(path, sub, t)
            except rasterio.errors.RasterioIOError:
                if depth > 1 and min(sub.shape) >= parts:
                    lost += paint_split(path, sub, t, parts, depth - 1)
                else:
                    lost.append(int(sub.size))
            dst[r0:r1, c0:c1] = sub
    return lost


def make_example(bbox: tuple, year: int, out: Path, res_m: float = 100.0, chunk: int = 1024,
                 pc: PlanetaryComputer | None = None, cover: list[tuple] | None = None) -> dict:
    """One uint8 GeoTIFF (EPSG:4326, io-lulc codes, colour table, LZW, tiled) over bbox at ~res_m from the
    Planetary Computer's io-lulc-annual-v02 for the year (nearest earlier year with items when it has none).
    cover: boxes of the land to read (queries.region_cover); chunks touching none of them stay no data."""
    from dix_dsm.config import settings

    pc = pc or PlanetaryComputer(settings.dsm_stac_url, settings.dsm_sas_url, settings.dsm_lulc_collection)
    lulc_year, items = year, []
    for y in range(year, 2016, -1):
        items = _items_over(pc, cover, y) if cover else pc.items(bbox, y)
        if items:
            lulc_year = y
            break
    if not items:
        raise LulcError(f"no {pc.collection} items over {bbox} up to {year}")
    res = res_m / M_PER_DEG
    w, s, e, n = (math.floor(bbox[0] / res) * res, math.floor(bbox[1] / res) * res,
                  math.ceil(bbox[2] / res) * res, math.ceil(bbox[3] / res) * res)
    width, height = round((e - w) / res), round((n - s) / res)
    transform = from_origin(w, n, res, res)
    out.parent.mkdir(parents=True, exist_ok=True)
    profile = {"driver": "GTiff", "dtype": "uint8", "count": 1, "width": width, "height": height,
               "crs": "EPSG:4326", "transform": transform, "nodata": 0, "tiled": True, "blockxsize": 512,
               "blockysize": 512, "compress": "lzw", "BIGTIFF": "IF_SAFER"}
    # each item's footprint, so a chunk only opens the files that cover it
    started = time.monotonic()
    log.info("%s items of %s %s, grid %s x %s at %.0f m", len(items), pc.collection, lulc_year, width, height, res_m)
    footprints = {}
    with rasterio.Env(**GDAL_ENV):
        for it in items:
            with rasterio.open(pc.signed(it["href"])) as src:
                footprints[it["href"]] = transform_bounds(src.crs, "EPSG:4326", *src.bounds, densify_pts=21)
        counts = np.zeros(256, dtype="int64")
        skipped: list[dict] = []
        with rasterio.open(out, "w", **profile) as dst:
            dst.write_colormap(1, {k: tuple(int(v[i:i + 2], 16) for i in (1, 3, 5)) + (255,) for k, v in COLORS.items()})
            dst.update_tags(source=f"Planetary Computer {pc.collection}", year=str(lulc_year), resolution_m=str(res_m),
                            scheme="io-lulc", classes=", ".join(f"{k}={v}" for k, v in SCHEMES["io-lulc"].items()),
                            licence="CC BY 4.0, Esri / Impact Observatory / Microsoft")
            done = 0
            total = math.ceil(height / chunk) * math.ceil(width / chunk)
            for r0 in range(0, height, chunk):
                for c0 in range(0, width, chunk):
                    done += 1
                    win = Window(c0, r0, min(chunk, width - c0), min(chunk, height - r0))
                    t = rasterio.windows.transform(win, transform)
                    cb = (t.c, t.f + t.e * win.height, t.c + t.a * win.width, t.f)
                    arr = np.zeros((int(win.height), int(win.width)), dtype="uint8")
                    if cover and not any(b[0] <= cb[2] and cb[0] <= b[2] and b[1] <= cb[3] and cb[1] <= b[3]
                                         for b in cover):
                        dst.write(arr, 1, window=win)  # open sea or another country: nothing to read
                        continue
                    for href, fb in footprints.items():
                        if fb[0] < cb[2] and cb[0] < fb[2] and fb[1] < cb[3] and cb[1] < fb[3]:
                            # a read can fail on throttling (retried after a pause) or on a damaged tile that
                            # always returns 0 bytes (42Q, 45R, an ARG file): then the window is read in smaller
                            # pieces (paint_split), and only the pieces that still fail are left as no data
                            for attempt in range(3):
                                try:
                                    if attempt < 2:
                                        paint(pc.signed(href), arr, t)
                                    else:
                                        lost = paint_split(pc.signed(href), arr, t)
                                        if lost:
                                            frac = sum(lost) / arr.size
                                            skipped.append({"file": href.rsplit("/", 1)[-1], "chunk": done,
                                                            "pixels": int(sum(lost)), "share": round(frac, 4)})
                                            log.warning("left as no data: %s pixels (%.2f%% of chunk %s) of %s",
                                                        sum(lost), 100 * frac, done, href)
                                    break
                                except rasterio.errors.RasterioIOError as ex:
                                    pc.renew()  # an expired token is the usual cause (HTTP 403)
                                    log.warning("retrying %s %s: %s", href,
                                                "in smaller pieces" if attempt == 1 else "in 10 s", ex)
                                    if attempt == 0:
                                        time.sleep(10)
                    dst.write(arr, 1, window=win)
                    counts += np.bincount(arr.ravel(), minlength=256)
                    log.info("chunk %s / %s (%.0f s)", done, total, time.monotonic() - started)
        with rasterio.open(out, "r+") as dst:
            dst.build_overviews([2, 4, 8, 16], Resampling.nearest)
    return {"path": str(out), "year": lulc_year, "items": len(items), "width": width, "height": height,
            "skipped_reads": skipped,
            "resolution_m": res_m, "seconds": round(time.monotonic() - started),
            "pixels": {SCHEMES["io-lulc"][k]: int(counts[k]) for k in SCHEMES["io-lulc"] if counts[k]}}


def _items_over(pc: PlanetaryComputer, cover: list[tuple], year: int) -> list[dict]:
    """Items over a set of boxes (one STAC search per cluster of boxes, so far islands do not pull in the
    tiles of the whole ocean box between them)."""
    seen: dict[str, dict] = {}
    for b in merge_boxes(cover):
        for it in pc.items(b, year):
            seen[it["href"]] = it
    return list(seen.values())


def merge_boxes(boxes: list[tuple], pad: float = 0.5) -> list[tuple]:
    """Boxes merged while they overlap (padded by pad degrees), so a country of many islands is a few boxes."""
    out = [[b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad] for b in boxes]
    changed = True
    while changed:
        changed = False
        i = 0
        while i < len(out):
            j = i + 1
            while j < len(out):
                a, b = out[i], out[j]
                if a[0] <= b[2] and b[0] <= a[2] and a[1] <= b[3] and b[1] <= a[3]:
                    out[i] = [min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3])]
                    del out[j]
                    changed = True
                else:
                    j += 1
            i += 1
    return [(max(-180.0, o[0]), max(-90.0, o[1]), min(180.0, o[2]), min(90.0, o[3])) for o in out]


def run(argv: list[str] | None = None) -> None:
    from dix_dsm.config import settings

    p = argparse.ArgumentParser(
        prog="dix-dsm-lulc",
        description="Writes one land use / land cover GeoTIFF over a region (Esri Sentinel-2 10 m annual LULC from "
                    "the Planetary Computer, resampled) to build dasymetric hexagon grids from")
    p.add_argument("--reg", default=settings.default_reg_id, help="region whose admin extent is covered (%(default)s)")
    p.add_argument("--bbox", help="west,south,east,north instead of the region's extent (no database needed)")
    p.add_argument("-y", "--year", type=int, default=datetime.date.today().year - 2)
    p.add_argument("--res", type=float, default=100.0, help="pixel size in metres (default %(default)s)")
    p.add_argument("-o", "--out", type=Path, help="GeoTIFF to write (default data/lulc/<REG>_lulc_<year>_<res>m.tif)")
    a = p.parse_args(argv)
    logging.basicConfig(level=settings.log_level.upper(), format="%(asctime)s %(message)s", stream=sys.stderr)
    logging.getLogger("httpx").setLevel(logging.WARNING)
    cover = None
    if a.bbox:
        bbox = tuple(float(v) for v in a.bbox.split(","))
    else:
        from dix_common import db

        from dix_dsm import queries as q
        db.init_pool(settings.conninfo, 1, 2, "dix-dsm-lulc")
        try:
            bbox = q.region_bounds(a.reg)
            cover = q.region_cover(a.reg)
        finally:
            db.close_pool()
        if not bbox:
            p.exit(2, f"dix-dsm-lulc: region {a.reg} has no admin geometry; pass --bbox\n")
    out = a.out or Path("data/lulc") / f"{a.reg}_lulc_{a.year}_{a.res:g}m.tif"
    try:
        info = make_example(bbox, a.year, out, a.res, cover=cover)
    except LulcError as e:
        p.exit(2, f"dix-dsm-lulc: {e}\n")
    print(info)
