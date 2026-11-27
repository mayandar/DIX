# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Dasymetric MCP server (read-only tools), served at :9005/mcp
# next to the REST API and also runnable over stdio.

from dix_common.app import make_mcp
from dix_common.db import run_sync
from dix_common.mcp_tools import reader

from dix_dsm import lulc
from dix_dsm import queries as q
from dix_dsm import spread as sp
from dix_dsm.config import INFO, settings

mcp = make_mcp(
    INFO,
    instructions=(
        "DIX Dasymetric: H3 hexagon layers built from Sentinel-2 land use / land cover. A value known per admin "
        "unit (geo_id from the Geography service: deaths from the Damages service, population from the Reference "
        "service...) is spread over the unit's hexagons in proportion to the layer's land cover weights "
        "(population -> built area, crops -> cropland). Use list_dasymetric_layers to find a layer_id, then "
        "distribute_values with [{geo_id, value}]. Results are compact JSON without hexagon polygons; a long "
        "list is cut with a `truncated` note."
    ),
)
tool = reader(mcp, settings)


@tool()
async def list_dasymetric_layers(reg_id: str | None = None) -> list[dict]:
    """Dasymetric layers (layer_id, name, H3 resolution, land cover weights, source and year) of a region,
    or of every region when reg_id is omitted."""
    rows = await run_sync(q.list_layers, reg_id)
    return [{k: r[k] for k in ("layer_id", "name", "reg_id", "h3_res", "preset", "weights", "cells", "source",
                               "lulc_year") if r.get(k) is not None} for r in rows]


@tool()
async def distribute_values(layer_id: str, values: list[dict], mode: str = "spread", top: int = 50) -> dict:
    """Spreads values per admin unit ([{geo_id, value}], any admin level) over a layer's H3 hexagons in
    proportion to land cover weight. mode "spread" for counts (hexagons add up to the input), "assign" for
    rates or indices (weight-averaged). Returns the totals, how each place was spread and the `top` hexagons
    by value (h3 id, value, hectares, places)."""
    try:
        out = await run_sync(sp.distribute, layer_id, values, mode, False, False, None)
    except (sp.DistributeError, LookupError) as e:
        return {"error": str(e)}
    feats = out.pop("features")
    out["top_cells"] = [f["properties"] for f in feats[:max(1, min(top, 500))]]
    if len(feats) > len(out["top_cells"]):
        out["truncated"] = f"{len(feats) - len(out['top_cells'])} more hexagons (raise top, max 500)"
    return out


@tool()
async def distribute_values_auto(reg_id: str, preset: str, values: list[dict], mode: str = "spread",
                                 max_res: int | None = None, top: int = 50) -> dict:
    """Like distribute_values, but by weight preset (population, built, crops, agriculture, land...): the H3
    resolution is chosen by the area the places cover - the finest (up to max_res) whose hexagons stay within
    the service's cap. `auto` in the answer says which resolution was used."""
    try:
        out = await run_sync(sp.distribute_auto, reg_id, preset, values, mode, max_res, None, False, False,
                             settings.dsm_max_cells)
    except (sp.DistributeError, LookupError) as e:
        return {"error": str(e)}
    feats = out.pop("features")
    out["top_cells"] = [f["properties"] for f in feats[:max(1, min(top, 500))]]
    if len(feats) > len(out["top_cells"]):
        out["truncated"] = f"{len(feats) - len(out['top_cells'])} more hexagons (raise top, max 500)"
    return out


@tool()
async def dasymetric_cell(layer_id: str, h3: str) -> dict:
    """One hexagon of a layer: center, area, and per admin unit the hectares of each land cover class and
    the weight that decides its share."""
    try:
        out = await run_sync(sp.cell_detail, layer_id, h3)
    except (sp.DistributeError, LookupError) as e:
        return {"error": str(e)}
    out.pop("geometry", None)
    return out


@tool()
async def dasymetric_presets() -> dict:
    """Land cover classes and the weight presets layers are built with."""
    return {"classes": lulc.CLASSES, "presets": lulc.PRESETS}
