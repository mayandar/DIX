# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Unit tests (no database, no network) of the dasymetric estimate
# over footprints with land cover: weights, class areas, conservation of each
# unit's value, area fallback, coarser grids, reprojection from UTM and the
# local raster source with year fallback.

import json

import numpy as np
import pytest
import rasterio
from dix_ref import dasymetric as dsm
from rasterio.transform import from_origin


def box(x0, y0, x1, y1):
    return {"type": "Polygon", "coordinates": [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]}


def lulc_4326(path):
    """0.02 x 0.02 degrees at 0.001 deg: unit A (west half) built in its north half, crops in the south;
    unit B (east half) trees, with a water column at the far east."""
    grid = np.full((20, 20), 5, dtype="uint8")
    grid[:10, :10] = 7
    grid[:, 10:] = 2
    grid[:, 19] = 1
    with rasterio.open(path, "w", driver="GTiff", width=20, height=20, count=1, dtype="uint8",
                       crs="EPSG:4326", transform=from_origin(0, 0.02, 0.001, 0.001), nodata=0) as dst:
        dst.write(grid, 1)
    return path


UNITS = [{"geo_id": "A", "geo_name": "A", "value": 1000.0, "geojson": json.dumps(box(0, 0, 0.01, 0.02))},
         {"geo_id": "B", "geo_name": "B", "value": 500.0, "geojson": json.dumps(box(0.01, 0, 0.02, 0.02))}]
NORTH, SOUTH = box(0, 0.01, 0.02, 0.02), box(0, 0, 0.02, 0.01)


def test_weights_and_targets():
    assert dsm.resolve_weights(None)[0] == "population"
    assert dsm.resolve_weights({"7": 1, "Crops": "0.5"}) == (None, {"built_area": 1.0, "crops": 0.5})
    for bad in ("nope", {"lava": 1}, {"crops": -1}, {"crops": 0}):
        with pytest.raises(dsm.DasymetricError):
            dsm.resolve_weights(bad)
    lut = dsm.weight_table({"built_area": 2})
    assert lut[7] == 2 and lut[5] == 0 and lut[0] == 0
    fc = {"type": "FeatureCollection", "features": [
        {"type": "Feature", "id": "x", "properties": {"name": "X"}, "geometry": NORTH},
        {"type": "Feature", "properties": {}, "geometry": SOUTH}]}
    t = dsm.targets_from_geojson(fc)
    assert [(x["id"], x["name"]) for x in t] == [("x", "X"), ("2", None)]
    with pytest.raises(dsm.DasymetricError):
        dsm.targets_from_geojson({"type": "Point", "coordinates": [0, 0]})


def test_grid_is_10m_then_coarser():
    _, shape, res = dsm.grid_for((0, 0, 0.01, 0.01), 10**8)
    assert res == pytest.approx(dsm.NATIVE_DEG) and shape[0] == 112
    _, shape, _ = dsm.grid_for((0, 0, 1, 1), 1_000_000)
    assert shape[0] * shape[1] <= 1_000_000 * 1.01
    areas = dsm.row_areas_ha(from_origin(0, 60.5, 0.001, 0.001), 1)
    assert areas[0] == pytest.approx(111.32 * 111.32 * np.cos(np.radians(60.4995)) / 10_000, rel=1e-6)  # narrower by cos(lat)


@pytest.mark.parametrize("max_pixels", [10**8, 20_000])
def test_estimate_conserves_and_falls_back(tmp_path, max_pixels):
    src = dsm.LocalLulc(str(lulc_4326(tmp_path / "lulc.tif")))
    out = dsm.estimate(UNITS, [{"id": "N", "geojson": NORTH}, {"id": "S", "geojson": SOUTH}],
                       {"built_area": 1.0}, lambda b, mp: src.read(b, 2020, mp), max_pixels)
    n, s = out["targets"]
    # A's built area is all in the north; B has none: area share, half and half
    assert n["estimate"] == pytest.approx(1250, rel=0.01) and s["estimate"] == pytest.approx(250, rel=0.01)
    assert n["estimate"] + s["estimate"] == pytest.approx(1500, rel=1e-6)  # every unit's value is kept
    assert n["areal_estimate"] == pytest.approx(750, rel=0.01)
    methods = {(t["id"], u["geo_id"]): u["method"] for t in out["targets"] for u in t["units"]}
    assert methods[("N", "A")] == "dasymetric" and methods[("N", "B")] == "area"
    assert set(n["class_ha"]) == {"built_area", "trees", "water"} and set(s["class_ha"]) == {"crops", "trees", "water"}
    assert sum(n["class_ha"].values()) == pytest.approx(n["area_ha"], rel=0.01)
    assert out["lulc"][0]["source"] == "local" and out["lulc"][0]["year"] == 2020


def test_population_preset_and_partial_footprint(tmp_path):
    src = dsm.LocalLulc(str(lulc_4326(tmp_path / "lulc.tif")))
    _, w = dsm.resolve_weights("population")
    # the NW quarter of A holds all its built area: 1000 * built / (built + 0.05 crops), crops of the same area
    out = dsm.estimate(UNITS[:1], [{"id": "nw", "geojson": box(0, 0.01, 0.01, 0.02)}], w,
                       lambda b, mp: src.read(b, 2020, mp))
    assert out["targets"][0]["estimate"] == pytest.approx(1000 / 1.05, rel=0.01)
    # a footprint outside every unit gets nothing; units without a value are skipped
    out = dsm.estimate([{**UNITS[0], "value": None}, UNITS[1]], [{"id": "far", "geojson": box(5, 5, 6, 6)}], w,
                       lambda b, mp: src.read(b, 2020, mp))
    assert out["targets"][0]["estimate"] == 0 and out["targets"][0]["units"] == []


def test_reprojected_utm_source(tmp_path):
    # the same picture in UTM 31N at 10 m: built area in the north-west quarter of a 0.02 degree square
    from rasterio.warp import transform as warp
    xs, ys = warp("EPSG:4326", "EPSG:32631", [0.0, 0.02], [0.0, 0.02])
    x0, y1 = xs[0] - 50, ys[1] + 50
    w, h = int((xs[1] - xs[0] + 100) / 10), int((ys[1] - ys[0] + 100) / 10)
    grid = np.full((h, w), 5, dtype="uint8")
    cx, cy = warp("EPSG:4326", "EPSG:32631", [0.01], [0.01])
    col, row = int((cx[0] - x0) / 10), int((y1 - cy[0]) / 10)
    grid[:row, :col] = 7
    path = tmp_path / "utm.tif"
    with rasterio.open(path, "w", driver="GTiff", width=w, height=h, count=1, dtype="uint8", crs="EPSG:32631",
                       transform=from_origin(x0, y1, 10, 10), nodata=0) as dst:
        dst.write(grid, 1)
    src = dsm.LocalLulc(str(path))
    unit = [{"geo_id": "U", "value": 100.0, "geojson": box(0, 0, 0.02, 0.02)}]
    out = dsm.estimate(unit, [{"id": "nw", "geojson": box(0, 0.01, 0.01, 0.02)}], {"built_area": 1},
                       lambda b, mp: src.read(b, 2021, mp))
    t = out["targets"][0]
    assert t["estimate"] == pytest.approx(100, rel=0.03)
    assert t["area_ha"] == pytest.approx(111.32 * 110.57 / 100, rel=0.03)  # 0.01 x 0.01 deg ~ 123 ha


def test_local_source_nearest_year(tmp_path):
    (tmp_path / "2019").mkdir()
    (tmp_path / "2023").mkdir()
    lulc_4326(tmp_path / "2019" / "a.tif")
    lulc_4326(tmp_path / "2023" / "a.tif")
    src = dsm.LocalLulc(str(tmp_path / "{year}"))
    assert src.datasets((0, 0, 0.01, 0.01), 2020)[0] == 2019
    assert src.datasets((0, 0, 0.01, 0.01), 2022)[0] == 2023
    assert src.datasets((5, 5, 6, 6), 2023) == (2023, [])  # no tile there
    with pytest.raises(dsm.DasymetricError):
        dsm.LocalLulc(str(tmp_path / "none" / "{year}.tif")).datasets((0, 0, 1, 1), 2020)


def test_run_estimate_wiring(tmp_path, monkeypatch):
    # the service entry with the queries replaced: values at the deepest level, footprints from a layer
    from dix_ref import queries as q
    src = dsm.LocalLulc(str(lulc_4326(tmp_path / "lulc.tif")))
    monkeypatch.setattr(q, "reference_head", lambda r: {"ref_id": r, "aggre_function": "sum"})
    monkeypatch.setattr(q, "layer_footprints", lambda lay, ids=None: [{"id": "N", "name": "north", "geojson": json.dumps(NORTH)}])
    monkeypatch.setattr(q, "deepest_level", lambda r, g, y: 2)
    monkeypatch.setattr(q, "aggregate", lambda r, g, lv, y: {"units": [
        {"geo_id": "A", "value": 1000.0, "source": "direct"}, {"geo_id": "B", "value": None}]})
    monkeypatch.setattr(q, "units_intersecting", lambda g, lv, gj: [
        {k: u[k] for k in ("geo_id", "geo_name", "geojson")} for u in UNITS])
    out = dsm.run_estimate("pop", 2020, "XXX", lay_id="XXX_haz", weights={"built_area": 1}, source=src)
    assert out["level"] == 2 and out["total"] == pytest.approx(1000) and out["units_without_value"] == ["B"]
    assert out["lulc"]["years"] == [2020] and out["targets"][0]["name"] == "north" and out["notes"]
    with pytest.raises(dsm.DasymetricError):  # footprints are required
        dsm.run_estimate("pop", 2020, "XXX", source=src)
    monkeypatch.setattr(q, "reference_head", lambda r: {"ref_id": r, "aggre_function": "average"})
    with pytest.raises(dsm.DasymetricError, match="not a count"):
        dsm.run_estimate("rate", 2020, "XXX", lay_id="XXX_haz", source=src)
