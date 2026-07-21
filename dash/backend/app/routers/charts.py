from fastapi import APIRouter, Query
from typing import Optional
from app.database import fetch_all
from app.routers.analytics import build_filters, parse_csv, COMMON_QUERY_PARAMS

router = APIRouter(prefix="/api/charts", tags=["charts"])


@router.get("/by-sector")
def chart_by_sector(
    reg_id: Optional[str] = COMMON_QUERY_PARAMS["reg_id"],
    sector_ids: Optional[str] = COMMON_QUERY_PARAMS["sector_ids"],
    asset_ids: Optional[str] = COMMON_QUERY_PARAMS["asset_ids"],
    hips_ids: Optional[str] = COMMON_QUERY_PARAMS["hips_ids"],
    geo_ids: Optional[str] = COMMON_QUERY_PARAMS["geo_ids"],
    date_from: Optional[str] = COMMON_QUERY_PARAMS["date_from"],
    date_to: Optional[str] = COMMON_QUERY_PARAMS["date_to"],
    metric: str = Query("total", pattern="^(total|damaged|destroyed|economic)$"),
):
    """
    Bar/Pie chart data: grouped by sector AND asset (never mixing
    different assets in one sum). The frontend can stack by asset
    within each sector bar, or the user narrows to a single asset.
    """
    clauses, params = build_filters(
        reg_id,
        parse_csv(sector_ids),
        parse_csv(asset_ids),
        parse_csv(hips_ids),
        parse_csv(geo_ids),
        date_from,
        date_to,
    )
    sql = f"""
        SELECT s.id AS sector_id, s.name AS sector,
               a.id AS asset_id, a.name AS asset,
               SUM(d.total) AS total, SUM(d.damaged) AS damaged,
               SUM(d.destroyed) AS destroyed, SUM(d.economic) AS economic
        FROM damages d
        JOIN records r      ON r.rec_uuid = d.record_id
        JOIN assets a       ON a.id = d.asset_id
        JOIN sectors s      ON s.id = a.sector_id
        JOIN groupsrecord h ON h.record_id = r.rec_uuid
        JOIN groups hh      ON hh.id = h.grp_id AND hh.cat_id = 'hips2.1.0'
        JOIN georecord g    ON g.record_id = r.rec_uuid
        JOIN layer_data gg  ON gg.guuid = g.geogra_id
        WHERE r.status = 'published'
          AND (d.total > 0 OR d.damaged > 0 OR d.destroyed > 0)
          AND {' AND '.join(clauses)}
        GROUP BY s.id, s.name, a.id, a.name
        ORDER BY s.name, a.name;
    """
    rows = fetch_all(sql, tuple(params))
    for r in rows:
        r["value"] = r.get(metric)
    return rows


@router.get("/by-hazard")
def chart_by_hazard(
    reg_id: Optional[str] = COMMON_QUERY_PARAMS["reg_id"],
    sector_ids: Optional[str] = COMMON_QUERY_PARAMS["sector_ids"],
    asset_ids: Optional[str] = COMMON_QUERY_PARAMS["asset_ids"],
    hips_ids: Optional[str] = COMMON_QUERY_PARAMS["hips_ids"],
    geo_ids: Optional[str] = COMMON_QUERY_PARAMS["geo_ids"],
    date_from: Optional[str] = COMMON_QUERY_PARAMS["date_from"],
    date_to: Optional[str] = COMMON_QUERY_PARAMS["date_to"],
    metric: str = Query("total", pattern="^(total|damaged|destroyed|economic)$"),
):
    clauses, params = build_filters(
        reg_id,
        parse_csv(sector_ids),
        parse_csv(asset_ids),
        parse_csv(hips_ids),
        parse_csv(geo_ids),
        date_from,
        date_to,
    )
    sql = f"""
        SELECT hh.id AS hips_id, hh.fullname AS hips_name, hh.code AS hips_code,
               a.id AS asset_id, a.name AS asset,
               SUM(d.total) AS total, SUM(d.damaged) AS damaged,
               SUM(d.destroyed) AS destroyed, SUM(d.economic) AS economic
        FROM damages d
        JOIN records r      ON r.rec_uuid = d.record_id
        JOIN assets a       ON a.id = d.asset_id
        JOIN sectors s      ON s.id = a.sector_id
        JOIN groupsrecord h ON h.record_id = r.rec_uuid
        JOIN groups hh      ON hh.id = h.grp_id AND hh.cat_id = 'hips2.1.0'
        JOIN georecord g    ON g.record_id = r.rec_uuid
        JOIN layer_data gg  ON gg.guuid = g.geogra_id
        WHERE r.status = 'published'
          AND (d.total > 0 OR d.damaged > 0 OR d.destroyed > 0)
          AND {' AND '.join(clauses)}
        GROUP BY hh.id, hh.fullname, hh.code, a.id, a.name
        ORDER BY hh.fullname, a.name;
    """
    rows = fetch_all(sql, tuple(params))
    for r in rows:
        r["value"] = r.get(metric)
    return rows


@router.get("/by-geography")
def chart_by_geography(
    reg_id: Optional[str] = COMMON_QUERY_PARAMS["reg_id"],
    sector_ids: Optional[str] = COMMON_QUERY_PARAMS["sector_ids"],
    asset_ids: Optional[str] = COMMON_QUERY_PARAMS["asset_ids"],
    hips_ids: Optional[str] = COMMON_QUERY_PARAMS["hips_ids"],
    geo_ids: Optional[str] = COMMON_QUERY_PARAMS["geo_ids"],
    date_from: Optional[str] = COMMON_QUERY_PARAMS["date_from"],
    date_to: Optional[str] = COMMON_QUERY_PARAMS["date_to"],
    metric: str = Query("total", pattern="^(total|damaged|destroyed|economic)$"),
    top: int = Query(20, le=200),
):
    clauses, params = build_filters(
        reg_id,
        parse_csv(sector_ids),
        parse_csv(asset_ids),
        parse_csv(hips_ids),
        parse_csv(geo_ids),
        date_from,
        date_to,
    )
    sql = f"""
        SELECT gg.guuid AS geo_id, gg.diname AS geo_name,
               a.id AS asset_id, a.name AS asset,
               SUM(d.total) AS total, SUM(d.damaged) AS damaged,
               SUM(d.destroyed) AS destroyed, SUM(d.economic) AS economic
        FROM damages d
        JOIN records r      ON r.rec_uuid = d.record_id
        JOIN assets a       ON a.id = d.asset_id
        JOIN sectors s      ON s.id = a.sector_id
        JOIN groupsrecord h ON h.record_id = r.rec_uuid
        JOIN groups hh      ON hh.id = h.grp_id AND hh.cat_id = 'hips2.1.0'
        JOIN georecord g    ON g.record_id = r.rec_uuid
        JOIN layer_data gg  ON gg.guuid = g.geogra_id
        WHERE r.status = 'published'
          AND (d.total > 0 OR d.damaged > 0 OR d.destroyed > 0)
          AND {' AND '.join(clauses)}
        GROUP BY gg.guuid, gg.diname, a.id, a.name
        ORDER BY SUM(d.total) DESC NULLS LAST
        LIMIT %s;
    """
    rows = fetch_all(sql, tuple(params + [top]))
    for r in rows:
        r["value"] = r.get(metric)
    return rows


@router.get("/timeseries")
def chart_timeseries(
    reg_id: Optional[str] = COMMON_QUERY_PARAMS["reg_id"],
    sector_ids: Optional[str] = COMMON_QUERY_PARAMS["sector_ids"],
    asset_ids: Optional[str] = COMMON_QUERY_PARAMS["asset_ids"],
    hips_ids: Optional[str] = COMMON_QUERY_PARAMS["hips_ids"],
    geo_ids: Optional[str] = COMMON_QUERY_PARAMS["geo_ids"],
    date_from: Optional[str] = COMMON_QUERY_PARAMS["date_from"],
    date_to: Optional[str] = COMMON_QUERY_PARAMS["date_to"],
    granularity: str = Query("month", pattern="^(day|month|year)$"),
    metric: str = Query("total", pattern="^(total|damaged|destroyed|economic)$"),
):
    from app.routers.analytics import summary_timeseries
    rows = summary_timeseries(
        reg_id=reg_id, sector_ids=sector_ids, asset_ids=asset_ids,
        hips_ids=hips_ids, geo_ids=geo_ids, date_from=date_from,
        date_to=date_to, granularity=granularity,
    )
    for r in rows:
        r["value"] = r.get(metric)
    return rows