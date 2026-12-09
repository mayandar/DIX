# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Unit tests of the Dasymetric service (dix_dsm): H3 grid build on a
# synthetic land cover GeoTIFF (no network, no database), weights and the SQL
# weight expression. The distribution itself runs in Rust (api/dsm).

import numpy as np
import pytest
import rasterio
from dix_dsm import grid, lulc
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
