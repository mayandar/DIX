# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Reference MCP server (read-only tools + resource), served
# at :9001/mcp next to the REST API and also runnable over stdio.


import json

from dix_common.app import make_mcp
from dix_common.db import run_sync
from dix_common.mcp_tools import reader, without

from dix_ref import dasymetric as dsm
from dix_ref import queries as q
from dix_ref.config import INFO, settings

mcp = make_mcp(
    INFO,
    instructions=(
        "DIX Reference: datasets such as population, GDP, exchange rates or vulnerability indices, with values "
        "per admin unit (geo_id from the Geography service) and year. Use list_references to find a ref_id, "
        "get_reference_value for one place and year (falls back to ancestors and nearest year), and "
        "aggregate_reference for one value per unit at an admin level. Results are compact JSON; a field with "
        "no value is left out, and a long list is cut with a `truncated` note (narrow the filters or page "
        "with limit / offset). dasymetric_estimate spreads a count over footprints (basins, hazard event "
        "footprints, any polygon) with Sentinel-2 land cover."
    ),
)
tool = reader(mcp, settings)


def _light(ref: dict | None) -> dict | None:
    """A reference without a bulky source record (some ext_reference hold whole API answers)."""
    if ref and len(json.dumps(ref.get("ext_reference"), default=str)) > 2000:
        ref = {**ref, "ext_reference": "(left out: too long; the REST API /ref/v1/references/{id} has it)"}
    return ref


@tool()
async def list_references(reg_id: str | None = None, reftype: str | None = None, lang: str | None = None) -> list[dict]:
    """Reference datasets available for a region (default region if omitted); filter by reftype
    (economic, geographic, vulnerability, exposure). describe_reference gives citation, source and coverage.
    lang (es, ...) gives the names in that language."""
    rows = await run_sync(q.list_references, reg_id or settings.default_reg_id, reftype)
    return q.translate_refs(without(rows, "ext_reference", "options", "citation", "status", "regions"), lang)


@tool()
async def references_with_data(
    reg_id: str | None = None, geo_ids: list[str] | None = None, year_from: int | None = None, year_to: int | None = None,
    lang: str | None = None,
) -> dict:
    """References that hold values in a region, with their coverage there (years, admin levels, count);
    optionally only values describing the given places (geo_ids) and overlapping year_from..year_to.
    lang (es, ...) gives the names in that language."""
    return q.translate_refs(await run_sync(q.region_references, reg_id or settings.default_reg_id, geo_ids or None,
                                           year_from, year_to), lang)


@tool()
async def describe_reference(ref_id: str, reg_id: str | None = None, lang: str | None = None) -> dict | None:
    """Metadata and coverage (years, admin levels, item count) of one reference (name in lang)."""
    return q.translate_refs(_light(await run_sync(q.get_reference, ref_id, reg_id or settings.default_reg_id)), lang)


@tool()
async def get_reference_value(ref_id: str, geo_id: str, year: int) -> dict | None:
    """Best-fit value for a place and year: the place or nearest ancestor with data, covering or nearest year."""
    return await run_sync(q.value_best_fit, ref_id, geo_id, year)


@tool()
async def get_reference_values(
    ref_id: str, reg_id: str | None = None, year: int | None = None, level: int | None = None,
    geo_id: str | None = None, limit: int = 200
) -> list[dict]:
    """Stored values of a reference, optionally for one year, one admin level and one place (geo_id):
    ordered by year and place, `limit` rows at most."""
    return await run_sync(q.items, ref_id, reg_id or settings.default_reg_id, year, geo_id, level, min(limit, 5000))


@tool()
async def aggregate_reference(ref_id: str, year: int, level: int = 1, reg_id: str | None = None,
                              within_geo_id: str | None = None, limit: int = 200, offset: int = 0) -> dict:
    """One value per admin unit at a level (direct, aggregated from children, or copied from the parent),
    ordered by name. within_geo_id keeps the units of one place (e.g. a department's municipalities);
    `total_units` says how many there are, limit / offset page through them."""
    out = await run_sync(q.aggregate, ref_id, reg_id or settings.default_reg_id, level, year)
    units = [u for u in out["units"] if not within_geo_id or u["geo_id"].startswith(within_geo_id)]
    return {**out, "total_units": len(units), "units": units[max(offset, 0):max(offset, 0) + max(min(limit, 5000), 0)]}


@tool()
async def get_reference_periods(ref_id: str, geo_id: str, date_from: str | None = None,
                                date_to: str | None = None) -> dict:
    """Values of a sub-yearly reference (e.g. chirps_precip_pentad, rainfall in mm per pentad) for one place
    between two ISO dates: its own, else its units' area-weighted average."""
    return await run_sync(q.periods, ref_id, geo_id, date_from, date_to)


@tool()
async def top_reference_values(
    ref_id: str, reg_id: str | None = None, limit: int = 20, lowest: bool = False
) -> list[dict]:
    """Highest (or, with lowest=True, lowest) values of a reference across every year and admin level."""
    return await run_sync(q.top_values, ref_id, reg_id or settings.default_reg_id, min(limit, 500), lowest)


@tool()
async def dasymetric_estimate(
    ref_id: str, year: int, lay_id: str | None = None, geo_ids: list[str] | None = None, geojson: dict | None = None,
    weights: str | dict | None = "population", level: int | None = None, reg_id: str | None = None,
    lulc_year: int | None = None,
) -> dict:
    """How much of a count (people, houses, crop production...: a reference with aggre_function sum) lies inside
    footprints - the features of a geo layer (lay_id such as COL_haz, optionally geo_ids) or a WGS84 GeoJSON
    polygon. Each admin unit's value is spread over its Sentinel-2 10 m land cover by class weight: weights is a
    preset (population, built, crops, agriculture, livestock, forest, land) or {class: weight} with classes
    water, trees, flooded_vegetation, crops, built_area, bare_ground, snow_ice, rangeland. Returns per footprint
    the estimate, the plain areal estimate, hectares per class and each unit's share."""
    try:
        out = await run_sync(dsm.run_estimate, ref_id, year, reg_id or settings.default_reg_id, lay_id=lay_id,
                             geo_ids=geo_ids, geojson=geojson, weights=weights, level=level, lulc_year=lulc_year,
                             max_targets=50)
    except (dsm.DasymetricError, LookupError) as e:
        return {"error": str(e)}
    return out


@mcp.resource("reference://{ref_id}", name="reference", mime_type="application/json")
async def reference_resource(ref_id: str) -> dict | None:
    """A reference dataset's metadata and coverage."""
    return await run_sync(q.get_reference, ref_id, settings.default_reg_id)
