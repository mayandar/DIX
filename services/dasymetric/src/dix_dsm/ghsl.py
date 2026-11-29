# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: `dix-dsm-ghsl` - dasymetric hexagons from GHS-POP, the population grid of the Global
# Human Settlement Layer (European Commission JRC, Copernicus Emergency Management Service,
# human-settlement.emergency.copernicus.eu): people per ~90 m pixel (3 arcsec, EPSG:4326), from census
# counts spread over the built-up volume, for the epochs 1975-2030 every five years (R2023A; 2025 and
# 2030 projected). The 10 x 10 degree tiles over a region are downloaded once from the JRC open data
# server (no key, CC BY 4.0) into a local cache, copied without resampling into one GeoTIFF over the
# region, and the H3 grids are built with each pixel adding its people (lulc.QUANTITY_SCHEMES "ghs-pop")
# and their layers (lulc.GHS_PRESETS: by population, or areal on inhabited land) (grid.build_region).

import argparse
import json
import logging
import math
import sys
import time
from pathlib import Path

import httpx
import numpy as np
import rasterio
from rasterio.transform import from_origin
from rasterio.windows import Window

from dix_dsm import lulc

log = logging.getLogger("dix_dsm.ghsl")

BASE_URL = "https://jeodpp.jrc.ec.europa.eu/ftp/jrc-opendata/GHSL/GHS_POP_GLOBE_R2023A"
EPOCHS = list(range(1975, 2031, 5))
# The 3 arcsec tiles: R<row>_C<col>, 12,000 x 12,000 pixels; tile R1_C1's top-left corner
TILE_PX = 12_000
RES = 3 / 3600
X0, Y0 = -180.00791632737723, 89.09958349961322


class GhslError(ValueError):
    """A build that cannot go on as asked (no tile over the region, rejected download)."""


def dataset(epoch: int) -> str:
    return f"GHS_POP_E{epoch}_GLOBE_R2023A_4326_3ss"


def tile_name(epoch: int, row: int, col: int) -> str:
    return f"{dataset(epoch)}_V1_0_R{row}_C{col}"


def tiles_over(boxes: list[tuple]) -> list[tuple[int, int]]:
    """(row, col) of the tiles that touch any of the boxes (west, south, east, north)."""
    out = set()
    span = TILE_PX * RES
    for w, s, e, n in boxes:
        c0, c1 = int((w - X0) // span) + 1, int((e - X0) // span) + 1
        r0, r1 = int((Y0 - n) // span) + 1, int((Y0 - s) // span) + 1
        out.update((r, c) for r in range(max(1, r0), r1 + 1) for c in range(max(1, c0), c1 + 1))
    return sorted(out)


def fetch_tile(epoch: int, row: int, col: int, cache: Path, client: httpx.Client) -> Path | None:
    """The tile's zip in the cache, downloaded when missing; None when the server has no such tile (open
    ocean: GHSL publishes only tiles with land)."""
    name = tile_name(epoch, row, col)
    path = cache / str(epoch) / f"{name}.zip"
    if path.exists():
        return path
    url = f"{BASE_URL}/{dataset(epoch)}/V1-0/tiles/{name}.zip"
    path.parent.mkdir(parents=True, exist_ok=True)
    part = path.with_suffix(".part")
    for attempt in range(4):
        try:
            with client.stream("GET", url, timeout=httpx.Timeout(60, read=300)) as r:
                if r.status_code == 404:
                    return None
                r.raise_for_status()
                with open(part, "wb") as f:
                    for chunk in r.iter_bytes(1 << 20):
                        f.write(chunk)
            part.replace(path)
            return path
        except httpx.HTTPError as e:
            if attempt == 3:
                raise GhslError(f"could not download {url}: {e}") from e
            log.warning("%s: %s, retrying", name, e)
            time.sleep(5 * (attempt + 1))
    return None


def make_raster(reg_id: str, boxes: list[tuple], bbox: tuple, out: Path, epoch: int, cache: Path) -> dict:
    """The region's GHS-POP GeoTIFF (EPSG:4326, float32 people per pixel, -1 = no data) on the tiles' own
    pixel grid: the tiles' pixels are copied, not resampled, so the people add up as published."""
    started = time.monotonic()
    tiles = tiles_over(lulc.merge_boxes(boxes, pad=0.01))
    gc0, gc1 = math.floor((bbox[0] - X0) / RES), math.ceil((bbox[2] - X0) / RES)
    gr0, gr1 = math.floor((Y0 - bbox[3]) / RES), math.ceil((Y0 - bbox[1]) / RES)
    width, height = gc1 - gc0, gr1 - gr0
    transform = from_origin(X0 + gc0 * RES, Y0 - gr0 * RES, RES, RES)
    out.parent.mkdir(parents=True, exist_ok=True)
    part = out.with_suffix(".part.tif")
    profile = {"driver": "GTiff", "dtype": "float32", "count": 1, "width": width, "height": height,
               "crs": "EPSG:4326", "transform": transform, "nodata": -1.0, "tiled": True, "blockxsize": 512,
               "blockysize": 512, "compress": "deflate", "predictor": 3, "BIGTIFF": "IF_SAFER"}
    total, used, size = 0.0, [], 0
    with httpx.Client(headers={"User-Agent": "dix-dsm-ghsl"}, follow_redirects=True) as client, \
            rasterio.Env(**lulc.GDAL_ENV), rasterio.open(part, "w", **profile) as dst:
        dst.update_tags(source=f"GHS-POP R2023A epoch {epoch} (European Commission JRC, GHSL)", scheme="ghs-pop",
                        year=str(epoch), resolution_m=str(round(RES * lulc.M_PER_DEG, 1)), unit="people per pixel",
                        licence="CC BY 4.0, (c) European Union (GHS-POP R2023A, doi:10.2905/2FF68A52-5B5B-4A22-8F40-C41DA8332CFE)")
        for k, (row, col) in enumerate(tiles, start=1):
            z = fetch_tile(epoch, row, col, cache, client)
            if z is None:
                log.info("tile R%s_C%s (%s / %s): none (no land)", row, col, k, len(tiles))
                continue
            size += z.stat().st_size
            # the tile's pixels inside the region box, in global pixel numbers
            tr0, tc0 = (row - 1) * TILE_PX, (col - 1) * TILE_PX
            r0, r1 = max(gr0, tr0), min(gr1, tr0 + TILE_PX)
            c0, c1 = max(gc0, tc0), min(gc1, tc0 + TILE_PX)
            if r1 <= r0 or c1 <= c0:
                continue
            people = 0.0
            with rasterio.open(f"zip://{z.as_posix()}!{tile_name(epoch, row, col)}.tif") as src:
                if abs(src.transform.a - RES) > 1e-9 or abs(src.transform.c - (X0 + tc0 * RES)) > RES / 2 \
                        or abs(src.transform.f - (Y0 - tr0 * RES)) > RES / 2:
                    raise GhslError(f"tile R{row}_C{col} is not on the expected grid ({src.transform})")
                for a in range(r0, r1, 1200):
                    b = min(r1, a + 1200)
                    block = src.read(1, window=Window(c0 - tc0, a - tr0, c1 - c0, b - a)).astype("float32")
                    block[~np.isfinite(block) | (block < 0)] = -1.0
                    people += float(block[block > 0].sum())
                    dst.write(block, 1, window=Window(c0 - gc0, a - gr0, c1 - c0, b - a))
            total += people
            used.append(f"R{row}_C{col}")
            log.info("tile R%s_C%s (%s / %s): %.0f people in the region box; %.0f MB cached, %.0f s", row, col, k,
                     len(tiles), people, size / 1e6, time.monotonic() - started)
    if not used:
        part.unlink(missing_ok=True)
        raise GhslError(f"no GHS-POP tile over {reg_id}")
    part.replace(out)
    return {"path": str(out), "epoch": epoch, "tiles": used, "width": width, "height": height,
            "people_in_box": round(total), "cache_mb": round(size / 1e6, 1),
            "seconds": round(time.monotonic() - started)}


# ---------------------------------------------------------------- CLI

def run(argv: list[str] | None = None) -> None:
    from dix_common import db

    from dix_dsm import grid
    from dix_dsm import queries as q
    from dix_dsm.config import settings

    p = argparse.ArgumentParser(
        prog="dix-dsm-ghsl",
        description="Dasymetric hexagons from GHS-POP (Global Human Settlement Layer population grid, JRC / "
                    "Copernicus EMS, CC BY 4.0): the region's people per ~90 m pixel as a GeoTIFF, then H3 "
                    "grids and population layers.")
    p.add_argument("--reg", default=settings.default_reg_id, help="region (%(default)s)")
    p.add_argument("--epoch", type=int, default=2025, choices=EPOCHS, help="population year (%(default)s)")
    p.add_argument("--res", type=int, nargs="+", default=[5, 6, 7], help="H3 resolutions (default 5 6 7)")
    p.add_argument("--cache", type=Path, default=Path("data/ghsl/cache"), help="downloaded tiles (%(default)s)")
    p.add_argument("-o", "--out", type=Path, help="GeoTIFF (default data/ghsl/<REG>_pop_<epoch>.tif)")
    p.add_argument("--src-id", help="source id (default the GeoTIFF name)")
    p.add_argument("--no-build", action="store_true", help="only write the GeoTIFF")
    a = p.parse_args(argv)
    logging.basicConfig(level=settings.log_level.upper(), format="%(asctime)s %(message)s", stream=sys.stderr)
    logging.getLogger("httpx").setLevel(logging.WARNING)
    out = a.out or Path("data/ghsl") / f"{a.reg}_pop_{a.epoch}.tif"
    db.init_pool(settings.conninfo, 1, 2, "dix-dsm-ghsl")
    try:
        bbox, cover = q.region_bounds(a.reg), q.region_cover(a.reg)
        if not bbox or not cover:
            p.exit(2, f"dix-dsm-ghsl: region {a.reg} has no admin geometry\n")
        info = make_raster(a.reg, cover, bbox, out, a.epoch, a.cache)
        log.info("GeoTIFF %s: %s", out, info)
        result = {"raster": info}
        if not a.no_build:
            result["grids"] = grid.build_region(
                a.reg, out, a.res, lulc.GHS_PRESETS, scheme="ghs-pop", src_id=a.src_id or out.stem,
                name=f"GHS-POP R2023A {a.epoch} (3 arcsec)", year=a.epoch)
    except (GhslError, lulc.LulcError) as e:
        p.exit(2, f"dix-dsm-ghsl: {e}\n")
    finally:
        db.close_pool()
    print(json.dumps(result, indent=1, default=str))


if __name__ == "__main__":
    run()
