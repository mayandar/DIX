# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Geography REST API (/geo/v1) - regions, admin levels,
# layers, geography units (children, ancestors, search, point lookup),
# GeoJSON features, units meeting a shape and the admin tree; writes (geo:write) for regions,
# admin units by level and their geometries - used by the ETL (dix-etl).


from dix_common.auth import require_scope
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from dix_geo import queries as q
from dix_geo.config import settings

router = APIRouter(tags=["geography"])
write = [Depends(require_scope("geo:write"))]


def _reg(reg_id: str | None) -> str:
    return reg_id or settings.default_reg_id


@router.get("/regions")
def list_regions(all: bool = Query(False, description="Include regions with no layers loaded")):
    return q.list_regions(only_with_layers=not all)


@router.get("/regions/{reg_id}")
def get_region(reg_id: str):
    row = q.get_region(reg_id)
    if not row:
        raise HTTPException(404, f"Region '{reg_id}' not found")
    return row


@router.get("/regions/{reg_id}/levels")
def region_levels(reg_id: str):
    return q.region_levels(reg_id)


@router.get("/regions/{reg_id}/layers")
def region_layers(reg_id: str, laytype: str | None = Query(None, description="admin | hazevents | basins ...")):
    return q.list_layers(reg_id, laytype)


@router.get("/regions/{reg_id}/levels/{level}/units")
def level_units(reg_id: str, level: int):
    return q.units_at_level(reg_id, level)


@router.get("/regions/{reg_id}/tree")
def region_tree(reg_id: str, max_level: int = Query(2, ge=0, le=6)):
    return q.tree(reg_id, max_level)


@router.get("/geography/search")
def search(
    q_: str = Query(..., alias="q", min_length=1, description="Admin code, ISO code (exact) or name (partial)"),
    reg_id: str | None = None,
    level: int | None = None,
    limit: int = Query(20, le=200),
):
    return q.search(q_, _reg(reg_id), level, limit)


@router.get("/geography/locate")
def locate(lon: float, lat: float, reg_id: str | None = None):
    return q.locate_point(lon, lat, reg_id)


@router.get("/geography/features")
def features(
    geo_ids: str | None = Query(None, description="Comma-separated geo ids"),
    lay_id: str | None = Query(None, description="A whole layer, e.g. COL_lev1"),
    simplify: float = Query(0.0, ge=0, le=1, description="Simplification tolerance in degrees"),
    limit: int = Query(5000, le=20000),
):
    ids = [x.strip() for x in geo_ids.split(",") if x.strip()] if geo_ids else None
    if not ids and not lay_id:
        raise HTTPException(400, "Pass geo_ids or lay_id")
    return q.features(ids, lay_id, simplify, limit)


class ShapeIn(BaseModel):
    geometry: dict = Field(description="GeoJSON geometry (EPSG:4326), e.g. a shape drawn on the map")
    lay_id: str = Field(min_length=1, description="The layer whose units are matched, e.g. COL_lev2")


@router.post("/geography/intersecting")
def intersecting(body: ShapeIn, limit: int = Query(5000, le=20000)):
    """Units of a layer that a shape covers even partly (a shared border alone does not count). A read."""
    try:
        return q.intersecting(body.geometry, body.lay_id, limit)
    except Exception as e:  # invalid GeoJSON is reported, not a 500
        if type(e).__module__.startswith("psycopg"):
            raise HTTPException(400, f"invalid geometry: {str(e).splitlines()[0]}") from None
        raise


@router.get("/geography/{geo_id}")
def get_geography(geo_id: str):
    row = q.get_geography(geo_id)
    if not row:
        raise HTTPException(404, f"Geography '{geo_id}' not found")
    return row


@router.get("/geography/{geo_id}/children")
def children(geo_id: str):
    return q.children(geo_id)


@router.get("/geography/{geo_id}/ancestors")
def ancestors(geo_id: str):
    return q.ancestors(geo_id)


# ----------------------------------------------------------------- writes

class RegionIn(BaseModel):
    name: str | None = None
    description: str | None = None
    lang: str | None = Field(None, max_length=8)
    sources: str | None = None
    tags: str | None = None


class UnitIn(BaseModel):
    code: str = Field(min_length=1, description="The source's code, unique within the level")
    name: str = Field(min_length=1)
    label: str | None = None
    parent_code: str | None = Field(None, description="Code of the parent in the level above; level 1 defaults to the country")
    iso_code: str | None = None
    gid: str | None = None


class LevelUnitsIn(BaseModel):
    label: str | None = Field(None, description="Layer label, e.g. Department")
    units: list[UnitIn]


class GeometriesIn(BaseModel):
    geometries: dict[str, dict] = Field(description="code -> GeoJSON geometry (EPSG:4326)")


@router.put("/regions/{reg_id}", dependencies=write)
def put_region(reg_id: str, body: RegionIn):
    """Creates or updates a region (fields left out keep their value)."""
    return q.upsert_region(reg_id, body.model_dump(exclude_unset=True))


@router.put("/regions/{reg_id}/levels/{level}/units", dependencies=write)
def put_level_units(reg_id: str, level: int, body: LevelUnitsIn):
    """Adds or updates admin units of one level; Geography assigns the guuid (parent + 5 digits)."""
    if not 0 <= level <= 6:
        raise HTTPException(400, "level must be 0..6")
    if not q.get_region(reg_id):
        raise HTTPException(404, f"Region '{reg_id}' not found - PUT /regions/{reg_id} first")
    if level == 0 and len(body.units) != 1:
        raise HTTPException(400, "level 0 takes exactly one unit (the country)")
    try:
        return q.put_level_units(reg_id, level, [u.model_dump() for u in body.units], body.label)
    except ValueError as e:
        raise HTTPException(400, str(e)) from None


class HazEventIn(BaseModel):
    event_id: str = Field(description="Damages event id, e.g. gdacs:EQ:1358924")
    type: str | None = Field(None, description="Source type code (EQ, TC, FL, VO, DR, WF)")
    name: str | None = None
    alert: str | None = Field(None, description="Alert level (Green, Orange, Red)")
    description: str | None = None
    iso3: str | None = None
    geometry: dict = Field(description="GeoJSON footprint (EPSG:4326)")


class HazEventsIn(BaseModel):
    source: str = "GDACS"
    features: list[HazEventIn]


@router.put("/regions/{reg_id}/hazevents", dependencies=write)
def put_hazevents(reg_id: str, body: HazEventsIn):
    """Hazard event footprints of a region (its <REG>_haz layer), upserted by event."""
    if not q.get_region(reg_id):
        raise HTTPException(404, f"Region '{reg_id}' not found")
    try:
        return q.put_hazevents(reg_id, body.source, [f.model_dump() for f in body.features])
    except Exception as e:  # invalid GeoJSON is reported, not a 500
        if type(e).__module__.startswith("psycopg"):
            raise HTTPException(400, f"invalid geometry: {str(e).splitlines()[0]}") from None
        raise


@router.put("/regions/{reg_id}/levels/{level}/geometries", dependencies=write)
def put_level_geometries(reg_id: str, level: int, body: GeometriesIn):
    """Sets geometries of admin units by code (GeoJSON in EPSG:4326, stored as 2D multi-geometries)."""
    try:
        return q.put_level_geometries(reg_id, level, body.geometries)
    except Exception as e:  # invalid GeoJSON is reported, not a 500
        if type(e).__module__.startswith("psycopg"):
            raise HTTPException(400, f"invalid geometry: {str(e).splitlines()[0]}") from None
        raise
