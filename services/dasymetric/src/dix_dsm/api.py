# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Dasymetric REST API (/dsm/v1) - land cover classes and weight
# presets, sources, H3 grids and layers; distribution of values known per
# admin unit over a layer's hexagons, or over a preset's layer whose
# resolution fits the area to cover (POST for the body, read scope); a
# layer's own weights as hexagons and one hexagon's detail. Layer create /
# delete need dsm:write; grids are built with the dix-dsm-build command.

from typing import Literal

from dix_common.auth import require_scope
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from dix_dsm import lulc
from dix_dsm import queries as q
from dix_dsm import spread as sp
from dix_dsm.config import settings

router = APIRouter(tags=["dasymetric"])
write = [Depends(require_scope("dsm:write"))]


def _errors(fn, *args, **kwargs):
    try:
        return fn(*args, **kwargs)
    except LookupError as e:
        raise HTTPException(404, str(e)) from None
    except (sp.DistributeError, lulc.LulcError) as e:
        raise HTTPException(400, str(e)) from None


@router.get("/meta")
def meta():
    """Land cover classes, the class schemes of the rasters and the weight presets."""
    return {"default_reg_id": settings.default_reg_id, "classes": lulc.CLASSES, "schemes": lulc.SCHEMES,
            "presets": lulc.PRESETS, "modes": sp.MODES, "max_cells": settings.dsm_max_cells}


@router.get("/sources")
def sources():
    """Land cover rasters the grids were built from."""
    return q.list_sources()


@router.get("/grids")
def grids(reg_id: str | None = None):
    """H3 grids (hexagon x admin unit land cover) per region and resolution."""
    return q.list_grids(reg_id)


@router.get("/layers")
def layers(reg_id: str | None = Query(None, description="Only this region's layers (default: all)")):
    """Dasymetric layers: a grid with a weight per land cover class (the dashboard's thematic map lists them)."""
    return q.list_layers(reg_id)


@router.get("/layers/{layer_id}")
def layer(layer_id: str):
    return _errors(sp.layer_or_raise, layer_id)


class DistributeIn(BaseModel):
    values: list[dict] = Field(description="[{geo_id, value}]: values per admin unit, any level")
    mode: Literal["spread", "assign"] = Field(
        "spread", description="spread: counts divided among hexagons (they add up to the input); "
                              "assign: each hexagon gets the weight-averaged value (rates, indices)")
    geometry: bool = Field(True, description="Hexagon polygons in the answer")
    zeros: bool = Field(False, description="Also the hexagons that get nothing")


@router.post("/layers/{layer_id}/distribute")
def distribute(layer_id: str, body: DistributeIn):
    """Spreads values known per admin unit over the layer's hexagons, in proportion to each piece's land
    cover weight (area share when a unit has no weighted land). GeoJSON FeatureCollection plus a summary."""
    return _errors(sp.distribute, layer_id, body.values, body.mode, body.geometry, body.zeros,
                   settings.dsm_max_cells)


class AutoDistributeIn(DistributeIn):
    preset: str = Field(description="Weight preset (GET /meta): its layers of the region, one per H3 resolution")
    max_res: int | None = Field(None, ge=0, le=15, description="Finest H3 resolution allowed (default: any)")
    min_res: int | None = Field(None, ge=0, le=15, description="Coarsest H3 resolution allowed (default: any)")


@router.post("/regions/{reg_id}/distribute")
def distribute_auto(reg_id: str, body: AutoDistributeIn):
    """Like /layers/{id}/distribute, with the resolution chosen by the area to cover: among the preset's
    layers of the region (up to max_res), the finest whose hexagons under the places stay within the cap
    (DSM_MAX_CELLS). The answer's `auto` says which resolution and the cells counted per resolution tried."""
    return _errors(sp.distribute_auto, reg_id, body.preset, body.values, body.mode, body.max_res, body.min_res,
                   body.geometry, body.zeros, settings.dsm_max_cells)


@router.get("/layers/{layer_id}/cells")
def layer_cells(layer_id: str, geo_id: str | None = Query(None, description="Only the hexagons under this unit"),
                geometry: bool = True):
    """The layer's own weights as hexagons (weighted hectares, share, hectares per class)."""
    return _errors(sp.layer_map, layer_id, geo_id, geometry, settings.dsm_max_cells)


@router.get("/layers/{layer_id}/cells/{h3}")
def cell(layer_id: str, h3: str):
    """One hexagon: its pieces per admin unit with hectares per class and weight."""
    return _errors(sp.cell_detail, layer_id, h3)


class LayerIn(BaseModel):
    layer_id: str = Field(pattern=r"^[A-Za-z0-9_.-]{1,64}$")
    grid_id: str
    name: str = Field(min_length=1, max_length=200)
    description: str | None = None
    weights: str | dict[str, float] = Field(description="Preset (GET /meta) or {class: weight}")


@router.post("/layers", dependencies=write, status_code=201)
def create_layer(body: LayerIn):
    """A new layer over an existing grid with a preset or custom weights (no raster work)."""
    if not q.get_grid(body.grid_id):
        raise HTTPException(404, f"grid {body.grid_id} not found")
    preset, w = _errors(lulc.resolve_weights, body.weights)
    return q.upsert_layer(body.layer_id, body.grid_id, body.name, body.description, preset, w)


@router.delete("/layers/{layer_id}", dependencies=write, status_code=204)
def delete_layer(layer_id: str):
    if not q.delete_layer(layer_id):
        raise HTTPException(404, f"dasymetric layer {layer_id} not found")
