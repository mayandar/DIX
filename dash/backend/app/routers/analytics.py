from fastapi import APIRouter, Query
from typing import Optional, List
from app.database import fetch_all
from app.config import settings

router = APIRouter(prefix="/api/analytics", tags=["analytics"])


BASE_SELECT = """
    SELECT
        d.record_id,
        s.id   AS sector_id,
        s.name AS sector,
        a.id   AS asset_id,
        a.name AS asset,
        a.measure AS asset_measure,
        make_date(
            r.year,
            CASE WHEN r.month = 0 THEN 6 ELSE r.month END,
            CASE WHEN r.day   = 0 THEN 15 ELSE r.day END
        ) AS event_date,
        r.duration,
        hh.id       AS hips_id,
        hh.code     AS hips_code,
        hh.fullname AS hips_name,
        g.geogra_id AS geo_id,
        gg.diname   AS geo_name,
        gg.lay_id   AS geo_lay_id,
        d.total     AS total,
        d.damaged   AS damaged,
        d.destroyed AS destroyed,
        d.economic  AS economic
    FROM damages d
    JOIN records r        ON r.rec_uuid = d.record_id
    JOIN assets a         ON a.id = d.asset_id
    JOIN sectors s        ON s.id = a.sector_id
    JOIN groupsrecord h   ON h.record_id = r.rec_uuid
    JOIN groups hh        ON hh.id = h.grp_id AND hh.cat_id = 'hips2.1.0'
    JOIN georecord g      ON g.record_id = r.rec_uuid
    JOIN layer_data gg    ON gg.guuid = g.geogra_id
    WHERE r.status = 'published'
      AND (d.total > 0 OR d.damaged > 0 OR d.destroyed > 0)
"""


def build_filters(
    reg_id: Optional[str],
    sector_ids: Optional[List[str]],
    asset_ids: Optional[List[str]],
    hips_ids: Optional[List[str]],
    geo_ids: Optional[List[str]],
    date_from: Optional[str],
    date_to: Optional[str],
):
    clauses = []
    params: list = []

    clauses.append("r.reg_id = %s")
    params.append(reg_id or settings.reg_id)

    if sector_ids:
        clauses.append(f"s.id IN ({', '.join(['%s'] * len(sector_ids))})")
        params.extend(sector_ids)

    if asset_ids:
        clauses.append(f"a.id IN ({', '.join(['%s'] * len(asset_ids))})")
        params.extend(asset_ids)

    if hips_ids:
        clauses.append(f"hh.id IN ({', '.join(['%s'] * len(hips_ids))})")
        params.extend(hips_ids)

    if geo_ids:
        clauses.append(f"g.geogra_id IN ({', '.join(['%s'] * len(geo_ids))})")
        params.extend(geo_ids)

    if date_from:
        clauses.append(
            "make_date(r.year, CASE WHEN r.month=0 THEN 6 ELSE r.month END, "
            "CASE WHEN r.day=0 THEN 15 ELSE r.day END) >= %s"
        )
        params.append(date_from)

    if date_to:
        clauses.append(
            "make_date(r.year, CASE WHEN r.month=0 THEN 6 ELSE r.month END, "
            "CASE WHEN r.day=0 THEN 15 ELSE r.day END) <= %s"
        )
        params.append(date_to)

    return clauses, params


def parse_csv(param: Optional[str]) -> Optional[List[str]]:
    if not param:
        return None
    return [p.strip() for p in param.split(",") if p.strip()]


COMMON_QUERY_PARAMS = dict(
    reg_id=Query(None),
    sector_ids=Query(None, description="Comma separated sector ids"),
    asset_ids=Query(None, description="Comma separated asset ids"),
    hips_ids=Query(None, description="Comma separated HIPs group ids"),
    geo_ids=Query(None, description="Comma separated geography guuids"),
    date_from=Query(None, description="YYYY-MM-DD"),
    date_to=Query(None, description="YYYY-MM-DD"),
)


@router.get("/records")
def list_records(
    reg_id: Optional[str] = COMMON_QUERY_PARAMS["reg_id"],
    sector_ids: Optional[str] = COMMON_QUERY_PARAMS["sector_ids"],
    asset_ids: Optional[str] = COMMON_QUERY_PARAMS["asset_ids"],
    hips_ids: Optional[str] = COMMON_QUERY_PARAMS["hips_ids"],
    geo_ids: Optional[str] = COMMON_QUERY_PARAMS["geo_ids"],
    date_from: Optional[str] = COMMON_QUERY_PARAMS["date_from"],
    date_to: Optional[str] = COMMON_QUERY_PARAMS["date_to"],
    limit: int = Query(500, le=5000),
    offset: int = Query(0, ge=0),
):
    """Raw (row level) filtered records - one row per damages record."""
    clauses, params = build_filters(
        reg_id,
        parse_csv(sector_ids),
        parse_csv(asset_ids),
        parse_csv(hips_ids),
        parse_csv(geo_ids),
        date_from,
        date_to,
    )
    sql = BASE_SELECT + " AND " + " AND ".join(clauses) + " ORDER BY event_date LIMIT %s OFFSET %s;"
    rows = fetch_all(sql, tuple(params + [limit, offset]))
    return rows


@router.get("/summary/by-asset")
def summary_by_asset(
    reg_id: Optional[str] = COMMON_QUERY_PARAMS["reg_id"],
    sector_ids: Optional[str] = COMMON_QUERY_PARAMS["sector_ids"],
    asset_ids: Optional[str] = COMMON_QUERY_PARAMS["asset_ids"],
    hips_ids: Optional[str] = COMMON_QUERY_PARAMS["hips_ids"],
    geo_ids: Optional[str] = COMMON_QUERY_PARAMS["geo_ids"],
    date_from: Optional[str] = COMMON_QUERY_PARAMS["date_from"],
    date_to: Optional[str] = COMMON_QUERY_PARAMS["date_to"],
):
    """
    IMPORTANT: total/damaged/destroyed/economic are only ever summed
    WITHIN the same asset (grouped by asset_id). Different assets are
    never combined into a single sum - each asset row is independent.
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
        SELECT
            a.id AS asset_id,
            a.name AS asset,
            a.measure AS asset_measure,
            s.id AS sector_id,
            s.name AS sector,
            SUM(d.total)     AS total,
            SUM(d.damaged)   AS damaged,
            SUM(d.destroyed) AS destroyed,
            SUM(d.economic)  AS economic,
            COUNT(DISTINCT d.record_id) AS records_count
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
        GROUP BY a.id, a.name, a.measure, s.id, s.name
        ORDER BY s.name, a.name;
    """
    return fetch_all(sql, tuple(params))


@router.get("/summary/by-geography")
def summary_by_geography(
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
    Aggregation for choropleth map: one row per geo_id PER asset (so
    sums never mix different assets); the frontend picks the asset(s)
    currently selected (usually exactly one asset for a clean choropleth,
    but multiple asset rows are returned distinctly if several assets
    are selected).
    """
    asset_ids_list = parse_csv(asset_ids)
    clauses, params = build_filters(
        reg_id,
        parse_csv(sector_ids),
        asset_ids_list,
        parse_csv(hips_ids),
        parse_csv(geo_ids),
        date_from,
        date_to,
    )
    sql = f"""
        SELECT
            g.geogra_id AS geo_id,
            gg.diname   AS geo_name,
            gg.lay_id   AS geo_lay_id,
            a.id AS asset_id,
            a.name AS asset,
            a.measure AS asset_measure,
            SUM(d.total)     AS total,
            SUM(d.damaged)   AS damaged,
            SUM(d.destroyed) AS destroyed,
            SUM(d.economic)  AS economic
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
        GROUP BY g.geogra_id, gg.diname, gg.lay_id, a.id, a.name, a.measure
        ORDER BY gg.diname;
    """
    rows = fetch_all(sql, tuple(params))

    # If multiple assets selected, expose one value per geo by summing
    # ONLY across rows sharing the SAME asset_id, then picking the
    # requested metric. We still return raw per-asset rows so the
    # frontend can decide (e.g. show first asset, or let the user pick).
    for r in rows:
        r["value"] = r.get(metric)
    return rows


@router.get("/summary/by-hips")
def summary_by_hips(
    reg_id: Optional[str] = COMMON_QUERY_PARAMS["reg_id"],
    sector_ids: Optional[str] = COMMON_QUERY_PARAMS["sector_ids"],
    asset_ids: Optional[str] = COMMON_QUERY_PARAMS["asset_ids"],
    hips_ids: Optional[str] = COMMON_QUERY_PARAMS["hips_ids"],
    geo_ids: Optional[str] = COMMON_QUERY_PARAMS["geo_ids"],
    date_from: Optional[str] = COMMON_QUERY_PARAMS["date_from"],
    date_to: Optional[str] = COMMON_QUERY_PARAMS["date_to"],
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
        SELECT
            hh.id AS hips_id,
            hh.code AS hips_code,
            hh.fullname AS hips_name,
            a.id AS asset_id,
            a.name AS asset,
            SUM(d.total)     AS total,
            SUM(d.damaged)   AS damaged,
            SUM(d.destroyed) AS destroyed,
            SUM(d.economic)  AS economic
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
        GROUP BY hh.id, hh.code, hh.fullname, a.id, a.name
        ORDER BY hh.fullname;
    """
    return fetch_all(sql, tuple(params))


@router.get("/summary/timeseries")
def summary_timeseries(
    reg_id: Optional[str] = COMMON_QUERY_PARAMS["reg_id"],
    sector_ids: Optional[str] = COMMON_QUERY_PARAMS["sector_ids"],
    asset_ids: Optional[str] = COMMON_QUERY_PARAMS["asset_ids"],
    hips_ids: Optional[str] = COMMON_QUERY_PARAMS["hips_ids"],
    geo_ids: Optional[str] = COMMON_QUERY_PARAMS["geo_ids"],
    date_from: Optional[str] = COMMON_QUERY_PARAMS["date_from"],
    date_to: Optional[str] = COMMON_QUERY_PARAMS["date_to"],
    granularity: str = Query("month", pattern="^(day|month|year)$"),
):
    """
    Time series bucketed by granularity. Grouped by (bucket, asset) so
    that sums remain scoped to the SAME asset only.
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

    trunc_unit = {"day": "day", "month": "month", "year": "year"}[granularity]

    sql = f"""
        SELECT
            date_trunc(%s,
                make_date(r.year,
                          CASE WHEN r.month=0 THEN 6 ELSE r.month END,
                          CASE WHEN r.day=0 THEN 15 ELSE r.day END)
            )::date AS bucket,
            a.id AS asset_id,
            a.name AS asset,
            SUM(d.total)     AS total,
            SUM(d.damaged)   AS damaged,
            SUM(d.destroyed) AS destroyed,
            SUM(d.economic)  AS economic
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
        GROUP BY bucket, a.id, a.name
        ORDER BY bucket;
    """
    return fetch_all(sql, tuple([trunc_unit] + params))


@router.get("/date-range")
def get_date_range(
    reg_id: Optional[str] = COMMON_QUERY_PARAMS["reg_id"],
    sector_ids: Optional[str] = COMMON_QUERY_PARAMS["sector_ids"],
    asset_ids: Optional[str] = COMMON_QUERY_PARAMS["asset_ids"],
    hips_ids: Optional[str] = COMMON_QUERY_PARAMS["hips_ids"],
    geo_ids: Optional[str] = COMMON_QUERY_PARAMS["geo_ids"],
):
    """Min/max available dates for the time slider, given current filters (excluding date range itself)."""
    clauses, params = build_filters(
        reg_id,
        parse_csv(sector_ids),
        parse_csv(asset_ids),
        parse_csv(hips_ids),
        parse_csv(geo_ids),
        None,
        None,
    )
    sql = f"""
        SELECT
            MIN(make_date(r.year, CASE WHEN r.month=0 THEN 6 ELSE r.month END, CASE WHEN r.day=0 THEN 15 ELSE r.day END)) AS min_date,
            MAX(make_date(r.year, CASE WHEN r.month=0 THEN 6 ELSE r.month END, CASE WHEN r.day=0 THEN 15 ELSE r.day END)) AS max_date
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
          AND {' AND '.join(clauses)} LIMIT 1;
    """
    return fetch_all(sql, tuple(params))