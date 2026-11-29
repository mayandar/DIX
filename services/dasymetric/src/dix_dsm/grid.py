# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Builds dasymetric H3 grids from a land use / land cover
# GeoTIFF. The raster is read by blocks on its WGS84 grid; on each block the
# admin units are painted coarse to fine (a finer unit only over pixels of its
# own ancestor, so a sloppy boundary cannot take a neighbour's land) and the
# H3 hexagons that overlap the block are rasterised too, so every pixel gets
# (hexagon, finest admin unit, class) and its area in hectares (shrinking with
# the cosine of the latitude). The result is one row per hexagon x admin unit
# piece with the hectares of each class: a value known for any admin unit is
# later spread over the pieces whose geo_id starts with the unit's guuid.
# A quantity raster (lulc.QUANTITY_SCHEMES, e.g. GHS-POP people per pixel)
# adds each pixel's value to its count class instead, and its hectares to
# the land with or without that quantity.
# Several H3 resolutions come out of one pass. SQL-free; `dix-dsm-build`
# reads the units and writes the grid and its layers through queries.py.

import argparse
import json
import logging
import sys
import time
from collections import defaultdict
from pathlib import Path

import h3
import numpy as np
import rasterio
from rasterio.features import bounds as geom_bounds
from rasterio.features import rasterize
from rasterio.vrt import WarpedVRT
from rasterio.warp import transform_bounds
from rasterio.windows import Window

from dix_dsm import lulc

log = logging.getLogger("dix_dsm.grid")
NCLASS = len(lulc.CLASSES)


def _overlaps(a: tuple, b: tuple) -> bool:
    return a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3]


def row_areas_ha(transform, rows: int) -> np.ndarray:
    """Hectares of one pixel in each row of a WGS84 grid."""
    lats = transform.f + transform.e * (np.arange(rows) + 0.5)
    return (abs(transform.a) * lulc.M_PER_DEG * np.cos(np.radians(lats))) * (abs(transform.e) * lulc.M_PER_DEG) / 10_000


def hex_shapes(bounds: tuple, res: int) -> tuple[list[str], list]:
    """H3 cells of a resolution that overlap a WGS84 box, and their polygons as (GeoJSON, 1-based index)."""
    w, s, e, n = bounds
    poly = h3.LatLngPoly([(s, w), (s, e), (n, e), (n, w)])
    cells = sorted(h3.h3shape_to_cells_experimental(poly, res, contain="overlap"))
    shapes = []
    for i, c in enumerate(cells, start=1):
        ring = [(lng, lat) for lat, lng in h3.cell_to_boundary(c)]
        shapes.append(({"type": "Polygon", "coordinates": [ring + ring[:1]]}, i))
    return cells, shapes


def paint_units(units: list[dict], shape: tuple, transform, bounds: tuple) -> np.ndarray:
    """1-based index into units of the finest unit on each pixel (0 = none). Units go coarse to fine; a finer
    unit is kept only on pixels that are empty or belong to one of its ancestors (guuid prefix)."""
    out = np.zeros(shape, dtype="int32")
    by_level: dict[int, list] = defaultdict(list)
    for i, u in enumerate(units, start=1):
        if _overlaps(u["bounds"], bounds):
            by_level[u["level"]].append((u["geom"], i))
    for level in sorted(by_level):
        tmp = rasterize(by_level[level], out_shape=shape, transform=transform, fill=0, dtype="int32")
        new = tmp > 0
        if not new.any():
            continue
        both = new & (out > 0)
        if both.any():
            pairs = np.unique(np.stack([out[both], tmp[both]]), axis=1)
            bad = [(a, b) for a, b in pairs.T if not units[b - 1]["geo_id"].startswith(units[a - 1]["geo_id"])]
            if bad:
                n1 = len(units) + 1
                key = out.astype("int64") * n1 + tmp
                new &= ~np.isin(key, [a * n1 + b for a, b in bad])
        out[new] = tmp[new]
    return out


def build(path: str | Path, scheme: str, units: list[dict], resolutions: list[int], block: int = 1024,
          progress: bool = True) -> dict:
    """
    path:        land cover GeoTIFF / VRT (any CRS; read through a WGS84 warp when not geographic)
    scheme:      lulc.SCHEMES key (raster codes -> classes) or lulc.QUANTITY_SCHEMES key (a value per pixel)
    units:       [{geo_id, level, geojson}] admin units with a geometry (dict or GeoJSON text); a unit may come
                 in several rows (pieces of one outline), which only speeds up the blocks
    resolutions: H3 resolutions to build in this pass
    Returns {res: {(h3, geo_id): ndarray[NCLASS] hectares}} under "pieces", plus "info".
    """
    quantity = lulc.QUANTITY_SCHEMES.get(scheme)
    lut = None if quantity else lulc.code_table(scheme)
    if quantity:
        q_count = lulc.CLASS_INDEX[quantity["count"]]
        q_pos, q_zero = lulc.CLASS_INDEX[quantity["positive"]] + 1, lulc.CLASS_INDEX[quantity["zero"]] + 1
    us = []
    for u in units:
        g = json.loads(u["geojson"]) if isinstance(u["geojson"], str) else u["geojson"]
        us.append({"geo_id": u["geo_id"], "level": int(u["level"]), "geom": g, "bounds": geom_bounds(g)})
    us.sort(key=lambda u: (u["level"], u["geo_id"]))
    pieces: dict[int, dict] = {r: defaultdict(lambda: np.zeros(NCLASS, dtype="float64")) for r in resolutions}
    started = last_log = time.monotonic()
    with rasterio.Env(**lulc.GDAL_ENV), rasterio.open(path) as raw:
        src = raw if raw.crs and raw.crs.to_epsg() == 4326 else WarpedVRT(raw, crs="EPSG:4326")
        try:
            nodata = src.nodata
            res_m = abs(src.transform.e) * lulc.M_PER_DEG
            blocks = [(r0, c0) for r0 in range(0, src.height, block) for c0 in range(0, src.width, block)]
            for k, (r0, c0) in enumerate(blocks, start=1):
                if progress and time.monotonic() - last_log > 30:
                    last_log = time.monotonic()
                    log.info("block %s / %s (%.0f s)", k, len(blocks), last_log - started)
                win = Window(c0, r0, min(block, src.width - c0), min(block, src.height - r0))
                t = src.window_transform(win)
                shape = (int(win.height), int(win.width))
                bb = (t.c, t.f + t.e * shape[0], t.c + t.a * shape[1], t.f)
                if not any(_overlaps(u["bounds"], bb) for u in us):
                    continue
                codes = src.read(1, window=win)
                if quantity:
                    vals = codes.astype("float64")
                    ok_px = np.isfinite(vals) & (vals >= 0)
                    if nodata is not None:
                        ok_px &= vals != nodata
                    cls = np.where(ok_px, np.where(vals > 0, q_pos, q_zero), 0).astype("uint8")
                else:
                    if nodata not in (None, 0):
                        codes = np.where(codes == nodata, 0, codes)
                    cls = lut[codes.astype("uint8")]
                if not cls.any():
                    continue
                unit = paint_units(us, shape, t, bb)
                valid = (cls > 0) & (unit > 0)
                if not valid.any():
                    continue
                area = np.broadcast_to(row_areas_ha(t, shape[0])[:, None], shape)[valid]
                cv, uv = cls[valid].astype("int64") - 1, unit[valid]
                cnt = vals[valid] if quantity else None
                for res in resolutions:
                    cells, shapes = hex_shapes(bb, res)
                    hexr = rasterize(shapes, out_shape=shape, transform=t, fill=0, dtype="int32")[valid]
                    ok = hexr > 0
                    key = hexr[ok].astype("int64") * (len(us) + 1) + uv[ok]
                    uniq, inv = np.unique(key, return_inverse=True)
                    sums = np.bincount(inv * NCLASS + cv[ok], weights=area[ok],
                                       minlength=len(uniq) * NCLASS).reshape(len(uniq), NCLASS)
                    if quantity:
                        sums[:, q_count] += np.bincount(inv, weights=cnt[ok], minlength=len(uniq))
                    acc = pieces[res]
                    for kk, row in zip(uniq.tolist(), sums, strict=True):
                        hi, ui = divmod(kk, len(us) + 1)
                        acc[(cells[hi - 1], us[ui - 1]["geo_id"])] += row
        finally:
            if src is not raw:
                src.close()
    info = {"resolution_m": round(res_m, 1), "seconds": round(time.monotonic() - started, 1),
            "units_given": len({u["geo_id"] for u in us})}
    return {"pieces": {r: dict(p) for r, p in pieces.items()}, "info": info}


def summary(pieces: dict) -> dict:
    """Counts and hectares of one resolution's pieces."""
    return {"cells": len({h for h, _ in pieces}), "pieces": len(pieces), "units": len({g for _, g in pieces}),
            "area_ha": float(sum(v[lulc.AREA_MASK].sum() for v in pieces.values()))}


# ---------------------------------------------------------------- CLI

DEFAULT_PRESETS = ["population", "built", "crops", "agriculture", "land"]


def build_region(reg_id: str, tif: Path, resolutions: list[int], presets: list[str] | None = None,
                 scheme: str = "io-lulc", src_id: str | None = None, name: str | None = None,
                 year: int | None = None, block: int = 1024, dates: tuple | None = None) -> dict:
    """Builds a region's grids from a land cover GeoTIFF and writes them and their layers (one per preset);
    the database pool must be open. dates: (first, last) day the data covers, for an observation product.
    Returns {src_id, info, grids: {res: summary}}."""
    from dix_dsm import queries as q

    presets = presets or DEFAULT_PRESETS
    with rasterio.open(tif) as src:
        tags = src.tags()
        b = transform_bounds(src.crs, "EPSG:4326", *src.bounds)
        res_m = abs(src.transform.e) * (lulc.M_PER_DEG if src.crs.is_geographic else 1)
    src_id = src_id or Path(tif).stem
    year = year or (int(tags["year"]) if str(tags.get("year", "")).isdigit() else None)
    units = q.admin_units(reg_id)
    if not units:
        raise lulc.LulcError(f"region {reg_id} has no admin units with a geometry")
    log.info("%s: %s admin units in %s pieces (levels %s)", reg_id, len({u["geo_id"] for u in units}), len(units),
             sorted({u["level"] for u in units}))
    out = build(tif, scheme, units, resolutions, block)
    q.upsert_source({"src_id": src_id, "name": name or tags.get("source") or src_id,
                     "path": str(Path(tif).resolve()), "scheme": scheme, "year": year,
                     "resolution_m": round(res_m, 1), "bounds": list(b), "notes": tags.get("licence"),
                     "date_from": dates[0] if dates else None, "date_to": dates[1] if dates else None})
    grids = {}
    for res in resolutions:
        pieces = out["pieces"][res]
        s = summary(pieces)
        grids[res] = s
        if not pieces:
            log.warning("%s H3 %s: no land cover under the admin units, nothing written", reg_id, res)
            continue
        grid_id = f"{reg_id}_{src_id}_r{res}"
        q.replace_grid(grid_id, reg_id, src_id, res, pieces, s, out["info"]["seconds"])
        for pr in presets:
            q.upsert_layer(f"{reg_id}_{pr}_r{res}", grid_id, f"{lulc.PRESETS[pr]['name']} · H3 {res}",
                           lulc.PRESETS[pr]["description"], pr, lulc.PRESETS[pr]["weights"])
        log.info("grid %s: %s hexagons, %s pieces, %s units, %.0f km2; %s layers", grid_id, s["cells"],
                 s["pieces"], s["units"], s["area_ha"] / 100, len(presets))
    return {"src_id": src_id, "info": out["info"], "grids": grids}


def run(argv: list[str] | None = None) -> None:
    from dix_common import db

    from dix_dsm.config import settings

    p = argparse.ArgumentParser(
        prog="dix-dsm-build",
        description="Builds dasymetric H3 grids (hexagon x admin unit land cover) from a land cover GeoTIFF, "
                    "and their layers (one per weight preset)")
    p.add_argument("--tif", type=Path, required=True, help="land cover GeoTIFF / VRT (e.g. from dix-dsm-lulc)")
    p.add_argument("--scheme", default="io-lulc", choices=list(lulc.SCHEMES), help="raster codes (%(default)s)")
    p.add_argument("--reg", default=settings.default_reg_id, help="region (%(default)s)")
    p.add_argument("--res", type=int, nargs="+", default=[5, 6, 7], help="H3 resolutions (default 5 6 7)")
    p.add_argument("--src-id", help="source id (default the file name without extension)")
    p.add_argument("--name", help="source name shown in the layer list")
    p.add_argument("--year", type=int, help="land cover year (default the GeoTIFF's 'year' tag)")
    p.add_argument("--presets", default=",".join(DEFAULT_PRESETS),
                   help=f"layers to create, comma-separated ({', '.join(lulc.PRESETS)}); default %(default)s")
    p.add_argument("--block", type=int, default=1024, help="raster block in pixels (%(default)s)")
    a = p.parse_args(argv)
    logging.basicConfig(level=settings.log_level.upper(), format="%(asctime)s %(message)s", stream=sys.stderr)
    presets = [x.strip() for x in a.presets.split(",") if x.strip()]
    for pr in presets:
        if pr not in lulc.PRESETS:
            p.exit(2, f"dix-dsm-build: unknown preset {pr}\n")
    if any(r < 0 or r > 10 for r in a.res):
        p.exit(2, "dix-dsm-build: H3 resolutions 0-10 (finer cells are smaller than the raster pixels)\n")
    db.init_pool(settings.conninfo, 1, 2, "dix-dsm-build")
    try:
        out = build_region(a.reg, a.tif, a.res, presets, a.scheme, a.src_id, a.name, a.year, a.block)
    except lulc.LulcError as e:
        p.exit(2, f"dix-dsm-build: {e}\n")
    finally:
        db.close_pool()
    print(json.dumps(out, indent=1))
