# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: `dix-dsm-opera` - dasymetric hexagons from OPERA DIST-ALERT (NASA JPL Land Surface
# Disturbance Alert from Harmonized Landsat Sentinel-2, 30 m, MGRS tiles, every 2-4 days). The
# granules over a region are found in NASA CMR (public); their VEG-DIST-STATUS and VEG-DIST-DATE
# layers are read from LP DAAC with an Earthdata token (EARTHDATA_TOKEN, free account at
# urs.earthdata.nasa.gov) and kept in a local cache. Per MGRS tile the newest granules are laid one
# under the other (a pixel takes its newest observation; clouds leave it to an older granule), the
# status is recoded to the opera-dist classes (lulc.SCHEMES), optionally only for disturbance first
# detected since an event date, and painted into one WGS84 GeoTIFF over the region; then the H3 grids
# and their layers (lulc.DIST_PRESETS) are built as from any land cover raster (grid.build_region).

import argparse
import datetime
import json
import logging
import re
import sys
import tempfile
import time
from collections import defaultdict
from pathlib import Path

import httpx
import numpy as np
import rasterio
from rasterio.io import MemoryFile
from rasterio.transform import from_origin
from rasterio.warp import Resampling, reproject, transform_bounds
from rasterio.windows import Window, from_bounds

from dix_dsm import lulc

log = logging.getLogger("dix_dsm.opera")

CMR_URL = "https://cmr.earthdata.nasa.gov/search/granules.json"
COLLECTION = "C2746980408-LPCLOUD"  # OPERA_L3_DIST-ALERT-HLS_V1
# VEG-DIST-DATE counts days from this date (product specification, DIST-ALERT v1)
DAY_ZERO = datetime.date(2020, 12, 31)
# VEG-DIST-STATUS: 0 no disturbance; 1 first detection < 50 % loss, 2 provisional < 50 %, 3 confirmed
# < 50 %; 4 first detection >= 50 %, 5 provisional >= 50 %, 6 confirmed >= 50 %; 7 confirmed < 50 %
# finished, 8 confirmed >= 50 % finished; 255 no data. Here -> opera-dist codes (0 = no data).
STATUS_CODE = {0: 1, 1: 2, 2: 2, 3: 3, 7: 3, 4: 4, 5: 4, 6: 5, 8: 5}
NODATA_STATUS = 255
TILE_RE = re.compile(r"_T(\d{2}[A-Z]{3})_")


class OperaError(ValueError):
    """A build that cannot go on as asked (no token, no granules, rejected download)."""


# ---------------------------------------------------------------- CMR search

def _footprint(entry: dict) -> tuple | None:
    """A granule's box (west, south, east, north) from its CMR polygon ("lat lon lat lon ...")."""
    for poly in entry.get("polygons") or []:
        v = [float(x) for x in poly[0].split()]
        lats, lons = v[0::2], v[1::2]
        return (min(lons), min(lats), max(lons), max(lats))
    return None


def _touches(box: tuple | None, boxes: list[tuple]) -> bool:
    return box is None or any(box[0] < b[2] and b[0] < box[2] and box[1] < b[3] and b[1] < box[3] for b in boxes)


def search(boxes: list[tuple], start: datetime.date, end: datetime.date, client: httpx.Client,
           cover: list[tuple] | None = None) -> dict[str, list[dict]]:
    """Granules over the boxes in [start, end], by MGRS tile, newest first: {tile: [{id, time, status, date}]}.
    cover: the region's own boxes (one per admin unit); a granule touching none of them is left out (the
    search boxes are merged and also span the neighbours)."""
    found: dict[str, dict] = {}
    for b in boxes:
        after = None
        while True:
            params = {"collection_concept_id": COLLECTION, "bounding_box": ",".join(f"{v:.5f}" for v in b),
                      "temporal": f"{start}T00:00:00Z,{end}T23:59:59Z", "page_size": 2000}
            headers = {"CMR-Search-After": after} if after else {}
            r = client.get(CMR_URL, params=params, headers=headers, timeout=120)
            r.raise_for_status()
            entries = r.json()["feed"]["entry"]
            for e in entries:
                links = [lk["href"] for lk in e.get("links", []) if lk["href"].startswith("https://")]
                status = next((h for h in links if h.endswith("_VEG-DIST-STATUS.tif")), None)
                date = next((h for h in links if h.endswith("_VEG-DIST-DATE.tif")), None)
                tile = TILE_RE.search(e["title"])
                if status and date and tile and _touches(_footprint(e), boxes if cover is None else cover):
                    found[e["title"]] = {"id": e["title"], "tile": tile.group(1), "time": e["time_start"],
                                         "status": status, "date": date}
            after = r.headers.get("CMR-Search-After")
            if not entries or not after:
                break
    tiles: dict[str, list[dict]] = defaultdict(list)
    for g in found.values():
        tiles[g["tile"]].append(g)
    for t in tiles.values():
        t.sort(key=lambda g: g["time"], reverse=True)
    return dict(tiles)


# ---------------------------------------------------------------- download

class Fetcher:
    """Files from LP DAAC with an Earthdata bearer token, kept in a cache folder (a rerun reads them from
    disk). LP DAAC answers with a redirect to a signed S3 address; httpx drops the token on that redirect."""

    def __init__(self, token: str, cache: Path, client: httpx.Client):
        self.cache, self.client = cache, client
        self.headers = {"Authorization": f"Bearer {token}"}
        self.downloaded = 0

    def get(self, url: str) -> bytes:
        path = self.cache / url.rsplit("/", 2)[-2] / url.rsplit("/", 1)[-1]
        if path.exists():
            return path.read_bytes()
        for attempt in range(4):
            try:
                r = self.client.get(url, headers=self.headers, follow_redirects=True, timeout=300)
            except httpx.HTTPError as e:
                if attempt == 3:
                    raise
                log.warning("retrying %s: %s", url.rsplit("/", 1)[-1], e)
                time.sleep(5 * (attempt + 1))
                continue
            if r.status_code in (401, 403) or "urs.earthdata.nasa.gov" in str(r.url):
                raise OperaError("LP DAAC refused the download: check EARTHDATA_TOKEN (Earthdata Login > "
                                 "Generate Token; tokens last 60 days)")
            if r.status_code >= 500 and attempt < 3:
                time.sleep(5 * (attempt + 1))
                continue
            r.raise_for_status()
            path.parent.mkdir(parents=True, exist_ok=True)
            part = path.with_suffix(".part")
            part.write_bytes(r.content)
            part.replace(path)
            self.downloaded += len(r.content)
            return r.content
        raise OperaError(f"could not download {url}")


# ---------------------------------------------------------------- per tile

def recode(status: np.ndarray, date: np.ndarray, since_day: int | None, until_day: int | None) -> np.ndarray:
    """opera-dist codes (0 = no data) from VEG-DIST-STATUS and VEG-DIST-DATE. With an event window, a
    disturbance first detected outside it counts as undisturbed vegetation."""
    lut = np.zeros(256, dtype="uint8")
    for st, code in STATUS_CODE.items():
        lut[st] = code
    out = lut[status.astype("uint8")]
    if since_day is not None or until_day is not None:
        dist = out > 1
        outside = np.zeros(out.shape, dtype=bool)
        if since_day is not None:
            outside |= date < since_day
        if until_day is not None:
            outside |= date > until_day
        out[dist & outside] = 1
    return out


def composite(granules: list[dict], fetch: Fetcher, max_granules: int, min_gain: float = 0.002) -> dict | None:
    """One tile's newest observation per pixel: granules newest first, each filling only the pixels the
    newer ones had no data for. Stops after max_granules, or when a granule adds under min_gain of the
    tile (after two). None when no granule could be read."""
    status = date = None
    used = []
    for g in granules[:max_granules]:
        with MemoryFile(fetch.get(g["status"])) as ms, ms.open() as s_ds:
            s = s_ds.read(1)
            nodata = s_ds.nodata if s_ds.nodata is not None else NODATA_STATUS
            meta = {"crs": s_ds.crs, "transform": s_ds.transform, "shape": s.shape}
        with MemoryFile(fetch.get(g["date"])) as md, md.open() as d_ds:
            d = d_ds.read(1).astype("int32")
        if status is None:
            status = np.full(s.shape, NODATA_STATUS, dtype="uint8")
            date = np.full(s.shape, -1, dtype="int32")
            base = meta
        elif s.shape != status.shape or meta["transform"] != base["transform"]:
            log.warning("%s is not on its tile's grid, skipped", g["id"])
            continue
        empty = status == NODATA_STATUS
        take = empty & (s != nodata) & (s != NODATA_STATUS)
        status[take] = s[take]
        date[take] = d[take]
        used.append(g["id"])
        gain = take.sum() / take.size
        if len(used) >= 2 and gain < min_gain:
            break
    if status is None:
        return None
    return {**base, "status": status, "date": date, "granules": used,
            "observed": float((status != NODATA_STATUS).mean())}


# ---------------------------------------------------------------- region GeoTIFF

def make_raster(reg_id: str, boxes: list[tuple], bbox: tuple, out: Path, until: datetime.date, lookback: int,
                since: datetime.date | None, res_m: float, token: str, cache: Path, max_granules: int = 6) -> dict:
    """The region's opera-dist GeoTIFF (EPSG:4326, uint8, 0 = no data) at ~res_m from the granules of
    [until - lookback, until]."""
    started = time.monotonic()
    with httpx.Client(headers={"User-Agent": "dix-dsm-opera"}) as client:
        tiles = search(lulc.merge_boxes(boxes, pad=0.05), until - datetime.timedelta(days=lookback), until, client,
                       cover=boxes)
        if not tiles:
            raise OperaError(f"no DIST-ALERT granules over {reg_id} between {until - datetime.timedelta(days=lookback)} "
                             f"and {until}")
        log.info("%s: %s MGRS tiles, %s granules in %s days up to %s", reg_id, len(tiles),
                 sum(len(t) for t in tiles.values()), lookback, until)
        res = res_m / lulc.M_PER_DEG
        w, s, e, n = (np.floor(bbox[0] / res) * res, np.floor(bbox[1] / res) * res,
                      np.ceil(bbox[2] / res) * res, np.ceil(bbox[3] / res) * res)
        width, height = round((e - w) / res), round((n - s) / res)
        transform = from_origin(w, n, res, res)
        since_day = (since - DAY_ZERO).days if since else None
        until_day = (until - DAY_ZERO).days if since else None
        fetch = Fetcher(token, cache, client)
        report = []
        with tempfile.TemporaryDirectory() as tmp:
            grid = np.memmap(Path(tmp) / "grid.u8", dtype="uint8", mode="w+", shape=(height, width))
            for k, (tile, granules) in enumerate(sorted(tiles.items()), start=1):
                c = composite(granules, fetch, max_granules)
                if c is None:
                    continue
                codes = recode(c["status"], c["date"], since_day, until_day)
                b = transform_bounds(c["crs"], "EPSG:4326", *rasterio.transform.array_bounds(*c["shape"], c["transform"]),
                                     densify_pts=21)
                win = from_bounds(*b, transform=transform).round_offsets().round_lengths()
                r0, c0 = max(0, int(win.row_off)), max(0, int(win.col_off))
                r1, c1 = min(height, int(win.row_off + win.height)), min(width, int(win.col_off + win.width))
                if r1 <= r0 or c1 <= c0:
                    continue
                sub = np.zeros((r1 - r0, c1 - c0), dtype="uint8")
                reproject(codes, sub, src_transform=c["transform"], src_crs=c["crs"], src_nodata=0,
                          dst_transform=transform * rasterio.Affine.translation(c0, r0), dst_crs="EPSG:4326",
                          dst_nodata=0, resampling=Resampling.nearest)
                view = grid[r0:r1, c0:c1]
                fill = (view == 0) & (sub > 0)
                view[fill] = sub[fill]
                counts = np.bincount(codes.ravel(), minlength=6)
                report.append({"tile": tile, "granules": len(c["granules"]), "newest": granules[0]["time"][:10],
                               "observed": round(c["observed"], 3),
                               "disturbed_share": round(float(counts[2:].sum() / max(1, counts[1:].sum())), 4)})
                log.info("tile %s (%s / %s): %s granules, %.0f%% observed, %.2f%% disturbed; %.0f MB downloaded, %.0f s",
                         tile, k, len(tiles), len(c["granules"]), 100 * c["observed"],
                         100 * report[-1]["disturbed_share"], fetch.downloaded / 1e6, time.monotonic() - started)
            grid.flush()
            view = None
            out.parent.mkdir(parents=True, exist_ok=True)
            profile = {"driver": "GTiff", "dtype": "uint8", "count": 1, "width": width, "height": height,
                       "crs": "EPSG:4326", "transform": transform, "nodata": 0, "tiled": True, "blockxsize": 512,
                       "blockysize": 512, "compress": "lzw", "BIGTIFF": "IF_SAFER"}
            counts = np.zeros(256, dtype="int64")
            part = out.with_suffix(".part.tif")
            with rasterio.open(part, "w", **profile) as dst:
                dst.write_colormap(1, {1: (220, 220, 200, 255), 2: (255, 230, 120, 255), 3: (250, 160, 60, 255),
                                       4: (230, 90, 70, 255), 5: (150, 20, 30, 255)})
                window_txt = f"{since} to {until}" if since else f"alerts as of {until}"
                dst.update_tags(source="OPERA DIST-ALERT-HLS v1 (NASA JPL / LP DAAC)", scheme="opera-dist",
                                year=str(until.year), until=str(until), since=str(since or ""), lookback_days=str(lookback),
                                window=window_txt, resolution_m=str(res_m),
                                classes=", ".join(f"{k}={v}" for k, v in lulc.SCHEMES["opera-dist"].items()),
                                licence="NASA open data (OPERA DIST-ALERT, doi:10.5067/SNWG/OPERA_L3_DIST-ALERT-HLS_V1.001)")
                for r0 in range(0, height, 2048):
                    block = np.array(grid[r0:r0 + 2048])  # a copy: no view may outlive the memmap
                    dst.write(block, 1, window=Window(0, r0, width, block.shape[0]))
                    counts += np.bincount(block.ravel(), minlength=256)
            with rasterio.open(part, "r+") as dst:
                dst.build_overviews([2, 4, 8, 16], Resampling.nearest)
            del grid
        part.replace(out)
    names = lulc.SCHEMES["opera-dist"]
    return {"path": str(out), "tiles": len(report), "width": width, "height": height, "until": str(until),
            "since": str(since) if since else None, "lookback_days": lookback,
            "downloaded_mb": round(fetch.downloaded / 1e6, 1), "seconds": round(time.monotonic() - started),
            "hectares": {names[k]: round(float(counts[k]) * res_m * res_m / 10_000) for k in names if counts[k]},
            "per_tile": report}


# ---------------------------------------------------------------- CLI

def run(argv: list[str] | None = None) -> None:
    from dix_common import db

    from dix_dsm import grid
    from dix_dsm import queries as q
    from dix_dsm.config import settings

    p = argparse.ArgumentParser(
        prog="dix-dsm-opera",
        description="Dasymetric hexagons from OPERA DIST-ALERT (vegetation disturbance, NASA): the region's "
                    "newest observations per MGRS tile as a GeoTIFF, then H3 grids and disturbance layers. "
                    "Needs EARTHDATA_TOKEN (free Earthdata Login token).")
    p.add_argument("--reg", default=settings.default_reg_id, help="region (%(default)s)")
    p.add_argument("--until", type=datetime.date.fromisoformat, default=datetime.date.today(),
                   help="last day of observations (default today)")
    p.add_argument("--lookback", type=int, default=30, help="days of granules before --until to fill clouds from (%(default)s)")
    p.add_argument("--since", type=datetime.date.fromisoformat,
                   help="event date: only disturbance first detected from this day to --until counts "
                        "(default: every current alert)")
    p.add_argument("--res-m", type=float, default=100.0, help="pixel size of the GeoTIFF in metres (%(default)s; native 30)")
    p.add_argument("--res", type=int, nargs="+", default=[5, 6, 7], help="H3 resolutions (default 5 6 7)")
    p.add_argument("--max-granules", type=int, default=6, help="granules per tile at most (%(default)s)")
    p.add_argument("--cache", type=Path, default=Path("data/opera/cache"), help="downloaded granules (%(default)s)")
    p.add_argument("-o", "--out", type=Path, help="GeoTIFF (default data/opera/<REG>_dist_<until>_<res>m.tif)")
    p.add_argument("--src-id", help="source id (default the GeoTIFF name)")
    p.add_argument("--no-build", action="store_true", help="only write the GeoTIFF")
    a = p.parse_args(argv)
    logging.basicConfig(level=settings.log_level.upper(), format="%(asctime)s %(message)s", stream=sys.stderr)
    logging.getLogger("httpx").setLevel(logging.WARNING)
    if not settings.earthdata_token:
        p.exit(2, "dix-dsm-opera: set EARTHDATA_TOKEN in .env (urs.earthdata.nasa.gov > Generate Token)\n")
    if a.since and a.since > a.until:
        p.exit(2, "dix-dsm-opera: --since is after --until\n")
    out = a.out or Path("data/opera") / f"{a.reg}_dist_{a.until}_{a.res_m:g}m.tif"
    db.init_pool(settings.conninfo, 1, 2, "dix-dsm-opera")
    try:
        bbox, cover = q.region_bounds(a.reg), q.region_cover(a.reg)
        if not bbox or not cover:
            p.exit(2, f"dix-dsm-opera: region {a.reg} has no admin geometry\n")
        info = make_raster(a.reg, cover, bbox, out, a.until, a.lookback, a.since, a.res_m, settings.earthdata_token,
                           a.cache, a.max_granules)
        log.info("GeoTIFF %s: %s", out, {k: v for k, v in info.items() if k != "per_tile"})
        result = {"raster": info}
        if not a.no_build:
            window = f"since {a.since}" if a.since else f"{a.lookback} days to {a.until}"
            result["grids"] = grid.build_region(
                a.reg, out, a.res, lulc.DIST_PRESETS, scheme="opera-dist", src_id=a.src_id or out.stem,
                name=f"OPERA DIST-ALERT {window} ({a.res_m:g} m)", year=a.until.year,
                dates=(a.since or a.until - datetime.timedelta(days=a.lookback), a.until))
    except (OperaError, lulc.LulcError) as e:
        p.exit(2, f"dix-dsm-opera: {e}\n")
    finally:
        db.close_pool()
    print(json.dumps(result, indent=1, default=str))
