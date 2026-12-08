# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Damages MCP server (read-only tools + resource), served at
# :9002/mcp next to the REST API and also runnable over stdio.

from typing import Literal

from dix_common.app import make_mcp
from dix_common.db import run_sync
from dix_common.mcp_tools import reader, without

from dix_dmg import analysis as an
from dix_dmg import queries as q
from dix_dmg.config import INFO, settings

mcp = make_mcp(
    INFO,
    instructions=(
        "DIX Damages: disaster records with human effects (deaths, missing, injured, affected, displaced...), "
        "damaged assets and economic loss, classified by UNDRR-ISC Hazard Information Profiles (HIPs) and located "
        "by geo_id from the Geography service. Use search_hips to find a hip_id, summarize_impacts for quick "
        "totals and analyze for totals by hazard level, admin level and time bucket (see analysis_options). "
        "Results are compact JSON; a field with no value is left out, and a long list is cut with a "
        "`truncated` note (narrow the filters or page with limit / offset)."
    ),
)
tool = reader(mcp, settings)


@tool()
async def search_hips(query: str, limit: int = 10, lang: str | None = None) -> list[dict]:
    """Find HIPs hazards by code, name or keyword (latest HIPs catalogue; search in English). lang (es, ...)
    gives the names in that language."""
    return q.translate_rows(await run_sync(q.search_hips, query, min(limit, 100)), lang)


@tool()
async def list_events(
    reg_id: str | None = None, event_type: str | None = None, alert_level: str | None = None,
    date_from: str | None = None, date_to: str | None = None, hip_id: str | None = None,
    limit: int = 20, offset: int = 0, lang: str | None = None,
) -> dict:
    """Hazardous events from GDACS (earthquakes EQ, tropical cyclones TC, floods FL, volcanoes VO, droughts DR,
    wildfires WF) with dates, alert level (Green/Orange/Red), severity and affected countries; filter by region(s),
    type, alert, period (YYYY-MM-DD) and HIP. Newest first; `total` says how many match."""
    out = await run_sync(q.list_events, reg_id, event_type, alert_level, date_from, date_to, hip_id,
                         min(limit, 500), offset)
    out["events"] = without(out["events"], "source", "source_id", "url", "episode", "footprint_status")
    return q.translate_rows(out, lang)


@tool()
async def get_event(event_id: str, lang: str | None = None) -> dict | None:
    """One hazardous event (event_id from list_events) with its source record, link and linked disaster records."""
    return q.translate_rows(await run_sync(q.get_event, event_id), lang)


@tool()
async def hips_network(lang: str | None = None) -> dict:
    """The causal network between specific hazards (edges: source causes target), each with its type and cluster."""
    return q.translate_rows(await run_sync(q.hips_network), lang)


@tool()
async def get_hip(hip_id: str, lang: str | None = None) -> dict | None:
    """One HIP: definition, path in the hierarchy, children and related hazards (names in lang)."""
    return q.translate_rows(await run_sync(q.get_hip, hip_id), lang)


@tool()
async def list_records(
    reg_id: str | None = None, year_from: int | None = None, year_to: int | None = None,
    hip_id: str | None = None, geo_id: str | None = None, limit: int = 20, offset: int = 0,
    lang: str | None = None,
) -> dict:
    """Published disaster records filtered by years, hazard (with sub-hazards) and place (with sub-units)."""
    return q.translate_rows(await run_sync(q.list_records, reg_id or settings.default_reg_id, year_from, year_to,
                                           hip_id, geo_id, "published", min(limit, 200), offset), lang)


@tool()
async def get_record(rec_uuid: str, lang: str | None = None) -> dict | None:
    """One record with its damages, human effects, disruptions, places and hazards."""
    return q.translate_rows(await run_sync(q.get_record, rec_uuid), lang)


@tool()
async def summarize_impacts(
    group_by: Literal["year", "hazard", "geography"] = "year",
    reg_id: str | None = None, year_from: int | None = None, year_to: int | None = None,
    hip_id: str | None = None, geo_id: str | None = None, level: int = 1, lang: str | None = None,
) -> dict:
    """Records, human-effect totals and economic loss (USD) grouped by year, hazard or admin unit."""
    return q.translate_rows(await run_sync(q.summary, reg_id or settings.default_reg_id, group_by, year_from, year_to,
                                           hip_id, geo_id, level), lang)


@tool()
async def analysis_options(reg_id: str | None = None) -> dict:
    """Analysis targets, metrics, hazard levels, the region's admin levels and temporal buckets for analyze."""
    return await run_sync(an.options, reg_id or settings.default_reg_id)


@tool()
async def analyze(
    target: Literal["assets", "human", "sectors", "records", "economic", "dsi"],
    hazard_level: int | None = None, geo_level: int | None = None, temporal_bucket: str | None = None,
    reg_id: str | None = None, hips_ids: list[str] | None = None, geo_ids: list[str] | None = None,
    date_from: str | None = None, date_to: str | None = None, sector_ids: list[str] | None = None,
    asset_ids: list[str] | None = None, humaneff_ids: list[str] | None = None,
    metric: Literal["total", "damaged", "destroyed", "damaged_destroyed", "economic"] = "total", currency: Literal["usd", "lcu"] = "usd",
    limit: int = 50, offset: int = 0, lang: str | None = None,
) -> dict:
    """
    Published disaster impacts totalled by any mix of hazard_level (1 Type, 2 Cluster, 3 Specific
    Hazard), geo_level (0 country, 1, 2...) and temporal_bucket (year, decade, monthly...), largest first.
    Targets: assets (damaged/destroyed units or economic value per asset), human (people; headline
    effects unless humaneff_ids), sectors (disruption days), records (event count), economic (loss in
    usd/lcu), dsi (Disaster Severity Index 0-1, relative to the groups returned). With no level given,
    groups by leaf geography. hips_ids and geo_ids include their descendants; dates are YYYY-MM-DD.
    lang (es, ...) gives hazard, sector and asset names in that language (English if not translated).
    """
    f = an.Filters(hips_ids, geo_ids, date_from, date_to, sector_ids, asset_ids, humaneff_ids)
    return q.translate_rows(await run_sync(an.table, target, reg_id or settings.default_reg_id, f, hazard_level,
                                           geo_level, temporal_bucket, min(limit, 500), offset, "value", metric,
                                           currency), lang)


@mcp.resource("record://{rec_uuid}", name="record", mime_type="application/json")
async def record_resource(rec_uuid: str) -> dict | None:
    """A disaster record with all its effects."""
    return await run_sync(q.get_record, rec_uuid)
