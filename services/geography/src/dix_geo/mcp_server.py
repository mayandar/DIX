# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Geography MCP server (tools + resources), served at
# :9004/mcp next to the REST API and also runnable over stdio.


from dix_common.app import make_mcp
from dix_common.db import run_sync
from dix_common.mcp_tools import reader, without

from dix_geo import queries as q
from dix_geo.config import INFO, settings

mcp = make_mcp(
    INFO,
    instructions=(
        "DIX Geography: regions (reg_id, e.g. COL), admin levels (0 = country, 1 = first level, ...) and "
        "admin units identified by geo_id (guuid). A geo_id is its parent's geo_id plus 5 characters. "
        "Use search_geography to turn a place name or code into a geo_id. Results are compact JSON; a field "
        "with no value is left out, and a long list is cut with a `truncated` note."
    ),
)
tool = reader(mcp, settings)

# In lists of units the id, level, code and names are enough; get_geography gives the rest.
_LIST_EXTRA = ("lay_id", "laytype_id", "label", "display_name", "iso_code")


@tool()
async def list_regions() -> list[dict]:
    """Regions that have geography loaded (region_id, name, lang)."""
    return await run_sync(q.list_regions, True)


@tool()
async def get_region_levels(reg_id: str) -> list[dict]:
    """Admin levels of a region (level, lay_id, label, number of units)."""
    return await run_sync(q.region_levels, reg_id)


@tool()
async def search_geography(query: str, reg_id: str | None = None, level: int | None = None, limit: int = 10) -> list[dict]:
    """Find admin units by code, ISO code or (partial) name. Defaults to the configured region."""
    rows = await run_sync(q.search, query, reg_id or settings.default_reg_id, level, min(limit, 100))
    return without(rows, *_LIST_EXTRA, "match_rank")


@tool()
async def get_geography(geo_id: str) -> dict | None:
    """One admin unit: names, codes, level, parent and region."""
    return await run_sync(q.get_geography, geo_id)


@tool()
async def get_children(geo_id: str) -> list[dict]:
    """Direct sub-units of an admin unit (geo_id, code, name, level)."""
    return without(await run_sync(q.children, geo_id), *_LIST_EXTRA, "reg_id", "parent_id", "fullname")


@tool()
async def get_ancestors(geo_id: str) -> list[dict]:
    """Parent chain of an admin unit, country first."""
    return without(await run_sync(q.ancestors, geo_id), *_LIST_EXTRA)


@tool()
async def locate_point(lon: float, lat: float, reg_id: str | None = None) -> list[dict]:
    """Admin units containing a WGS84 point, country first."""
    return without(await run_sync(q.locate_point, lon, lat, reg_id), *_LIST_EXTRA)


@tool()
async def units_intersecting(geometry: dict, lay_id: str) -> list[dict]:
    """Admin units of a layer (lay_id, e.g. COL_lev1) that a GeoJSON shape in WGS84 covers, even partly."""
    return without(await run_sync(q.intersecting, geometry, lay_id), *_LIST_EXTRA)


@mcp.resource("geo://{geo_id}", name="geography", mime_type="application/json")
async def geography_resource(geo_id: str) -> dict:
    """An admin unit with its ancestors."""
    unit = await run_sync(q.get_geography, geo_id)
    return {"unit": unit, "ancestors": await run_sync(q.ancestors, geo_id)}
