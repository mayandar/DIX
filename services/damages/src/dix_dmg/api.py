# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Damages REST API (/dmg/v1) - HIPs catalogue, impact
# dimensions, records (read, list, upsert with validation against
# Geography and HIPs), impact summaries and the DIX_4 analysis targets
# (/analysis/{assets|human|sectors|records|economic|dsi}/...); writes for
# the ETL (effect dimensions, region links, HIPs join rules).

import datetime
import os
from dataclasses import dataclass
from typing import Literal

from dix_common.auth import require_scope
from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import FileResponse
from pydantic import BaseModel
from starlette.background import BackgroundTask

from dix_dmg import analysis as an
from dix_dmg import export
from dix_dmg import queries as q
from dix_dmg.config import settings

LANG_DOC = "Language of sector, asset and hazard names (es, ...; migrations 017, 018); default: the stored name"
router = APIRouter(tags=["damages"])
write = [Depends(require_scope("dmg:write"))]


def _reg(reg_id: str | None) -> str:
    return reg_id or settings.default_reg_id


# ------------------------------------------------------------------ HIPs

@router.get("/hips")
def list_hips(lang: str | None = Query(None, description=LANG_DOC)):
    """Flat list of the configured (latest) HIPs catalogue."""
    return q.translate_rows([dict(h) for h in q.hips_index().values()], lang)


@router.get("/hips/tree")
def hips_tree(reg_id: str | None = Query(None, description="Add published record counts for this region"),
              lang: str | None = Query(None, description=LANG_DOC)):
    return q.translate_rows(q.hips_tree(reg_id), lang)


@router.get("/hips/network")
def hips_network(lang: str | None = Query(None, description=LANG_DOC)):
    """Causal network of the specific hazards (source causes target), with each hazard's type and cluster."""
    return q.translate_rows(q.hips_network(), lang)


@router.get("/hips/search")
def search_hips(q_: str = Query(..., alias="q", min_length=1), limit: int = Query(20, le=200),
                lang: str | None = Query(None, description=LANG_DOC)):
    return q.translate_rows(q.search_hips(q_, limit), lang)


@router.get("/hips/rules", tags=["etl"])
def hips_rules():
    """The catalogue with join_rules, keywords and DELTA ids (extid), for matching source hazards."""
    return q.hips_rules()


@router.get("/events", tags=["events"])
def list_events(
    reg_id: str | None = Query(None, description="Region(s), comma separated: events that touched them"),
    event_type: str | None = Query(None, description="GDACS types, comma separated: EQ, TC, FL, VO, DR, WF"),
    alert_level: str | None = Query(None, description="Green, Orange, Red (comma separated)"),
    date_from: str | None = Query(None, description="YYYY-MM-DD: events still going on or after"),
    date_to: str | None = Query(None, description="YYYY-MM-DD: events started on or before"),
    hip_id: str | None = Query(None, description="A HIP (descendants included)"),
    limit: int = Query(100, ge=1, le=1000),
    offset: int = Query(0, ge=0),
):
    """Hazardous events (GDACS), newest first; footprints are in Geography's <REG>_haz layers."""
    return q.list_events(reg_id, event_type, alert_level, date_from, date_to, hip_id, limit, offset)


@router.get("/events/{event_id}", tags=["events"])
def get_event(event_id: str):
    row = q.get_event(event_id)
    if not row:
        raise HTTPException(404, f"Event '{event_id}' not found")
    return row


@router.get("/hips/{hip_id}")
def get_hip(hip_id: str, lang: str | None = Query(None, description=LANG_DOC)):
    hip = q.get_hip(hip_id)
    if not hip:
        raise HTTPException(404, f"HIP '{hip_id}' not found in {settings.hips_catalogue}")
    return q.translate_rows(dict(hip), lang)


# ------------------------------------------------------------ dimensions

@router.get("/regions")
def regions():
    """Regions with published records and their record counts."""
    return q.regions_with_records()


@router.get("/sectors")
def sectors(reg_id: str | None = Query(None, description="Only sectors with damages in this region (and their parents)"),
            lang: str | None = Query(None, description=LANG_DOC)):
    return q.sectors(reg_id, lang)


@router.get("/assets")
def assets(
    sector_id: str | None = Query(None, description="Comma separated sector ids"),
    reg_id: str | None = Query(None, description="Only assets with damages in this region"),
    lang: str | None = Query(None, description=LANG_DOC),
):
    return q.assets(_csv(sector_id), reg_id, lang)


@router.get("/human-effects")
def human_effects(reg_id: str | None = None):
    return q.human_effects(_reg(reg_id))


# --------------------------------------------------------------- records

@router.get("/records")
def list_records(
    reg_id: str | None = None,
    year_from: int | None = None,
    year_to: int | None = None,
    hip_id: str | None = Query(None, description="Includes the HIP's descendants"),
    geo_id: str | None = Query(None, description="Includes the unit's descendants"),
    status: Literal["published", "draft", "revision"] | None = "published",
    limit: int = Query(100, le=1000),
    offset: int = 0,
    lang: str | None = Query(None, description=LANG_DOC),
):
    return q.translate_rows(q.list_records(_reg(reg_id), year_from, year_to, hip_id, geo_id, status, limit, offset), lang)


@router.get("/records/{rec_uuid}")
def get_record(rec_uuid: str, lang: str | None = Query(None, description=LANG_DOC)):
    rec = q.get_record(rec_uuid)
    if not rec:
        raise HTTPException(404, f"Record '{rec_uuid}' not found")
    return q.translate_rows(rec, lang)


class DamageIn(BaseModel):
    asset_id: str
    total: float | None = None
    destroyed: float | None = None
    damaged: float | None = None
    economic: float | None = None
    extid: str | None = None


class DisruptionIn(BaseModel):
    sector_id: str
    disruptnum: int | None = None
    extid: str | None = None


class HumanIn(BaseModel):
    humaneff_id: str
    value: int | None = None
    withaffect: bool | None = None


class GeoLinkIn(BaseModel):
    geogra_id: str
    location: str | None = None


class HipLinkIn(BaseModel):
    grp_id: str
    grp_info: str | None = None


class RecordIn(BaseModel):
    reg_id: str
    serial: str
    year: int
    card_version: str
    month: int | None = None
    day: int | None = None
    status: Literal["published", "draft", "revision"] | None = None
    sources: str | None = None
    card_usereff: str | None = None
    eff_econusd: float | None = None
    eff_econlcu: float | None = None
    eff_other: str | None = None
    eff_withother: bool | None = None
    duration: int | None = None
    extid: str | None = None
    card_userdate: str | None = None
    comments: str | None = None
    damages: list[DamageIn] | None = None
    disruptions: list[DisruptionIn] | None = None
    human: list[HumanIn] | None = None
    georecord: list[GeoLinkIn] | None = None
    groupsrecord: list[HipLinkIn] | None = None


@router.put("/records/{rec_uuid}", dependencies=write)
def put_record(rec_uuid: str, body: RecordIn):
    """Idempotent upsert; a child list present in the body (even []) replaces that table's rows."""
    data = body.model_dump()
    for k in ("damages", "disruptions", "human", "georecord", "groupsrecord"):
        if k not in body.model_fields_set:
            data[k] = None
    errors = q.validate_record(data)
    if errors:
        raise HTTPException(400, {"errors": errors})
    return q.upsert_record(rec_uuid, data)


@router.post("/admin/refresh-views", dependencies=write)
def refresh_views():
    """Refresh dmg.record_impacts (used by /summary), dmg.record_dsi (DSI analysis) and table statistics - call after an import."""
    return {"refreshed": q.refresh_views()}


# --------------------------------------------------------------- summary

@router.get("/summary")
def summary(
    group_by: Literal["year", "hazard", "geography"] = "year",
    reg_id: str | None = None,
    year_from: int | None = None,
    year_to: int | None = None,
    hip_id: str | None = None,
    geo_id: str | None = None,
    level: int = Query(1, ge=0, le=6, description="HIPs level (hazard) or admin level (geography)"),
):
    """Published records, human effects and economic loss (USD) grouped by year, hazard or admin unit."""
    return q.summary(_reg(reg_id), group_by, year_from, year_to, hip_id, geo_id, level)


# -------------------------------------------------------------- analysis

Target = Literal["assets", "human", "sectors", "records", "economic", "dsi"]
Metric = Literal["total", "damaged", "destroyed", "damaged_destroyed", "economic"]
Currency = Literal["usd", "lcu"]
TemporalBucket = Literal["month", "year", "year_month", "year_pentad", "year_month_day", "decade", "quinquennium",
                         "quarterly", "monthly", "pentad", "day_of_year"]


def _csv(value: str | None) -> list[str] | None:
    items = [v.strip() for v in (value or "").split(",") if v.strip()]
    return items or None


@dataclass
class AnalysisQuery:
    reg_id: str
    filters: an.Filters
    metric: str
    currency: str
    lang: str | None = None


def analysis_query(
    reg_id: str | None = Query(None, description="Region, or several comma separated (ETH,KEN) analysed together"),
    hips_ids: str | None = Query(None, description="Comma separated HIP ids (descendants included)"),
    geo_ids: str | None = Query(None, description="Comma separated geo_ids (descendants included)"),
    date_from: str | None = Query(None, description="YYYY-MM-DD"),
    date_to: str | None = Query(None, description="YYYY-MM-DD"),
    sector_ids: str | None = Query(None, description="assets, sectors: comma separated sector ids"),
    asset_ids: str | None = Query(None, description="assets: comma separated asset ids"),
    humaneff_ids: str | None = Query(None, description="human: comma separated effect ids "
                                        "(default: headline effects, no Sendai disaggregations)"),
    metric: Metric = Query("total", description="assets: which damage column `value` holds"),
    currency: Currency = Query("usd", description="economic: eff_econusd or eff_econlcu"),
    lang: str | None = Query(None, description=LANG_DOC),
) -> AnalysisQuery:
    return AnalysisQuery(
        _reg(reg_id),
        an.Filters(_csv(hips_ids), _csv(geo_ids), date_from, date_to, _csv(sector_ids), _csv(asset_ids), _csv(humaneff_ids)),
        metric, currency, lang,
    )


def _geo_level(geo_level: str | None = Query(
        None, description="Admin level to total up to: 0 = country, 1, 2... (or a DIX_4 lay_id like COL_lev1)")) -> int | None:
    try:
        return an.parse_geo_level(geo_level)
    except ValueError as e:
        raise HTTPException(400, str(e))


def _run(fn, *args, lang: str | None = None, **kwargs):
    """Runs a query (bad input = 400); `lang` translates the sector and asset names of the result."""
    try:
        out = fn(*args, **kwargs)
    except ValueError as e:
        raise HTTPException(400, str(e))
    return q.translate_rows(out, lang) if lang else out


@router.get("/analysis/options", tags=["analysis"])
def analysis_options(reg_id: str | None = None):
    """Targets, metrics, hazard levels, this region's admin levels and the temporal buckets."""
    return an.options(_reg(reg_id))


@router.get("/analysis/{target}/by-geography", tags=["analysis"])
def analysis_by_geography(target: Target, aq: AnalysisQuery = Depends(analysis_query),
                          geo_level: int | None = Depends(_geo_level),
                          top: int | None = Query(None, ge=1, le=200, description="Top N by value (chart); omit for all (map)")):
    """One row per geography (leaf, or totalled at geo_level) and item; geometry comes from Geography."""
    return _run(an.by_geography, target, aq.reg_id, aq.filters, geo_level, top, aq.metric, aq.currency, lang=aq.lang)


@router.get("/analysis/{target}/by-hips", tags=["analysis"])
def analysis_by_hips(target: Target, aq: AnalysisQuery = Depends(analysis_query),
                     hazard_level: int | None = Query(None, ge=1, le=3, description="1=Type, 2=Cluster, 3=Specific Hazard")):
    """One row per hazard (as recorded, or totalled at hazard_level) and item."""
    return _run(an.by_hips, target, aq.reg_id, aq.filters, hazard_level, aq.metric, aq.currency, lang=aq.lang)


@router.get("/analysis/{target}/timeseries", tags=["analysis"])
def analysis_timeseries(target: Target, aq: AnalysisQuery = Depends(analysis_query),
                        temporal_bucket: TemporalBucket = "month"):
    """One row per time bucket and item; period buckets are gap-filled between date_from and date_to."""
    return _run(an.timeseries, target, aq.reg_id, aq.filters, temporal_bucket, aq.metric, aq.currency, lang=aq.lang)


@router.get("/analysis/{target}/table", tags=["analysis"])
def analysis_table(target: Target, aq: AnalysisQuery = Depends(analysis_query),
                   hazard_level: int | None = Query(None, ge=1, le=3),
                   geo_level: int | None = Depends(_geo_level),
                   temporal_bucket: TemporalBucket | None = None,
                   order: Literal["parts", "value"] = "parts",
                   limit: int = Query(20, ge=1, le=1000), offset: int = Query(0, ge=0)):
    """Flat paginated totals by any mix of hazard_level, geo_level and temporal_bucket (none = leaf geography)."""
    return _run(an.table, target, aq.reg_id, aq.filters, hazard_level, geo_level, temporal_bucket,
                limit, offset, order, aq.metric, aq.currency, lang=aq.lang)


@router.get("/analysis/{target}/geography-distribution", tags=["analysis"])
def analysis_geography_distribution(target: Target, aq: AnalysisQuery = Depends(analysis_query),
                                    geo_level: int | None = Depends(_geo_level)):
    """Top 10 geographies by value plus an 'Other' bar."""
    return _run(an.geography_distribution, target, aq.reg_id, aq.filters, geo_level, aq.metric, aq.currency, lang=aq.lang)


@router.get("/analysis/{target}/date-range", tags=["analysis"])
def analysis_date_range(target: Target, aq: AnalysisQuery = Depends(analysis_query)):
    """First and last event date with data for the filters (the date filter itself is ignored)."""
    return _run(an.date_range, target, aq.reg_id, aq.filters, aq.currency, lang=aq.lang)


@router.get("/analysis/{target}/total", tags=["analysis"])
def analysis_total(target: Target, aq: AnalysisQuery = Depends(analysis_query)):
    """One total for the filtered set (not available for dsi, which is relative to a set of groups)."""
    return _run(an.total, target, aq.reg_id, aq.filters, aq.metric, aq.currency, lang=aq.lang)


@router.get("/analysis/{target}/records", tags=["analysis"])
def analysis_records(target: Target, aq: AnalysisQuery = Depends(analysis_query),
                     limit: int = Query(50, ge=1, le=1000), offset: int = Query(0, ge=0),
                     details: bool = Query(False, description="add every stored effect of each record: human "
                                           "effects, damages per asset, disruptions, economic and other losses")):
    """The records behind the target's figures for the filters, newest first, with their value and headline impacts."""
    return _run(an.records, target, aq.reg_id, aq.filters, limit, offset, aq.metric, aq.currency, details, lang=aq.lang)


XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


@router.get("/analysis/{target}/records.xlsx", tags=["analysis"], response_class=FileResponse,
            responses={200: {"content": {XLSX: {}}, "description": "Excel workbook"}})
def analysis_records_xlsx(target: Target, aq: AnalysisQuery = Depends(analysis_query)):
    """Excel workbook of all the records behind the target's figures (the same as /records): one row per
    record with date, hazards, places and headline impacts, and sheets with every human effect, damage
    (sector, asset, economic value), disruption, hazard and place stored for them, plus the query."""
    path = _run(export.records_xlsx, target, aq.reg_id, aq.filters, aq.metric, aq.currency)
    name = f"dix_records_{aq.reg_id.replace(',', '-')}_{target}_{datetime.date.today():%Y%m%d}.xlsx"
    return FileResponse(path, media_type=XLSX, filename=name, background=BackgroundTask(os.unlink, path))


@router.get("/analysis/assets/by-sector", tags=["analysis"])
def analysis_by_sector(aq: AnalysisQuery = Depends(analysis_query)):
    """Damages grouped by sector and asset."""
    return _run(an.by_sector, aq.reg_id, aq.filters, aq.metric, lang=aq.lang)


@router.get("/analysis/human/by-humaneffect", tags=["analysis"])
def analysis_by_humaneffect(aq: AnalysisQuery = Depends(analysis_query)):
    """Human effects grouped by effect (type label in `sector`, effect name in `asset`)."""
    return _run(an.by_humaneffect, aq.reg_id, aq.filters, lang=aq.lang)


# ------------------------------------------------- ETL: dimensions and links

HumanType = Literal["deaths", "missing", "injured", "directaffected", "indirectaffected",
                    "evacuated", "relocated", "otherhuman", "displaced"]


class AssetIn(BaseModel):
    name: str
    description: str | None = None
    sector_id: str | None = None
    parent_id: str | None = None
    codeqt_tot: str | None = None
    codeqt_dst: str | None = None
    codeqt_dmg: str | None = None
    codeqt_eco: str | None = None
    measure: str | None = None
    extid: str | None = None
    code: str | None = None
    # what the row is: a physical asset, or a region field kept out of the asset totals (migration 011)
    kind: Literal["asset", "metadata", "money", "indicator", "people", "relief", "response"] = "asset"


class HumanEffectIn(BaseModel):
    name: str | None = None
    description: str | None = None
    type: HumanType
    codeqt: str | None = None
    codeql: str | None = None


class RegionLinkIn(BaseModel):
    humaneff_id: str | None = None
    sector_id: str | None = None
    asset_id: str | None = None
    extid: str | None = None


class JoinRuleIn(BaseModel):
    rule: str


@router.get("/effects/catalog", tags=["etl"])
def effects_catalog(reg_id: str | None = Query(None, description="Also return this region's links")):
    """Human effects, assets and sectors with their source codes (=var, =a||=b), and a region's links."""
    return q.effects_catalog(reg_id)


@router.put("/assets/{asset_id}", dependencies=write, tags=["etl"])
def put_asset(asset_id: str, body: AssetIn):
    for key, table in (("sector_id", "sectors"), ("parent_id", "assets")):
        value = getattr(body, key)
        if value and not q.fetch_one(f"SELECT 1 FROM dmg.{table} WHERE id = %s", (value,)):
            raise HTTPException(400, f"unknown {key} '{value}'")
    return q.upsert_asset(asset_id, body.model_dump())


@router.put("/human-effects/{humaneff_id}", dependencies=write, tags=["etl"])
def put_human_effect(humaneff_id: str, body: HumanEffectIn):
    return q.upsert_human_effect(humaneff_id, body.model_dump())


@router.delete("/assets/{asset_id}", dependencies=write, tags=["etl"])
def delete_asset(asset_id: str):
    """Only an asset no record and no region uses (409 otherwise)."""
    if not q.delete_effect("asset", asset_id):
        raise HTTPException(409, f"Asset '{asset_id}' is used or does not exist")
    return {"deleted": asset_id}


@router.delete("/human-effects/{humaneff_id}", dependencies=write, tags=["etl"])
def delete_human_effect(humaneff_id: str):
    """Only a human effect no record and no region uses (409 otherwise)."""
    if not q.delete_effect("human", humaneff_id):
        raise HTTPException(409, f"Human effect '{humaneff_id}' is used or does not exist")
    return {"deleted": humaneff_id}


@router.put("/regions/{reg_id}/effects", dependencies=write, tags=["etl"])
def put_region_effects(reg_id: str, links: list[RegionLinkIn]):
    """Replaces the effects a region uses; links whose effect has data in the region are kept."""
    if not q.fetch_one("SELECT 1 FROM geo.region WHERE region_id = %s", (reg_id,)):
        raise HTTPException(404, f"Region '{reg_id}' not found in Geography")
    data = [l.model_dump() for l in links]
    bad = [l for l in data if sum(1 for k in ("humaneff_id", "sector_id", "asset_id") if l[k]) != 1]
    if bad:
        raise HTTPException(400, "each link names exactly one of humaneff_id, sector_id, asset_id")
    catalog = q.effects_catalog()
    known = {"humaneff_id": {r["id"] for r in catalog["human_effects"]}, "asset_id": {r["id"] for r in catalog["assets"]},
             "sector_id": {r["id"] for r in catalog["sectors"]}}
    unknown = [f"{k} '{l[k]}'" for l in data for k in known if l[k] and l[k] not in known[k]]
    if unknown:
        raise HTTPException(400, {"error": "unknown effects", "effects": unknown[:50]})
    return q.set_region_links(reg_id, data)


@router.post("/hips/{hip_id}/join-rules", dependencies=write, tags=["etl"])
def add_join_rule(hip_id: str, body: JoinRuleIn):
    row = q.add_join_rule(hip_id, body.rule.strip())
    if not row:
        raise HTTPException(404, f"HIP '{hip_id}' not found in {settings.hips_catalogue}")
    return row


@router.delete("/hips/{hip_id}/join-rules", dependencies=write, tags=["etl"])
def remove_join_rule(hip_id: str, rule: str = Query(..., min_length=1, description="The rule to remove, e.g. IDN=LANDSLIDES")):
    row = q.remove_join_rule(hip_id, rule.strip())
    if not row:
        raise HTTPException(404, f"HIP '{hip_id}' not found in {settings.hips_catalogue}")
    return row


class HazardLinkIn(BaseModel):
    record_id: str
    old_grp_id: str
    grp_id: str
    grp_info: str | None = None


@router.get("/regions/{reg_id}/hazard-links", tags=["etl"])
def hazard_links(reg_id: str):
    """record_id, HIP and grp_info (source event and cause) of every record of the region."""
    return q.hazard_links(reg_id)


@router.put("/regions/{reg_id}/hazard-links", dependencies=write, tags=["etl"])
def set_hazard_links(reg_id: str, body: list[HazardLinkIn]):
    """Reclassification: moves records from their current HIP (old_grp_id) to grp_id."""
    try:
        return q.set_hazard_links(reg_id, [l.model_dump() for l in body])
    except ValueError as e:
        raise HTTPException(400, str(e))


@router.get("/regions/{reg_id}/record-versions", tags=["etl"])
def record_versions(reg_id: str):
    """rec_uuid -> card_version of every record of the region."""
    return q.record_versions(reg_id)
