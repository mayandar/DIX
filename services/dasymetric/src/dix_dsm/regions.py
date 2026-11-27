# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: `dix-dsm-regions` - dasymetric hexagons for every region (or a
# list): per region, the land cover GeoTIFF from the Planetary Computer when
# data/lulc has none (only the chunks over the region's land, see
# queries.region_cover), then its H3 grids and layers (grid.build_region).
# Resumable: a region whose grids of every resolution exist is skipped
# (unless --rebuild). Regions run in parallel processes; one failing does not
# stop the others, and each one's result is a JSON line in the log.

import argparse
import json
import logging
import sys
import time
import traceback
from concurrent.futures import ProcessPoolExecutor, as_completed
from pathlib import Path

log = logging.getLogger("dix_dsm.regions")


def tif_path(data_dir: Path, reg_id: str, year: int, res_m: float) -> Path:
    return data_dir / f"{reg_id}_lulc_{year}_{res_m:g}m.tif"


def do_region(reg_id: str, year: int, res_m: float, resolutions: list[int], data_dir: str, rebuild: bool) -> dict:
    """One region, in its own process: TIFF if missing, then grids and layers. Never raises."""
    from dix_common import db

    from dix_dsm import grid, lulc
    from dix_dsm import queries as q
    from dix_dsm.config import settings

    logging.basicConfig(level=settings.log_level.upper(), format=f"%(asctime)s {reg_id} %(message)s",
                        stream=sys.stderr, force=True)
    logging.getLogger("httpx").setLevel(logging.WARNING)
    started = time.monotonic()
    out: dict = {"reg_id": reg_id}
    db.init_pool(settings.conninfo, 1, 2, f"dix-dsm-{reg_id}")
    try:
        have = {g["h3_res"] for g in q.list_grids(reg_id)}
        if not rebuild and set(resolutions) <= have:
            return {**out, "status": "skipped", "note": "grids already built"}
        tif = tif_path(Path(data_dir), reg_id, year, res_m)
        if rebuild or not tif.exists():
            bbox, cover = q.region_bounds(reg_id), q.region_cover(reg_id)
            if not bbox or not cover:
                return {**out, "status": "skipped", "note": "no admin geometry in lon/lat"}
            part = tif.with_suffix(".part.tif")
            info = lulc.make_example(bbox, year, part, res_m, cover=cover)
            part.replace(tif)
            out["tif"] = {k: info[k] for k in ("year", "items", "width", "height", "seconds", "skipped_reads")}
        res = grid.build_region(reg_id, tif, resolutions, name=f"Esri Sentinel-2 LULC {year} ({res_m:g} m)")
        out["grids"] = {r: {"cells": s["cells"], "pieces": s["pieces"], "units": s["units"],
                            "km2": round(s["area_ha"] / 100)} for r, s in res["grids"].items()}
        out["status"] = "built"
    except Exception as e:  # noqa: BLE001 - one region's failure is reported, the others go on
        out.update(status="failed", error=f"{type(e).__name__}: {e}", trace=traceback.format_exc(limit=3))
    finally:
        db.close_pool()
        out["minutes"] = round((time.monotonic() - started) / 60, 1)
    return out


def run(argv: list[str] | None = None) -> None:
    from dix_common import db

    from dix_dsm import queries as q
    from dix_dsm.config import settings

    p = argparse.ArgumentParser(
        prog="dix-dsm-regions",
        description="Dasymetric hexagons for every region: land cover GeoTIFF (Planetary Computer) when missing, "
                    "then H3 grids and layers. Resumable; regions in parallel.")
    p.add_argument("--regions", help="comma-separated region ids (default: every region with admin geometry)")
    p.add_argument("--skip", default="", help="comma-separated region ids to leave out")
    p.add_argument("-y", "--year", type=int, default=2023)
    p.add_argument("--res-m", type=float, default=100.0, help="land cover pixel size in metres (%(default)s)")
    p.add_argument("--res", type=int, nargs="+", default=[5, 6, 7], help="H3 resolutions (default 5 6 7)")
    p.add_argument("--data", default="data/lulc", help="folder of the GeoTIFFs (%(default)s)")
    p.add_argument("-j", "--workers", type=int, default=3, help="regions at a time (%(default)s)")
    p.add_argument("--rebuild", action="store_true", help="rebuild regions that already have grids (and their TIFF)")
    a = p.parse_args(argv)
    logging.basicConfig(level=settings.log_level.upper(), format="%(asctime)s %(message)s", stream=sys.stderr)
    db.init_pool(settings.conninfo, 1, 2, "dix-dsm-regions")
    try:
        regions = [r.strip() for r in a.regions.split(",")] if a.regions else q.regions_with_admin()
    finally:
        db.close_pool()
    skip = {r.strip() for r in a.skip.split(",") if r.strip()}
    regions = [r for r in regions if r and r not in skip]
    Path(a.data).mkdir(parents=True, exist_ok=True)
    log.info("%s regions, %s at a time", len(regions), a.workers)
    counts: dict[str, int] = {}
    with ProcessPoolExecutor(max_workers=max(1, a.workers)) as pool:
        futs = {pool.submit(do_region, r, a.year, a.res_m, a.res, a.data, a.rebuild): r for r in regions}
        for n, f in enumerate(as_completed(futs), start=1):
            out = f.result()
            counts[out["status"]] = counts.get(out["status"], 0) + 1
            print(json.dumps(out, default=str), flush=True)
            log.info("[%s/%s] %s %s (%s min)%s", n, len(regions), out["reg_id"], out["status"], out.get("minutes"),
                     f": {out['error']}" if out.get("error") else "")
    log.info("done: %s", counts)
