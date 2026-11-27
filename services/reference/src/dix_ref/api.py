# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Reference REST API (/ref/v1) - datasets, values by place
# and year, best-fit lookup, aggregation by admin level, map GeoJSON, top
# values, and the write endpoints (reference create/edit/delete, bulk
# values, the CSV import wizard) that require the ref:write scope and
# validate every geo_id against Geography; dasymetric estimates over
# footprints with Sentinel-2 land cover (read-only, POST for the body).

import datetime
import json
from typing import Literal

from dix_common.auth import require_scope
from dix_common.db import fetch_all
from fastapi import APIRouter, Body, Depends, HTTPException, Query
from psycopg import errors as pg_errors
from pydantic import BaseModel, Field

from dix_ref import csv_import as ci
from dix_ref import dasymetric as dsm
from dix_ref import queries as q
from dix_ref.config import settings

LANG_DOC = "Language of reference names (es, ...; migration 017); default: the stored name"
router = APIRouter(tags=["reference"])
write = [Depends(require_scope("ref:write"))]


def _reg(reg_id: str | None) -> str:
    return reg_id or settings.default_reg_id


@router.get("/meta")
def meta():
    """Vocabularies, default region and the regions with admin levels - for forms and the /ref/ui module."""
    return {
        "default_reg_id": settings.default_reg_id,
        "reftypes": q.REFTYPES,
        "metrics": q.METRICS,
        "aggre_functions": q.AGGRE_FUNCTIONS,
        "disagg_functions": q.DISAGG_FUNCTIONS,
        "regions": q.regions(),
    }


@router.get("/references")
def list_references(reg_id: str | None = None, reftype: str | None = None,
                    lang: str | None = Query(None, description=LANG_DOC)):
    return q.translate_refs(q.list_references(_reg(reg_id), reftype), lang)


@router.get("/regions/{reg_id}/references")
def region_references(
    reg_id: str,
    geo_ids: str | None = Query(None, description="Comma separated geo_ids: only values describing these places "
                                "(at them, rolled up from below, or copied down from an ancestor)"),
    year_from: int | None = Query(None, description="Only values whose years overlap year_from..year_to"),
    year_to: int | None = None,
    lang: str | None = Query(None, description=LANG_DOC),
):
    """References with values in the region (coverage there: years, admin levels, value count) and the
    region's country geo_id - the list behind the dashboard's second (reference) variable, matched to the
    damages query's geography and period."""
    if year_from is not None and year_to is not None and year_from > year_to:
        raise HTTPException(400, "year_from is after year_to")
    ids = [g.strip() for g in geo_ids.split(",") if g.strip()] if geo_ids else None
    return q.translate_refs(q.region_references(reg_id, ids, year_from, year_to), lang)


@router.get("/references/{ref_id}")
def get_reference(ref_id: str, reg_id: str | None = None, lang: str | None = Query(None, description=LANG_DOC)):
    row = q.get_reference(ref_id, _reg(reg_id))
    if not row:
        raise HTTPException(404, f"Reference '{ref_id}' not found")
    return q.translate_refs(row, lang)


@router.get("/references/{ref_id}/items")
def items(
    ref_id: str,
    reg_id: str | None = None,
    year: int | None = None,
    geo_id: str | None = None,
    level: int | None = Query(None, ge=0, le=6),
    limit: int = Query(10000, le=200000),
):
    return q.items(ref_id, _reg(reg_id), year, geo_id, level, limit)


@router.get("/references/{ref_id}/top")
def top_values(
    ref_id: str,
    reg_id: str | None = None,
    limit: int = Query(20, ge=1, le=1000),
    order: Literal["desc", "asc"] = "desc",
):
    """Highest (or lowest) values across every year and level (DIX_4's top 20 table)."""
    return q.top_values(ref_id, _reg(reg_id), limit, order == "asc")


@router.get("/references/{ref_id}/series")
def series(ref_id: str, geo_id: str):
    """One place's values by year: its own, aggregated from its children, or its parent's (per the reference)."""
    return q.series(ref_id, geo_id)


@router.get("/references/{ref_id}/periods")
def periods(ref_id: str, geo_id: str, date_from: datetime.date | None = None, date_to: datetime.date | None = None):
    """One place's values per period (pentads... in ref_series): its own, else its units' combined
    (area-weighted average or sum, per the reference's aggre_function)."""
    return q.periods(ref_id, geo_id, date_from, date_to)


@router.get("/references/{ref_id}/value")
def best_fit_value(ref_id: str, geo_id: str, year: int):
    """DIX_4 best fit: the geography or its nearest ancestor with data, the covering or nearest year."""
    row = q.value_best_fit(ref_id, geo_id, year)
    if not row:
        raise HTTPException(404, f"No data for '{ref_id}' at '{geo_id}' or its ancestors")
    return row


@router.get("/references/{ref_id}/aggregate")
def aggregate(ref_id: str, year: int, level: int = Query(1, ge=0, le=6), reg_id: str | None = None):
    return q.aggregate(ref_id, _reg(reg_id), level, year)


@router.get("/references/{ref_id}/map")
def reference_map(
    ref_id: str,
    year: int,
    level: int = Query(1, ge=0, le=6),
    reg_id: str | None = None,
    simplify: float = Query(0.005, ge=0, le=1),
):
    """GeoJSON of aggregated values at one admin level - for the visualization module and MCP clients."""
    agg = q.aggregate(ref_id, _reg(reg_id), level, year)
    ids = [u["geo_id"] for u in agg["units"]]
    by_id = {u["geo_id"]: u for u in agg["units"]}
    geoms = fetch_all(
        "SELECT guuid, ST_AsGeoJSON(ST_SimplifyPreserveTopology(geom, %s), 6) AS g "
        "FROM geo.layer_data WHERE guuid = ANY(%s) AND geom IS NOT NULL",
        (simplify, ids),
    )
    values = [u["value"] for u in agg["units"] if u["value"] is not None]
    return {
        "type": "FeatureCollection",
        "meta": {k: v for k, v in agg.items() if k != "units"}
        | {"min": min(values) if values else None, "max": max(values) if values else None},
        "features": [
            {"type": "Feature", "id": g["guuid"], "geometry": json.loads(g["g"]), "properties": by_id[g["guuid"]]}
            for g in geoms
        ],
    }


# ---------------------------------------------------------------- dasymetric

class DasymetricIn(BaseModel):
    year: int = Field(description="Year of the reference values")
    reg_id: str | None = None
    lay_id: str | None = Field(None, description="Geo layer whose features are the footprints (e.g. COL_haz, basins)")
    geo_ids: list[str] | None = Field(None, description="Features of lay_id (default: all, up to 200)")
    geojson: dict | None = Field(None, description="Footprints as a WGS84 Polygon/MultiPolygon, Feature or FeatureCollection")
    weights: str | dict[str, float] | None = Field(
        "population", description="Preset (GET /dasymetric/presets) or {land cover class: weight}")
    level: int | None = Field(None, ge=0, le=6, description="Admin level of the values (default: deepest with values)")
    lulc_year: int | None = Field(None, description="Land cover year (default: the reference year, else the nearest)")
    max_pixels: int | None = Field(None, ge=10_000, le=100_000_000, description="Land cover pixels read per admin unit")


@router.get("/dasymetric/presets")
def dasymetric_presets():
    """Land cover classes (Esri Sentinel-2 10 m, io-lulc-annual-v02) and the weight presets."""
    return {"classes": dsm.CLASSES, "presets": dsm.PRESETS, "source": dsm.default_source().name}


@router.post("/references/{ref_id}/dasymetric")
def dasymetric(ref_id: str, body: DasymetricIn):
    """Dasymetric estimate of a count (aggre_function sum) over footprints: each admin unit's value is spread
    over its land cover pixels by class weight and summed inside each footprint; the areal-weighting estimate
    comes along for comparison. Read-only."""
    try:
        return dsm.run_estimate(ref_id, body.year, _reg(body.reg_id), lay_id=body.lay_id, geo_ids=body.geo_ids,
                                geojson=body.geojson, weights=body.weights, level=body.level,
                                lulc_year=body.lulc_year, max_pixels=body.max_pixels)
    except LookupError as e:
        raise HTTPException(404, str(e)) from None
    except dsm.DasymetricError as e:
        raise HTTPException(400, str(e)) from None


# ---------------------------------------------------------------- writes

FunctionName = Literal["none", "sum", "average", "min", "max", "first", "last"]


class ReferenceIn(BaseModel):
    name: str = Field(min_length=1)
    description: str | None = None
    reftype: Literal["economic", "geographic", "vulnerability", "exposure"] | None = None
    metric: Literal["number", "rate", "percentage", "monetary"] | None = None
    citation: str | None = None
    status: str | None = None
    aggre_function: FunctionName | None = Field(None, description="How children combine into a parent; none = no rollup")
    disagg_function: Literal["none", "equal"] | None = Field(None, description="equal = children take the parent's value")
    update_frequency: str | None = None
    parent_id: str | None = None
    regions: list[str] | None = Field(None, description="Region ids; empty or null = every region")


class NewReferenceIn(ReferenceIn):
    ref_id: str | None = Field(None, pattern=r"^[A-Za-z0-9_.-]{1,60}$", description="Default: derived from the name")


class ItemIn(BaseModel):
    geo_id: str
    year_ini: int
    year_end: int | None = None
    months: str | None = None
    value: float | None


@router.post("/references", dependencies=write, status_code=201)
def create_reference(body: NewReferenceIn):
    ref_id = body.ref_id or q.new_ref_id(body.name)
    if q.get_reference(ref_id):
        raise HTTPException(409, f"Reference '{ref_id}' already exists")
    return q.upsert_reference(ref_id, body.model_dump(exclude={"ref_id"}, exclude_unset=True))


@router.put("/references/{ref_id}", dependencies=write)
def put_reference(ref_id: str, body: ReferenceIn):
    return q.upsert_reference(ref_id, body.model_dump(exclude_unset=True))


@router.delete("/references/{ref_id}", dependencies=write)
def delete_reference(ref_id: str):
    """Deletes a reference and all its values; 409 while a child reference or a Reports scenario uses it."""
    if not q.get_reference(ref_id):
        raise HTTPException(404, f"Reference '{ref_id}' not found")
    try:
        return {"deleted": ref_id, "items_deleted": q.delete_reference(ref_id)}
    except pg_errors.ForeignKeyViolation as e:
        raise HTTPException(409, f"Reference '{ref_id}' is still used by {e.diag.table_name}") from None


@router.put("/references/{ref_id}/items", dependencies=write)
def put_items(
    ref_id: str,
    rows: list[ItemIn] = Body(...),
    years: str | None = Query(None, description="Comma-separated years to replace; default replaces all"),
):
    if not q.get_reference(ref_id):
        raise HTTPException(404, f"Reference '{ref_id}' not found")
    data = [r.model_dump() for r in rows]
    unknown = q.unknown_geo_ids([r["geo_id"] for r in data])
    if unknown:
        raise HTTPException(400, {"error": "unknown geo_id values (not in Geography)", "geo_ids": unknown[:50]})
    year_list = [int(y) for y in years.split(",")] if years else None
    return {"ref_id": ref_id, "written": q.replace_items(ref_id, data, year_list)}


# ------------------------------------------------------- CSV import wizard
#
# (1) preview: columns, sample rows, suggested mapping; (2) resolve-geography:
# candidates for each distinct place value within the region; (3) import with
# the mapping and the reviewed geo_map (dry_run first shows what would change).
# The CSV travels as text in the JSON body, read client-side with the File API.

class CsvIn(BaseModel):
    csv_text: str = Field(min_length=1)


class MappingIn(CsvIn):
    reg_id: str | None = None
    geo_column: str
    parent_column: str | None = Field(None, description="Optional column naming each place's parent (e.g. department)")
    level: int | None = Field(None, ge=0, le=6, description="Admin level of the places, if known")
    parent_level: int | None = Field(None, ge=0, le=6)
    year_column: str | None = None
    year_end_column: str | None = None
    value_column: str | None = None
    months_column: str | None = None
    year_columns: list[str] | None = Field(None, description="Wide CSV: the year columns holding values")
    decimal: Literal["auto", ".", ","] = "auto"

    def mapping(self) -> ci.Mapping:
        return ci.Mapping(
            geo_column=self.geo_column, year_column=self.year_column, value_column=self.value_column,
            year_end_column=self.year_end_column, months_column=self.months_column,
            year_columns=self.year_columns, parent_column=self.parent_column, decimal=self.decimal,
        )


class ImportIn(MappingIn):
    geo_map: dict[str, str] = Field(description="resolve-geography key -> geo_id; places left out are skipped")
    mode: Literal["merge", "replace_all"] = Field(
        "merge",
        description="merge replaces existing values with the same place and years; replace_all clears the reference first",
    )
    dry_run: bool = False


@router.post("/import/preview", dependencies=write)
def import_preview(body: CsvIn):
    """Columns, row count, the first rows and a suggested mapping (long or wide layout)."""
    columns, rows = ci.parse_csv_text(body.csv_text)
    if not columns:
        raise HTTPException(400, "Could not find a header row in this CSV")
    return {"columns": columns, "row_count": len(rows), "sample_rows": rows[:10],
            "suggested": ci.suggest_mapping(columns)}


@router.post("/import/resolve-geography", dependencies=write)
def import_resolve_geography(body: MappingIn):
    """Candidate admin units for each distinct place value (or parent + place pair), with a status."""
    columns, rows = ci.parse_csv_text(body.csv_text)
    for c in (body.geo_column, body.parent_column):
        if c and c not in columns:
            raise HTTPException(400, f"Column '{c}' not found in CSV")
    matcher = ci.GeoMatcher(q.region_units(_reg(body.reg_id)))
    resolved = ci.resolve(rows, body.geo_column, matcher, body.level, body.parent_column, body.parent_level)
    counts = {s: sum(r["status"] == s for r in resolved) for s in ("matched", "ambiguous", "unmatched")}
    return {"reg_id": _reg(body.reg_id), "counts": counts, "resolved": resolved}


@router.get("/import/geography-search")
def import_geography_search(
    text: str = Query(..., alias="q", min_length=1),
    reg_id: str | None = None,
    level: int | None = Query(None, ge=0, le=6),
    limit: int = Query(20, ge=1, le=100),
):
    """Manual search for the wizard's review step: geo_id, code, ISO code or name (accents ignored) in a region."""
    return ci.GeoMatcher(q.region_units(_reg(reg_id))).match(text, level, limit=limit)


@router.post("/references/{ref_id}/import", dependencies=write)
def import_reference_csv(ref_id: str, body: ImportIn):
    """
    Writes the CSV's values: rows whose place is not in geo_map, or whose
    year or value cannot be read, are skipped and reported (not fatal).
    """
    if not q.get_reference(ref_id):
        raise HTTPException(404, f"Reference '{ref_id}' not found")
    columns, rows = ci.parse_csv_text(body.csv_text)
    try:
        ci.check_mapping(columns, body.mapping())
    except ValueError as e:
        raise HTTPException(400, str(e)) from None
    reg_id = _reg(body.reg_id)
    region_ids = {u["geo_id"] for u in q.region_units(reg_id)}
    foreign = sorted({g for g in body.geo_map.values() if g not in region_ids})
    if foreign:
        raise HTTPException(400, {"error": f"geo_map has geo_ids outside the {reg_id} admin units", "geo_ids": foreign[:50]})
    items_, issues, skipped = ci.build_items(rows, body.mapping(), body.geo_map)
    if items_:
        result = q.merge_items(ref_id, items_, body.mode, body.dry_run)
    else:
        result = {"imported": 0, "replaced": 0, "dry_run": body.dry_run}
    years = sorted({i["year_ini"] for i in items_})
    return result | {
        "ref_id": ref_id, "rows": len(rows), "skipped": skipped, "issues": issues,
        "places": len({i["geo_id"] for i in items_}), "years": [years[0], years[-1]] if years else None,
    }
