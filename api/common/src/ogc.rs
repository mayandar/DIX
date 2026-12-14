// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: OGC API - Features (Core, GeoJSON, Filter with CQL2-text) shared by the services -
// port of dix_common/ogc.py. A service lists its collections (SQL, CQL field whitelist, list
// filters) and mounts `router()` under its prefix, e.g. /dmg/v1/ogc. The geometry of every
// collection is selected through the alias `gg` (geo.layer_data).

use std::collections::HashMap;
use std::sync::Arc;

use axum::Router;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Uri, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use futures::future::BoxFuture;
use serde_json::{Value, json};

use crate::cql::cql_to_sql;
use crate::db::{Db, P, Row};
use crate::web::{ApiError, ApiResult, Q};

pub const GEOJSON: &str = "application/geo+json";

pub type Expander = Arc<dyn Fn(Db, Vec<String>) -> BoxFuture<'static, Vec<String>> + Send + Sync>;

/// A comma separated query parameter matched against one SQL column.
#[derive(Clone)]
pub struct ListFilter {
    pub column: String,
    pub description: String,
    pub prefix: bool,              // guuid prefix match (descendants included)
    pub expand: Option<Expander>, // e.g. HIPs with their descendants
}

#[derive(Clone)]
pub struct Collection {
    pub id: String,
    pub title: String,
    pub description: String,
    pub from_sql: String,       // FROM ... JOIN ... (geometry alias gg)
    pub where_sql: String,      // base condition, without WHERE
    pub select_sql: String,     // property columns
    pub id_columns: Vec<String>, // feature id = these values joined with ':'
    pub region_sql: String,     // condition taking the region id as its one %s
    pub fields: Vec<(String, String)>, // CQL queryables -> trusted SQL (in order)
    pub order_by: String,
    pub filters: Vec<(String, ListFilter)>,
    pub date_expr: Option<String>,            // datetime=YYYY-MM-DD[/YYYY-MM-DD] on this date
    pub year_range: Option<(String, String)>, // datetime=YYYY[/YYYY] overlapping (ini, end)
}

pub struct Ogc {
    pub collections: Vec<Collection>,
    pub title: String,
    pub description: String,
    pub default_reg_id: String,
    pub db: Db,
}

fn parse_bbox(bbox: Option<&str>) -> ApiResult<Option<Vec<f64>>> {
    let Some(b) = bbox.filter(|b| !b.is_empty()) else { return Ok(None) };
    let parts: Vec<f64> = b.split(',').map(|x| x.trim().parse::<f64>()).collect::<Result<_, _>>().unwrap_or_default();
    if parts.len() != 4 {
        return Err(ApiError::bad_request("bbox must have 4 comma separated numbers: minx,miny,maxx,maxy"));
    }
    Ok(Some(parts))
}

fn parse_interval(v: Option<&str>) -> (Option<String>, Option<String>) {
    let Some(v) = v.filter(|v| !v.is_empty()) else { return (None, None) };
    let open = |s: &str| if s == ".." || s.is_empty() { None } else { Some(s.to_string()) };
    match v.split_once('/') {
        Some((a, b)) => (open(a), open(b)),
        None => (Some(v.to_string()), Some(v.to_string())),
    }
}

fn feature(mut row: Row) -> Value {
    let geom = row.shift_remove("geom_json").unwrap_or(Value::Null);
    let bx: Vec<Value> = ["xmin", "ymin", "xmax", "ymax"].iter().map(|k| row.shift_remove(*k).unwrap_or(Value::Null)).collect();
    let id = row.shift_remove("feature_id").unwrap_or(Value::Null);
    json!({
        "type": "Feature",
        "id": id,
        "geometry": geom,
        "bbox": if bx[0].is_null() { Value::Null } else { Value::Array(bx) },
        "properties": row,
    })
}

// Geometries simplified to ~100 m (0.001 degree): every feature repeats its unit's boundary, and a page of
// 100 country-level reference values with Colombia's full outline was 342 MB (it killed the service on 4 GB).
fn select(c: &Collection) -> String {
    let fid = c.id_columns.iter().map(|col| format!("COALESCE(({col})::text, '')")).collect::<Vec<_>>().join(" || ':' || ");
    format!(
        "SELECT {fid} AS feature_id, {},
                ST_AsGeoJSON(ST_SimplifyPreserveTopology(gg.geom, 0.001), 6)::json AS geom_json,
                ST_XMin(gg.geom) AS xmin, ST_YMin(gg.geom) AS ymin,
                ST_XMax(gg.geom) AS xmax, ST_YMax(gg.geom) AS ymax
         {}",
        c.select_sql, c.from_sql
    )
}

/// The request URL as the client sees it: behind the dashboard proxy (X-Forwarded-Host / -Proto)
/// the links point at the dashboard, not at the service's own port.
pub fn public_url(headers: &HeaderMap, uri: &Uri) -> String {
    let h = |k: &str| headers.get(k).and_then(|v| v.to_str().ok()).map(str::to_string);
    let own_host = h(header::HOST.as_str()).unwrap_or_else(|| "localhost".into());
    let path = uri.path_and_query().map(|p| p.as_str().to_string()).unwrap_or_else(|| "/".into());
    match h("x-forwarded-host") {
        Some(host) => format!("{}://{host}{path}", h("x-forwarded-proto").unwrap_or_else(|| "http".into())),
        None => format!("http://{own_host}{path}"),
    }
}

fn base_url(headers: &HeaderMap) -> String {
    let host = headers.get(header::HOST).and_then(|v| v.to_str().ok()).unwrap_or("localhost");
    format!("http://{host}")
}

impl Ogc {
    fn get(&self, id: &str) -> ApiResult<&Collection> {
        self.collections.iter().find(|c| c.id == id).ok_or_else(|| ApiError::not_found(format!("Collection '{id}' not found")))
    }

    fn base(headers: &HeaderMap, uri: &Uri) -> String {
        let url = public_url(headers, uri);
        format!("{}/ogc", url.split("/ogc").next().unwrap_or(&url))
    }

    fn describe(c: &Collection, b: &str) -> Value {
        json!({
            "id": c.id,
            "title": c.title,
            "description": c.description,
            "itemType": "feature",
            "extent": {"spatial": {"bbox": [[-180, -90, 180, 90]]}, "temporal": {"interval": [[null, null]]}},
            "links": [
                {"rel": "self", "type": "application/json", "href": format!("{b}/collections/{}", c.id)},
                {"rel": "items", "type": GEOJSON, "href": format!("{b}/collections/{}/items", c.id)},
                {"rel": "http://www.opengis.net/def/rel/ogc/1.0/queryables", "type": "application/schema+json",
                 "href": format!("{b}/collections/{}/queryables", c.id)}
            ],
            "filters": c.filters.iter().map(|(k, f)| (k.clone(), Value::String(f.description.clone()))).collect::<serde_json::Map<_, _>>(),
        })
    }
}

async fn landing(State(o): State<Arc<Ogc>>, headers: HeaderMap, uri: Uri) -> Response {
    let b = Ogc::base(&headers, &uri);
    let root = base_url(&headers);
    axum::Json(json!({
        "title": o.title,
        "description": o.description,
        "links": [
            {"rel": "self", "type": "application/json", "href": b},
            {"rel": "conformance", "type": "application/json", "href": format!("{b}/conformance")},
            {"rel": "data", "type": "application/json", "href": format!("{b}/collections")},
            {"rel": "service-desc", "type": "application/vnd.oai.openapi+json;version=3.0", "href": format!("{root}/openapi.json")},
            {"rel": "service-doc", "type": "text/html", "href": format!("{root}/docs")}
        ]
    }))
    .into_response()
}

async fn conformance() -> Response {
    axum::Json(json!({"conformsTo": [
        "http://www.opengis.net/spec/ogcapi-features-1/1.0/conf/core",
        "http://www.opengis.net/spec/ogcapi-features-1/1.0/conf/oas30",
        "http://www.opengis.net/spec/ogcapi-features-1/1.0/conf/geojson",
        "http://www.opengis.net/spec/ogcapi-features-3/1.0/conf/queryables",
        "http://www.opengis.net/spec/ogcapi-features-3/1.0/conf/features-filter",
        "http://www.opengis.net/spec/cql2/1.0/conf/cql2-text",
        "http://www.opengis.net/spec/cql2/1.0/conf/advanced-comparison-operators"
    ]}))
    .into_response()
}

async fn collections(State(o): State<Arc<Ogc>>, headers: HeaderMap, uri: Uri) -> Response {
    let b = Ogc::base(&headers, &uri);
    axum::Json(json!({
        "collections": o.collections.iter().map(|c| Ogc::describe(c, &b)).collect::<Vec<_>>(),
        "links": [{"rel": "self", "type": "application/json", "href": format!("{b}/collections")}]
    }))
    .into_response()
}

async fn collection(State(o): State<Arc<Ogc>>, Path(id): Path<String>, headers: HeaderMap, uri: Uri) -> ApiResult<Response> {
    let c = o.get(&id)?;
    Ok(axum::Json(Ogc::describe(c, &Ogc::base(&headers, &uri))).into_response())
}

async fn queryables(State(o): State<Arc<Ogc>>, Path(id): Path<String>, headers: HeaderMap, uri: Uri) -> ApiResult<Response> {
    let c = o.get(&id)?;
    let props: serde_json::Map<String, Value> = c.fields.iter().map(|(n, _)| (n.clone(), json!({"title": n}))).collect();
    Ok(axum::Json(json!({
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "$id": format!("{}/collections/{}/queryables", Ogc::base(&headers, &uri), c.id),
        "type": "object",
        "title": c.title,
        "properties": props,
    }))
    .into_response())
}

fn geojson(v: Value) -> Response {
    ([(header::CONTENT_TYPE, GEOJSON)], serde_json::to_string(&v).unwrap_or_default()).into_response()
}

async fn items(State(o): State<Arc<Ogc>>, Path(id): Path<String>, headers: HeaderMap, uri: Uri, mut q: Q) -> ApiResult<Response> {
    let bbox = q.opt_str("bbox");
    let datetime = q.opt_str("datetime");
    let filter = q.opt_str("filter");
    let reg_id = q.opt_str("reg_id");
    let limit = q.int("limit", 100, Some(1), Some(2000));
    let offset = q.int("offset", 0, Some(0), None);
    q.finish()?;
    let c = o.get(&id)?;
    let mut regions: Vec<String> =
        reg_id.unwrap_or_default().split(',').map(|r| r.trim().to_uppercase()).filter(|r| !r.is_empty()).collect();
    if regions.is_empty() {
        regions.push(o.default_reg_id.clone());
    }
    let mut clauses = vec![c.where_sql.clone(), regions.iter().map(|_| format!("({})", c.region_sql)).collect::<Vec<_>>().join(" OR ")];
    let mut params: Vec<P> = regions.iter().map(P::from).collect();
    for (name, lf) in &c.filters {
        let mut values: Vec<String> =
            q.raw(name).unwrap_or("").split(',').map(|v| v.trim().to_string()).filter(|v| !v.is_empty()).collect();
        if values.is_empty() {
            continue;
        }
        if let Some(expand) = &lf.expand {
            values = expand(o.db.clone(), values).await;
        }
        if lf.prefix {
            clauses.push(format!("{} LIKE ANY(%s)", lf.column));
            params.push(P::TextArr(values.iter().map(|v| format!("{}%", v.replace(['%', '_'], ""))).collect()));
        } else {
            clauses.push(format!("{} = ANY(%s)", lf.column));
            params.push(P::TextArr(values));
        }
    }
    if let Some(b) = parse_bbox(bbox.as_deref())? {
        clauses.push("gg.geom && ST_MakeEnvelope(%s, %s, %s, %s, 4326)".into());
        params.extend(b.into_iter().map(P::Float));
    }
    let (start, end) = parse_interval(datetime.as_deref());
    let bad_dt = || ApiError::bad_request("datetime must be YYYY[-MM-DD] or an interval of them");
    if let Some((ini, fin)) = &c.year_range {
        if let Some(s) = &start {
            clauses.push(format!("COALESCE({fin}, {ini}) >= %s"));
            params.push(P::Int(s.get(..4).and_then(|y| y.parse().ok()).ok_or_else(bad_dt)?));
        }
        if let Some(e) = &end {
            clauses.push(format!("{ini} <= %s"));
            params.push(P::Int(e.get(..4).and_then(|y| y.parse().ok()).ok_or_else(bad_dt)?));
        }
    } else if let Some(d) = &c.date_expr {
        for (v, op) in [(&start, ">="), (&end, "<=")] {
            if let Some(v) = v {
                if chrono::NaiveDate::parse_from_str(v, "%Y-%m-%d").is_err() {
                    return Err(bad_dt());
                }
                clauses.push(format!("{d} {op} %s::date"));
                params.push(P::from(v.as_str()));
            }
        }
    }
    if let Some(f) = filter.filter(|f| !f.is_empty()) {
        let map: HashMap<String, String> = c.fields.iter().cloned().collect();
        let (sql, p) = cql_to_sql(&f, &map).map_err(|e| ApiError::bad_request(format!("Invalid CQL filter: {e}")))?;
        clauses.push(sql);
        params.extend(p);
    }
    let where_ = clauses.iter().filter(|x| !x.is_empty()).map(|x| format!("({x})")).collect::<Vec<_>>().join(" AND ");
    let total = o.db.scalar(&format!("SELECT count(*) AS n {} WHERE {where_}", c.from_sql), &params).await?.as_i64().unwrap_or(0);
    let mut page_params = params.clone();
    page_params.push(P::Int(limit));
    page_params.push(P::Int(offset));
    let rows = o.db.all(&format!("{} WHERE {where_} ORDER BY {} LIMIT %s OFFSET %s", select(c), c.order_by), &page_params).await?;
    let here = public_url(&headers, &uri);
    let page = |off: i64| {
        let mut pairs: Vec<(String, String)> = q.pairs().iter().filter(|(k, _)| k != "offset").cloned().collect();
        pairs.push(("offset".into(), off.to_string()));
        let qs = form_urlencoded::Serializer::new(String::new()).extend_pairs(pairs).finish();
        let path_only = here.split('?').next().unwrap_or(&here).to_string();
        format!("{path_only}?{qs}")
    };
    let mut links = vec![
        json!({"rel": "self", "type": GEOJSON, "href": here}),
        json!({"rel": "collection", "type": "application/json", "href": format!("{}/collections/{}", Ogc::base(&headers, &uri), c.id)}),
    ];
    if offset + limit < total {
        links.push(json!({"rel": "next", "type": GEOJSON, "href": page(offset + limit)}));
    }
    if offset > 0 {
        links.push(json!({"rel": "prev", "type": GEOJSON, "href": page((offset - limit).max(0))}));
    }
    let n = rows.len();
    Ok(geojson(json!({
        "type": "FeatureCollection",
        "numberMatched": total,
        "numberReturned": n,
        "features": rows.into_iter().map(feature).collect::<Vec<_>>(),
        "links": links,
    })))
}

async fn item(State(o): State<Arc<Ogc>>, Path((id, fid)): Path<(String, String)>) -> ApiResult<Response> {
    let c = o.get(&id)?;
    let n = c.id_columns.len();
    let parts: Vec<&str> = fid.splitn(n, ':').collect();
    if parts.len() != n {
        return Err(ApiError::bad_request(format!("Feature id must have {n} part(s) separated by ':'")));
    }
    let cond = c.id_columns.iter().map(|col| format!("COALESCE(({col})::text, '') = %s")).collect::<Vec<_>>().join(" AND ");
    let params: Vec<P> = parts.iter().map(|p| P::from(*p)).collect();
    let row = o.db.one(&format!("{} WHERE ({}) AND {cond} LIMIT 1", select(c), c.where_sql), &params).await?;
    match row {
        Some(r) => Ok(geojson(feature(r))),
        None => Err(ApiError::not_found("Feature not found")),
    }
}

/// OGC API - Features routes at `<prefix>/ogc/...`.
pub fn router(prefix: &str, ogc: Arc<Ogc>) -> Router {
    let p = format!("{prefix}/ogc");
    Router::new()
        .route(&p, get(landing))
        .route(&format!("{p}/conformance"), get(conformance))
        .route(&format!("{p}/collections"), get(collections))
        .route(&format!("{p}/collections/{{collection_id}}"), get(collection))
        .route(&format!("{p}/collections/{{collection_id}}/queryables"), get(queryables))
        .route(&format!("{p}/collections/{{collection_id}}/items"), get(items))
        .route(&format!("{p}/collections/{{collection_id}}/items/{{feature_id}}"), get(item))
        .with_state(ogc)
}
