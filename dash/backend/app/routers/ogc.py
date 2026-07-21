from fastapi import APIRouter, HTTPException, Query, Request
from typing import Optional
from app.database import fetch_all, fetch_one
from app.cql_parser import cql_to_sql, CQLError
from app.config import settings

router = APIRouter(prefix="/ogc", tags=["ogc-api-features"])

COLLECTION_ID = "damages"

# Logical field names exposed to CQL filter -> trusted SQL expressions.
# (Never derived from user input - this is the whitelist.)
CQL_FIELD_MAP = {
    "sector_id": "s.id",
    "sector": "s.name",
    "asset_id": "a.id",
    "asset": "a.name",
    "hips_id": "hh.id",
    "hips_code": "hh.code",
    "hips_name": "hh.fullname",
    "geo_id": "g.geogra_id",
    "geo_name": "gg.diname",
    "total": "d.total",
    "damaged": "d.damaged",
    "destroyed": "d.destroyed",
    "economic": "d.economic",
    "event_date": (
        "make_date(r.year, CASE WHEN r.month=0 THEN 6 ELSE r.month END, "
        "CASE WHEN r.day=0 THEN 15 ELSE r.day END)"
    ),
    "reg_id": "r.reg_id",
    "status": "r.status",
}

BASE_FROM = """
    FROM damages d
    JOIN records r      ON r.rec_uuid = d.record_id
    JOIN assets a       ON a.id = d.asset_id
    JOIN sectors s      ON s.id = a.sector_id
    JOIN groupsrecord h ON h.record_id = r.rec_uuid
    JOIN groups hh      ON hh.id = h.grp_id AND hh.cat_id = 'hips2.1.0'
    JOIN georecord g    ON g.record_id = r.rec_uuid
    JOIN layer_data gg  ON gg.guuid = g.geogra_id
"""

BASE_WHERE = """
    WHERE r.status = 'published'
      AND (d.total > 0 OR d.damaged > 0 OR d.destroyed > 0)
"""

FEATURE_SELECT = f"""
    SELECT
        d.record_id || ':' || d.asset_id AS feature_id,
        r.rec_uuid AS record_id,
        s.id AS sector_id, s.name AS sector,
        a.id AS asset_id, a.name AS asset, a.measure,
        hh.id AS hips_id, hh.code AS hips_code, hh.fullname AS hips_name,
        g.geogra_id AS geo_id, gg.diname AS geo_name,
        make_date(r.year, CASE WHEN r.month=0 THEN 6 ELSE r.month END,
                  CASE WHEN r.day=0 THEN 15 ELSE r.day END) AS event_date,
        r.duration,
        d.total, d.damaged, d.destroyed, d.economic,
        ST_AsGeoJSON(gg.geom) AS geom_json,
        ST_XMin(gg.geom) AS xmin, ST_YMin(gg.geom) AS ymin,
        ST_XMax(gg.geom) AS xmax, ST_YMax(gg.geom) AS ymax
    {BASE_FROM}
    {BASE_WHERE}
"""


def parse_bbox(bbox: Optional[str]):
    if not bbox:
        return None
    parts = [float(x) for x in bbox.split(",")]
    if len(parts) != 4:
        raise HTTPException(400, "bbox must have 4 comma separated numbers: minx,miny,maxx,maxy")
    return parts


def parse_datetime_param(dt: Optional[str]):
    """
    Supports OGC API datetime param:
      "2020-01-01"                       -> exact day
      "2020-01-01/2020-12-31"            -> closed interval
      "../2020-12-31" or "2020-01-01/.." -> open interval
    Returns (date_from, date_to) as strings or None.
    """
    if not dt:
        return None, None
    if "/" in dt:
        start, end = dt.split("/", 1)
        start = None if start in ("..", "") else start
        end = None if end in ("..", "") else end
        return start, end
    return dt, dt


@router.get("/collections")
def list_collections():
    return {
        "collections": [
            {
                "id": COLLECTION_ID,
                "title": "Disaster Damages",
                "description": "Damages by asset, sector, hazard (HIPs) and geography",
                "links": [
                    {"rel": "self", "href": f"/ogc/collections/{COLLECTION_ID}"},
                    {"rel": "items", "href": f"/ogc/collections/{COLLECTION_ID}/items"},
                ],
                "extent": {
                    "spatial": {"bbox": [[-180, -90, 180, 90]]},
                    "temporal": {"interval": [[None, None]]},
                },
                "itemType": "feature",
            }
        ],
        "links": [{"rel": "self", "href": "/ogc/collections"}],
    }


@router.get("/collections/{collection_id}")
def get_collection(collection_id: str):
    if collection_id != COLLECTION_ID:
        raise HTTPException(404, "Collection not found")
    return list_collections()["collections"][0]


@router.get("/collections/{collection_id}/items")
def get_items(
    collection_id: str,
    request: Request,
    bbox: Optional[str] = Query(None, description="minx,miny,maxx,maxy (WGS84)"),
    datetime: Optional[str] = Query(None, description="RFC3339 date or interval start/end (YYYY-MM-DD[/YYYY-MM-DD])"),
    filter: Optional[str] = Query(None, alias="filter", description="CQL2-text-like filter expression"),
    sector_ids: Optional[str] = Query(None),
    asset_ids: Optional[str] = Query(None),
    hips_ids: Optional[str] = Query(None),
    geo_ids: Optional[str] = Query(None),
    reg_id: Optional[str] = Query(None),
    limit: int = Query(100, le=2000),
    offset: int = Query(0, ge=0),
):
    if collection_id != COLLECTION_ID:
        raise HTTPException(404, "Collection not found")

    clauses = []
    params: list = []

    clauses.append("r.reg_id = %s")
    params.append(reg_id or settings.reg_id)

    if sector_ids:
        ids = [x.strip() for x in sector_ids.split(",") if x.strip()]
        clauses.append(f"s.id IN ({', '.join(['%s'] * len(ids))})")
        params.extend(ids)

    if asset_ids:
        ids = [x.strip() for x in asset_ids.split(",") if x.strip()]
        clauses.append(f"a.id IN ({', '.join(['%s'] * len(ids))})")
        params.extend(ids)

    if hips_ids:
        ids = [x.strip() for x in hips_ids.split(",") if x.strip()]
        clauses.append(f"hh.id IN ({', '.join(['%s'] * len(ids))})")
        params.extend(ids)

    if geo_ids:
        ids = [x.strip() for x in geo_ids.split(",") if x.strip()]
        clauses.append(f"g.geogra_id IN ({', '.join(['%s'] * len(ids))})")
        params.extend(ids)

    # bbox -> spatial filter using layer_data.geom
    bb = parse_bbox(bbox)
    if bb:
        clauses.append("gg.geom && ST_MakeEnvelope(%s, %s, %s, %s, 4326)")
        params.extend(bb)

    # datetime -> event_date range
    date_from, date_to = parse_datetime_param(datetime)
    date_expr = (
        "make_date(r.year, CASE WHEN r.month=0 THEN 6 ELSE r.month END, "
        "CASE WHEN r.day=0 THEN 15 ELSE r.day END)"
    )
    if date_from:
        clauses.append(f"{date_expr} >= %s")
        params.append(date_from)
    if date_to:
        clauses.append(f"{date_expr} <= %s")
        params.append(date_to)

    # CQL filter
    if filter:
        try:
            cql_sql, cql_params = cql_to_sql(filter, CQL_FIELD_MAP)
        except CQLError as e:
            raise HTTPException(400, f"Invalid CQL filter: {e}")
        clauses.append(cql_sql)
        params.extend(cql_params)

    where_extra = (" AND " + " AND ".join(clauses)) if clauses else ""

    count_sql = f"SELECT COUNT(*) AS n {BASE_FROM} {BASE_WHERE} {where_extra};"
    total = fetch_one(count_sql, tuple(params))["n"]

    items_sql = FEATURE_SELECT + where_extra + " ORDER BY event_date LIMIT %s OFFSET %s;"
    rows = fetch_all(items_sql, tuple(params + [limit, offset]))

    features = []
    for r in rows:
        geom = None
        if r.get("geom_json"):
            import json as _json
            geom = _json.loads(r["geom_json"])

        props = {k: v for k, v in r.items() if k not in ("geom_json", "xmin", "ymin", "xmax", "ymax")}
        if props.get("event_date") is not None:
            props["event_date"] = props["event_date"].isoformat()

        features.append({
            "type": "Feature",
            "id": r["feature_id"],
            "geometry": geom,
            "bbox": (
                [r["xmin"], r["ymin"], r["xmax"], r["ymax"]]
                if r.get("xmin") is not None else None
            ),
            "properties": props,
        })

    base_url = str(request.url).split("?")[0]
    links = [
        {"rel": "self", "href": str(request.url)},
        {"rel": "collection", "href": f"/ogc/collections/{COLLECTION_ID}"},
    ]
    if offset + limit < total:
        links.append({"rel": "next", "href": f"{base_url}?limit={limit}&offset={offset + limit}"})
    if offset > 0:
        links.append({"rel": "prev", "href": f"{base_url}?limit={limit}&offset={max(0, offset - limit)}"})

    return {
        "type": "FeatureCollection",
        "numberMatched": total,
        "numberReturned": len(features),
        "features": features,
        "links": links,
    }


@router.get("/collections/{collection_id}/items/{feature_id}")
def get_item(collection_id: str, feature_id: str):
    if collection_id != COLLECTION_ID:
        raise HTTPException(404, "Collection not found")
    try:
        record_id, asset_id = feature_id.split(":", 1)
    except ValueError:
        raise HTTPException(400, "Invalid feature id, expected '<record_id>:<asset_id>'")

    sql = FEATURE_SELECT + " AND d.record_id = %s AND d.asset_id = %s;"
    row = fetch_one(sql, (record_id, asset_id))
    if not row:
        raise HTTPException(404, "Item not found")

    import json as _json
    geom = _json.loads(row["geom_json"]) if row.get("geom_json") else None
    props = {k: v for k, v in row.items() if k not in ("geom_json", "xmin", "ymin", "xmax", "ymax")}
    if props.get("event_date") is not None:
        props["event_date"] = props["event_date"].isoformat()

    return {
        "type": "Feature",
        "id": row["feature_id"],
        "geometry": geom,
        "bbox": (
            [row["xmin"], row["ymin"], row["xmax"], row["ymax"]]
            if row.get("xmin") is not None else None
        ),
        "properties": props,
    }


@router.get("/conformance")
def conformance():
    return {
        "conformsTo": [
            "http://www.opengis.net/spec/ogcapi-features-1/1.0/conf/core",
            "http://www.opengis.net/spec/ogcapi-features-1/1.0/conf/oas30",
            "http://www.opengis.net/spec/ogcapi-features-1/1.0/conf/geojson",
            "http://www.opengis.net/spec/ogcapi-features-3/1.0/conf/filter",
            "http://www.opengis.net/spec/ogcapi-features-3/1.0/conf/cql2-text",
        ]
    }