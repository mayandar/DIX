# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: OGC API - Features (Core, GeoJSON, Filter with CQL2-text)
# shared by the services - port of DIX_4 routers/ogc.py. A service lists
# its collections (SQL, CQL field whitelist, list filters) and mounts
# make_ogc_router() under its prefix, e.g. /dmg/v1/ogc. The geometry of
# every collection is selected through the alias `gg` (geo.layer_data).

import json
from collections.abc import Callable
from dataclasses import dataclass, field

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse

from dix_common.cql import CQLError, cql_to_sql
from dix_common.db import fetch_all, fetch_one

GEOJSON = "application/geo+json"


@dataclass
class ListFilter:
    """A comma separated query parameter matched against one SQL column."""
    column: str
    description: str = ""
    prefix: bool = False                                    # guuid prefix match (descendants included)
    expand: Callable[[list[str]], list[str]] | None = None  # e.g. HIPs with their descendants


@dataclass
class Collection:
    id: str
    title: str
    description: str
    from_sql: str                    # FROM ... JOIN ... (geometry alias gg)
    where_sql: str                   # base condition, without WHERE
    select_sql: str                  # property columns
    id_columns: list[str]            # feature id = these values joined with ':'
    region_sql: str                  # condition taking the region id as its one %s
    fields: dict[str, str]           # CQL queryables -> trusted SQL
    order_by: str
    filters: dict[str, ListFilter] = field(default_factory=dict)
    date_expr: str | None = None  # datetime=YYYY-MM-DD[/YYYY-MM-DD] on this date
    year_range: tuple[str, str] | None = None  # datetime=YYYY[/YYYY] overlapping (ini, end)


def _parse_bbox(bbox: str | None) -> list[float] | None:
    if not bbox:
        return None
    try:
        parts = [float(x) for x in bbox.split(",")]
    except ValueError:
        parts = []
    if len(parts) != 4:
        raise HTTPException(400, "bbox must have 4 comma separated numbers: minx,miny,maxx,maxy")
    return parts


def _parse_interval(value: str | None) -> tuple[str | None, str | None]:
    """'2020-01-01', '2020-01-01/2020-12-31', '../2020-12-31' or '2020-01-01/..'."""
    if not value:
        return None, None
    if "/" in value:
        start, end = value.split("/", 1)
        return (None if start in ("..", "") else start), (None if end in ("..", "") else end)
    return value, value


def _feature(c: Collection, row: dict) -> dict:
    geom = json.loads(row.pop("geom_json")) if row.get("geom_json") else None
    box = [row.pop(k) for k in ("xmin", "ymin", "xmax", "ymax")]
    return {
        "type": "Feature",
        "id": row.pop("feature_id"),
        "geometry": geom,
        "bbox": box if box[0] is not None else None,
        "properties": jsonable_encoder(row),
    }


def _select(c: Collection) -> str:
    fid = " || ':' || ".join(f"COALESCE(({col})::text, '')" for col in c.id_columns)
    return f"""SELECT {fid} AS feature_id, {c.select_sql},
                      ST_AsGeoJSON(gg.geom, 6) AS geom_json,
                      ST_XMin(gg.geom) AS xmin, ST_YMin(gg.geom) AS ymin,
                      ST_XMax(gg.geom) AS xmax, ST_YMax(gg.geom) AS ymax
               {c.from_sql}"""


def _public(request: Request, url: str) -> str:
    """The URL as the client sees it: behind the dashboard proxy (X-Forwarded-Host / -Proto) the links
    point at the dashboard, not at the service's own port, so a GIS client can page through them."""
    host = request.headers.get("x-forwarded-host")
    if not host:
        return url
    proto = request.headers.get("x-forwarded-proto") or request.url.scheme
    own = f"{request.url.scheme}://{request.url.netloc}"
    return f"{proto}://{host}{url[len(own):]}" if url.startswith(own) else url


def make_ogc_router(
    collections: list[Collection],
    title: str,
    description: str,
    default_reg_id: Callable[[], str],
) -> APIRouter:
    """OGC API - Features router (mount with the service prefix + '/ogc')."""
    by_id = {c.id: c for c in collections}
    router = APIRouter(prefix="/ogc", tags=["ogc-api-features"])

    def base(request: Request) -> str:
        return _public(request, str(request.url)).split("/ogc", 1)[0] + "/ogc"

    def get(collection_id: str) -> Collection:
        if collection_id not in by_id:
            raise HTTPException(404, f"Collection '{collection_id}' not found")
        return by_id[collection_id]

    def describe(c: Collection, b: str) -> dict:
        return {
            "id": c.id,
            "title": c.title,
            "description": c.description,
            "itemType": "feature",
            "extent": {"spatial": {"bbox": [[-180, -90, 180, 90]]}, "temporal": {"interval": [[None, None]]}},
            "links": [
                {"rel": "self", "type": "application/json", "href": f"{b}/collections/{c.id}"},
                {"rel": "items", "type": GEOJSON, "href": f"{b}/collections/{c.id}/items"},
                {"rel": "http://www.opengis.net/def/rel/ogc/1.0/queryables", "type": "application/schema+json",
                 "href": f"{b}/collections/{c.id}/queryables"},
            ],
            "filters": {k: f.description for k, f in c.filters.items()},
        }

    @router.get("")
    def landing_page(request: Request):
        """OGC API - Features landing page."""
        b = base(request)
        return {
            "title": title,
            "description": description,
            "links": [
                {"rel": "self", "type": "application/json", "href": b},
                {"rel": "conformance", "type": "application/json", "href": f"{b}/conformance"},
                {"rel": "data", "type": "application/json", "href": f"{b}/collections"},
                {"rel": "service-desc", "type": "application/vnd.oai.openapi+json;version=3.0",
                 "href": str(request.base_url).rstrip("/") + "/openapi.json"},
                {"rel": "service-doc", "type": "text/html", "href": str(request.base_url).rstrip("/") + "/docs"},
            ],
        }

    @router.get("/conformance")
    def conformance():
        """Only what is implemented: no spatial CQL predicates and no IS NULL."""
        return {"conformsTo": [
            "http://www.opengis.net/spec/ogcapi-features-1/1.0/conf/core",
            "http://www.opengis.net/spec/ogcapi-features-1/1.0/conf/oas30",
            "http://www.opengis.net/spec/ogcapi-features-1/1.0/conf/geojson",
            "http://www.opengis.net/spec/ogcapi-features-3/1.0/conf/queryables",
            "http://www.opengis.net/spec/ogcapi-features-3/1.0/conf/features-filter",
            "http://www.opengis.net/spec/cql2/1.0/conf/cql2-text",
            "http://www.opengis.net/spec/cql2/1.0/conf/advanced-comparison-operators",
        ]}

    @router.get("/collections")
    def list_collections(request: Request):
        b = base(request)
        return {"collections": [describe(c, b) for c in collections],
                "links": [{"rel": "self", "type": "application/json", "href": f"{b}/collections"}]}

    @router.get("/collections/{collection_id}")
    def get_collection(collection_id: str, request: Request):
        return describe(get(collection_id), base(request))

    @router.get("/collections/{collection_id}/queryables")
    def queryables(collection_id: str, request: Request):
        """Fields usable in `filter` (CQL2-text)."""
        c = get(collection_id)
        return {
            "$schema": "https://json-schema.org/draft/2020-12/schema",
            "$id": f"{base(request)}/collections/{c.id}/queryables",
            "type": "object",
            "title": c.title,
            "properties": {name: {"title": name} for name in c.fields},
        }

    @router.get("/collections/{collection_id}/items")
    def get_items(
        collection_id: str,
        request: Request,
        bbox: str | None = Query(None, description="minx,miny,maxx,maxy (WGS84)"),
        datetime: str | None = Query(None, description="YYYY-MM-DD[/YYYY-MM-DD] (YYYY[/YYYY] for year ranges); '..' = open"),
        filter: str | None = Query(None, description="CQL2-text, fields from /queryables"),
        reg_id: str | None = Query(None, description="region id(s), comma separated (default: the service's region)"),
        limit: int = Query(100, ge=1, le=2000),
        offset: int = Query(0, ge=0),
    ):
        """GeoJSON features; the collection's list filters (see the collection's `filters`) are extra query parameters."""
        c = get(collection_id)
        # one region or several (comma separated, e.g. "COL,ECU")
        regions = [r.strip().upper() for r in (reg_id or "").split(",") if r.strip()] or [default_reg_id()]
        clauses = [c.where_sql, " OR ".join(f"({c.region_sql})" for _ in regions)]
        params: list = list(regions)
        for name, lf in c.filters.items():
            values = [v.strip() for v in (request.query_params.get(name) or "").split(",") if v.strip()]
            if not values:
                continue
            if lf.expand:
                values = lf.expand(values)
            if lf.prefix:
                clauses.append(f"{lf.column} LIKE ANY(%s)")
                params.append([v.replace("%", "").replace("_", "") + "%" for v in values])
            else:
                clauses.append(f"{lf.column} = ANY(%s)")
                params.append(values)
        box = _parse_bbox(bbox)
        if box:
            clauses.append("gg.geom && ST_MakeEnvelope(%s, %s, %s, %s, 4326)")
            params += box
        start, end = _parse_interval(datetime)
        try:
            if c.year_range:
                if start:
                    clauses.append(f"COALESCE({c.year_range[1]}, {c.year_range[0]}) >= %s")
                    params.append(int(start[:4]))
                if end:
                    clauses.append(f"{c.year_range[0]} <= %s")
                    params.append(int(end[:4]))
            elif c.date_expr:
                if start:
                    clauses.append(f"{c.date_expr} >= %s::date")
                    params.append(start)
                if end:
                    clauses.append(f"{c.date_expr} <= %s::date")
                    params.append(end)
        except ValueError:
            raise HTTPException(400, "datetime must be YYYY[-MM-DD] or an interval of them")
        if filter:
            try:
                sql, cql_params = cql_to_sql(filter, c.fields)
            except CQLError as e:
                raise HTTPException(400, f"Invalid CQL filter: {e}")
            clauses.append(sql)
            params += cql_params
        where = " AND ".join(f"({x})" for x in clauses if x)
        total = fetch_one(f"SELECT count(*) AS n {c.from_sql} WHERE {where}", params)["n"]
        rows = fetch_all(f"{_select(c)} WHERE {where} ORDER BY {c.order_by} LIMIT %s OFFSET %s",
                         params + [limit, offset])
        here = _public(request, str(request.url))
        page = request.url.remove_query_params(["offset"])
        links = [{"rel": "self", "type": GEOJSON, "href": here},
                 {"rel": "collection", "type": "application/json", "href": f"{base(request)}/collections/{c.id}"}]
        if offset + limit < total:
            links.append({"rel": "next", "type": GEOJSON, "href": _public(request, str(page.include_query_params(offset=offset + limit)))})
        if offset > 0:
            links.append({"rel": "prev", "type": GEOJSON, "href": _public(request, str(page.include_query_params(offset=max(0, offset - limit))))})
        return JSONResponse(media_type=GEOJSON, content={
            "type": "FeatureCollection",
            "numberMatched": total,
            "numberReturned": len(rows),
            "features": [_feature(c, r) for r in rows],
            "links": links,
        })

    @router.get("/collections/{collection_id}/items/{feature_id}")
    def get_item(collection_id: str, feature_id: str):
        c = get(collection_id)
        parts = feature_id.split(":", len(c.id_columns) - 1)
        if len(parts) != len(c.id_columns):
            raise HTTPException(400, f"Feature id must have {len(c.id_columns)} part(s) separated by ':'")
        cond = " AND ".join(f"COALESCE(({col})::text, '') = %s" for col in c.id_columns)
        row = fetch_one(f"{_select(c)} WHERE ({c.where_sql}) AND {cond} LIMIT 1", parts)
        if not row:
            raise HTTPException(404, "Feature not found")
        return JSONResponse(media_type=GEOJSON, content=_feature(c, row))

    return router
