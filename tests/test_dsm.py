# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Unit tests of the Dasymetric service (dix_dsm): H3 grid build on a
# synthetic land cover GeoTIFF (no network, no database), weights, the SQL
# weight expression, and the distribution's ancestor fallback with the SQL
# round replaced by an in-memory one.

import numpy as np
import pytest
import rasterio
from dix_dsm import grid, lulc
from dix_dsm import spread as sp
from rasterio.transform import from_origin


def box(w, s, e, n):
    return {"type": "Polygon", "coordinates": [[[w, s], [e, s], [e, n], [w, n], [w, s]]]}


@pytest.fixture
def tif(tmp_path):
    """0.2 x 0.2 degrees at the equator, 0.001 degree pixels: west half built area, east half crops,
    a no-data strip on the north edge."""
    arr = np.full((200, 200), 5, dtype="uint8")
    arr[:, :100] = 7
    arr[:10, :] = 0
    path = tmp_path / "lulc.tif"
    with rasterio.open(path, "w", driver="GTiff", width=200, height=200, count=1, dtype="uint8", crs="EPSG:4326",
                       transform=from_origin(0, 0.2, 0.001, 0.001), nodata=0) as dst:
        dst.write(arr, 1)
    return path


UNITS = [
    {"geo_id": "AAAAA", "level": 0, "geojson": box(0, 0, 0.2, 0.2)},
    {"geo_id": "AAAAABBBBB", "level": 1, "geojson": box(0, 0, 0.1, 0.2)},
    {"geo_id": "AAAAACCCCC", "level": 1, "geojson": box(0.1, 0, 0.2, 0.2)},
    # a level 2 unit of B drawn sloppily over C's land: it may only take B's pixels
    {"geo_id": "AAAAABBBBBDDDDD", "level": 2, "geojson": box(0.05, 0, 0.15, 0.05)},
]


def test_build_pieces(tif):
    out = grid.build(tif, "io-lulc", UNITS, [7, 8], block=64, progress=False)
    p7 = out["pieces"][7]
    s = grid.summary(p7)
    # every pixel with data is counted once: 190 x 200 pixels of ~1.232 ha at the equator
    px_ha = (0.001 * lulc.M_PER_DEG) ** 2 / 10_000
    assert s["area_ha"] == pytest.approx(190 * 200 * px_ha, rel=1e-3)
    # the finest unit wins: no piece left on the level-0 unit
    units = {g for _, g in p7}
    assert units == {"AAAAABBBBB", "AAAAACCCCC", "AAAAABBBBBDDDDD"}
    built, crops = lulc.CLASS_INDEX["built_area"], lulc.CLASS_INDEX["crops"]
    by_unit = {}
    for (_, g), ha in p7.items():
        by_unit[g] = by_unit.get(g, 0) + ha
    # D took only B's (built) pixels, never C's crops
    assert by_unit["AAAAABBBBBDDDDD"][crops] == 0
    assert by_unit["AAAAABBBBBDDDDD"][built] == pytest.approx(50 * 50 * px_ha, rel=0.01)
    assert by_unit["AAAAACCCCC"][built] == 0
    # the finer resolution covers the same land
    assert grid.summary(out["pieces"][8])["area_ha"] == pytest.approx(s["area_ha"], rel=1e-6)
    assert grid.summary(out["pieces"][8])["cells"] > s["cells"]


def test_weights():
    assert lulc.resolve_weights("crops") == ("crops", {"crops": 1.0})
    assert lulc.resolve_weights({"Built area": 2, "trees": 0}) == (None, {"built_area": 2.0})
    for bad in ("nope", {"lava": 1}, {"crops": -1}, {"crops": 0}, {"crops": "x"}):
        with pytest.raises(lulc.LulcError):
            lulc.resolve_weights(bad)
    sql = lulc.weight_sql({"built_area": 1.0, "crops": 0.05})
    assert sql == "(COALESCE(c.class_ha[5], 0) * 1.0 + COALESCE(c.class_ha[4], 0) * 0.05)"


def test_distribute_fallback(monkeypatch):
    """In-memory pieces: unit B has two hexagons (one built, one crops), C one; a level-2 id under C with
    no pieces of its own falls back to C; a foreign id is unmatched."""
    pieces = [("h1", "AAAAABBBBB", [0, 0, 0, 0, 10, 0, 0, 0, 0]),  # built 10 ha
              ("h2", "AAAAABBBBB", [0, 0, 0, 30, 0, 0, 0, 0, 0]),  # crops 30 ha
              ("h2", "AAAAACCCCC", [0, 0, 0, 20, 0, 0, 0, 0, 0])]
    weights = {"built_area": 1.0, "crops": 0.5}

    def fake_round(grid_id, w, values):
        cells, units = {}, {}
        lut = [w.get(c, 0) for c in lulc.CLASSES]
        for src, val in values.items():
            mine = [(h, sum(a * b for a, b in zip(lut, cls))) for h, g, cls in pieces if g.startswith(src)]
            if not mine:
                continue
            ws = sum(x for _, x in mine)
            units[src] = {"geo_id": src, "weighted": ws > 0, "cells": len(mine), "area_ha": 1.0}
            for h, x in mine:
                c = cells.setdefault(h, {"h3": h, "spread": 0, "vw": 0, "ww": 0, "area_ha": 0, "weight": 0,
                                         "units": []})
                c["spread"] += val * x / ws
                c["vw"] += val * x
                c["ww"] += x
                c["weight"] += x
                c["units"].append(src)
        return list(cells.values()), list(units.values())

    monkeypatch.setattr(sp.q, "get_layer", lambda lid: {"layer_id": lid, "grid_id": "g", "name": "t", "h3_res": 7,
                                                        "weights": weights})
    monkeypatch.setattr(sp.q, "distribute_round", fake_round)
    out = sp.distribute("L", [{"geo_id": "AAAAABBBBB", "value": 250}, {"geo_id": "AAAAACCCCCXXXXX", "value": 40},
                              {"geo_id": "ZZZZZ", "value": 7}, {"geo_id": "AAAAACCCCC", "value": None}],
                        geometry=False)
    vals = {f["id"]: f["properties"]["value"] for f in out["features"]}
    # B: weights 10 and 15 -> 100 and 150; C's child: all 40 on h2
    assert vals["h1"] == pytest.approx(100)
    assert vals["h2"] == pytest.approx(150 + 40)
    assert out["total_out"] == pytest.approx(290)
    assert out["unmatched"] == ["ZZZZZ"]
    fb = {u["geo_id"]: u for u in out["units"]}
    assert fb["AAAAACCCCCXXXXX"]["spread_over"] == "AAAAACCCCC"
    with pytest.raises(sp.DistributeError):
        sp.distribute("L", [{"geo_id": "AAAAABBBBB", "value": 1}], mode="median")


def test_hex_geometry():
    import h3
    cell = h3.latlng_to_cell(4.6, -74.1, 6)
    g = sp.hex_geometry(cell)
    ring = g["coordinates"][0]
    assert g["type"] == "Polygon" and ring[0] == ring[-1] and len(ring) in (7, 8)


def test_choose_layer(monkeypatch):
    """The finest resolution (up to max_res) whose hexagons under the places fit the cap; else the coarsest."""
    layers = [{"layer_id": f"X_population_r{r}", "grid_id": f"g{r}", "preset": "population", "h3_res": r}
              for r in (5, 6, 7)] + [{"layer_id": "X_crops_r6", "grid_id": "c6", "preset": "crops", "h3_res": 6}]
    cells = {"g5": 4_000, "g6": 30_000, "g7": 200_000}
    monkeypatch.setattr(sp.q, "list_layers", lambda reg: layers)
    monkeypatch.setattr(sp.q, "count_cells", lambda grid, ids: cells[grid] if len(ids) > 1 else cells[grid] // 20)
    many, few = ["A", "B"], ["A"]
    assert sp.choose_layer("X", "population", many, max_res=6, max_cells=60_000)["layer"]["h3_res"] == 6
    assert sp.choose_layer("X", "population", many, max_res=7, max_cells=60_000)["layer"]["h3_res"] == 6
    assert sp.choose_layer("X", "population", few, max_res=7, max_cells=60_000)["layer"]["h3_res"] == 7
    assert sp.choose_layer("X", "population", many, max_res=6, max_cells=10_000)["layer"]["h3_res"] == 5
    assert sp.choose_layer("X", "population", many, max_res=7, max_cells=1_000)["layer"]["h3_res"] == 5  # coarsest
    with pytest.raises(LookupError):
        sp.choose_layer("X", "forest", many)


def test_paint_split_keeps_all_but_the_damaged_piece(monkeypatch):
    """A source window that cannot be read as a whole is read in pieces; only the piece over the damaged tile
    (here: any read touching column 70-73, row 10-13 of the grid) is left as no data."""
    from dix_dsm import lulc as L
    from rasterio.transform import from_origin as fo

    grid_t = fo(0, 1, 0.01, 0.01)

    def fake_paint(path, dst, transform, overviews=True):
        c0 = round((transform.c - grid_t.c) / grid_t.a)
        r0 = round((transform.f - grid_t.f) / grid_t.e)
        rows, cols = dst.shape
        if c0 < 74 and c0 + cols > 70 and r0 < 14 and r0 + rows > 10:
            raise rasterio.errors.RasterioIOError("Read failed")
        dst[:] = 7
        return True

    monkeypatch.setattr(L, "paint", fake_paint)
    arr = np.zeros((100, 100), dtype="uint8")
    lost = L.paint_split("x.tif", arr, grid_t)
    assert sum(lost) == int((arr == 0).sum()) and 0 < sum(lost) <= 100  # a few pieces of ~6 x 6 pixels
    assert (arr[10:14, 70:74] == 0).all() and (arr == 7).sum() >= 9_900


def test_build_quantity(tmp_path):
    """A population raster (ghs-pop): each pixel adds its people to the count class and its hectares to
    inhabited (> 0) or uninhabited (0) land; negative pixels are no data; the area leaves the people out."""
    arr = np.zeros((200, 200), dtype="float32")
    arr[:, :100] = 2.5            # B: 2.5 people per pixel
    arr[:10, :] = -200            # no data strip
    path = tmp_path / "pop.tif"
    with rasterio.open(path, "w", driver="GTiff", width=200, height=200, count=1, dtype="float32", crs="EPSG:4326",
                       transform=from_origin(0, 0.2, 0.001, 0.001)) as dst:
        dst.write(arr, 1)
    out = grid.build(path, "ghs-pop", UNITS[:3], [7], block=64, progress=False)
    p7 = out["pieces"][7]
    people, inh, uninh = (lulc.CLASS_INDEX[c] for c in ("people", "inhabited", "uninhabited"))
    by_unit = {}
    for (_, g), v in p7.items():
        by_unit[g] = by_unit.get(g, 0) + v
    assert by_unit["AAAAABBBBB"][people] == pytest.approx(190 * 100 * 2.5, rel=1e-6)
    assert by_unit["AAAAACCCCC"][people] == 0
    px_ha = (0.001 * lulc.M_PER_DEG) ** 2 / 10_000
    assert by_unit["AAAAABBBBB"][inh] == pytest.approx(190 * 100 * px_ha, rel=1e-3)
    assert by_unit["AAAAACCCCC"][uninh] == pytest.approx(190 * 100 * px_ha, rel=1e-3)
    assert grid.summary(p7)["area_ha"] == pytest.approx(190 * 200 * px_ha, rel=1e-3)
    assert lulc.weight_sql(lulc.PRESETS["ghs_population"]["weights"]) == f"(COALESCE(c.class_ha[{people + 1}], 0) * 1.0)"
