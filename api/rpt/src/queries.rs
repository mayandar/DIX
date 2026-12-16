// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Reports SQL (schema rpt) - reports with their sections, queries, results, scenarios
// and citations (read and write, including the automatic-mode sync); formula functions; calculators.
// Region scoping uses rpt.rp_report_regions (no rows = every region); reports.regions is kept in step
// for DIX_4. Child rows go with their parent (FK cascades).

use std::collections::HashMap;

use dix_common::db::{Db, DbError, DbResult, P, Row, all_on, execute_on, one_on};
use dix_common::params;
use dix_common::sql::regions_of;
use indexmap::IndexMap;
use serde_json::{Map, Value, json};

use crate::periods;

const REPORT_REGION_FILTER: &str = "(NOT EXISTS (SELECT 1 FROM rpt.rp_report_regions x WHERE x.rep_id = r.rep_id)
    OR EXISTS (SELECT 1 FROM rpt.rp_report_regions x WHERE x.rep_id = r.rep_id AND x.region_id = %s))";

const DETAIL_SQL: &str = "SELECT d.*, r.name AS ref_name, f.name AS fnc_name
    FROM rpt.rpscen_details d
    LEFT JOIN ref.reference r ON r.ref_id = d.ref_id
    LEFT JOIN rpt.rp_functions f ON f.fnc_id = d.fnc_id";

pub fn s(r: &Row, k: &str) -> Option<String> {
    r.get(k).and_then(Value::as_str).map(str::to_string)
}

fn sv(v: &Value, k: &str) -> String {
    v.get(k).and_then(Value::as_str).unwrap_or("").to_string()
}

pub async fn list_reports(db: &Db, reg_id: &str) -> DbResult<Vec<Row>> {
    db.all(
        &format!(
            "SELECT r.rep_id, r.title, r.author, r.owner, r.summary, r.status, r.report_type, r.updated,
                   COALESCE((SELECT array_agg(x.region_id) FROM rpt.rp_report_regions x WHERE x.rep_id = r.rep_id), '{{}}') AS regions,
                   (SELECT count(*) FROM rpt.rpsections s WHERE s.rep_id = r.rep_id) AS sections
            FROM rpt.reports r WHERE {}
            ORDER BY r.updated DESC NULLS LAST, r.title",
            REPORT_REGION_FILTER.replace("x.region_id = %s", "x.region_id = ANY(%s)")
        ),
        &params![regions_of(reg_id)],
    )
    .await
}

/// Published reports (status "Published", case ignored) for any of the regions, newest first: the
/// list anyone sees without signing in. has_page: its web page (graphs and maps as images) is stored
/// and current (made after the report's last change).
pub async fn list_published(db: &Db, regions: &[String]) -> DbResult<Vec<Row>> {
    db.all(
        "SELECT r.rep_id, r.title, r.author, r.summary, coalesce(p.published_at, r.updated) AS published_at,
                (p.rep_id IS NOT NULL AND r.updated <= p.published_at) AS has_page,
                COALESCE((SELECT array_agg(x.region_id) FROM rpt.rp_report_regions x WHERE x.rep_id = r.rep_id), '{}') AS regions
         FROM rpt.reports r LEFT JOIN rpt.rp_published p USING (rep_id)
         WHERE lower(r.status) = 'published'
           AND (NOT EXISTS (SELECT 1 FROM rpt.rp_report_regions x WHERE x.rep_id = r.rep_id)
                OR EXISTS (SELECT 1 FROM rpt.rp_report_regions x WHERE x.rep_id = r.rep_id AND x.region_id = ANY(%s)))
         ORDER BY coalesce(p.published_at, r.updated) DESC NULLS LAST, r.title",
        &[P::from(regions.to_vec())],
    )
    .await
}

/// A published report's stored page: None when the report is not published, Some(None) when it is
/// but has no page, or only one older than its last change (sections, queries, results, texts: every
/// edit updates reports.updated), so that readers never get an outdated version.
pub async fn published_page(db: &Db, rep_id: &str) -> DbResult<Option<Option<String>>> {
    Ok(db
        .one(
            "SELECT CASE WHEN r.updated <= p.published_at THEN p.html END AS html
             FROM rpt.reports r LEFT JOIN rpt.rp_published p USING (rep_id) WHERE r.rep_id = %s AND lower(r.status) = 'published'",
            &params![rep_id],
        )
        .await?
        .map(|r| r.get("html").and_then(Value::as_str).map(str::to_string)))
}

/// Publishes the report: its page stored (replacing an earlier one) and status Published.
pub async fn publish(db: &Db, rep_id: &str, html: &str, by: &str) -> DbResult<()> {
    let mut client = db.client().await?;
    let tx = client.transaction().await?;
    execute_on(
        &tx,
        "INSERT INTO rpt.rp_published (rep_id, html, published_by) VALUES (%s, %s, %s)
         ON CONFLICT (rep_id) DO UPDATE SET html = EXCLUDED.html, published_at = now(), published_by = EXCLUDED.published_by",
        &params![rep_id, html, by],
    )
    .await?;
    execute_on(&tx, "UPDATE rpt.reports SET status = 'Published', updated = now() WHERE rep_id = %s", &params![rep_id]).await?;
    tx.commit().await?;
    Ok(())
}

/// Back to a draft: the page removed, status Draft.
pub async fn unpublish(db: &Db, rep_id: &str) -> DbResult<()> {
    db.execute("DELETE FROM rpt.rp_published WHERE rep_id = %s", &params![rep_id]).await?;
    db.execute("UPDATE rpt.reports SET status = 'Draft', updated = now() WHERE rep_id = %s", &params![rep_id]).await?;
    Ok(())
}

/// The report tree: sections (by order) -> queries -> results, and scenarios with their detail.
pub async fn get_report(db: &Db, rep_id: &str) -> DbResult<Option<Value>> {
    let Some(mut rep) = db.one("SELECT * FROM rpt.reports WHERE rep_id = %s", &params![rep_id]).await? else { return Ok(None) };
    let regions: Vec<Value> = db
        .all("SELECT region_id FROM rpt.rp_report_regions WHERE rep_id = %s ORDER BY 1", &params![rep_id])
        .await?
        .into_iter()
        .map(|r| r.get("region_id").cloned().unwrap_or(Value::Null))
        .collect();
    rep.insert("regions".into(), Value::Array(regions));
    // its public web page is stored (Published reports without one are shown built on the fly), and when
    let page = db
        .one(
            "SELECT p.published_at, r.updated <= p.published_at AS current FROM rpt.rp_published p JOIN rpt.reports r USING (rep_id) WHERE p.rep_id = %s",
            &params![rep_id],
        )
        .await?;
    let has_page = page.as_ref().and_then(|p| p.get("current")).and_then(Value::as_bool).unwrap_or(false);
    rep.insert("has_page".into(), Value::Bool(has_page));
    rep.insert("published_at".into(), page.as_ref().and_then(|p| p.get("published_at")).cloned().unwrap_or(Value::Null));
    let mut sections = db.all("SELECT * FROM rpt.rpsections WHERE rep_id = %s ORDER BY \"order\" NULLS LAST, sct_id", &params![rep_id]).await?;
    let sct_ids: Vec<String> = sections.iter().filter_map(|x| s(x, "sct_id")).collect();
    let mut queries = db.all("SELECT * FROM rpt.rpqueries WHERE sct_id = ANY(%s) ORDER BY qry_id", &params![sct_ids.clone()]).await?;
    let qry_ids: Vec<String> = queries.iter().filter_map(|x| s(x, "qry_id")).collect();
    let results = db.all("SELECT * FROM rpt.rpresults WHERE qry_id = ANY(%s) ORDER BY res_id", &params![qry_ids]).await?;
    let mut scenarios = db.all("SELECT * FROM rpt.rpscenarios WHERE sct_id = ANY(%s) ORDER BY sce_id", &params![sct_ids]).await?;
    let sce_ids: Vec<String> = scenarios.iter().filter_map(|x| s(x, "sce_id")).collect();
    let details = db.all(&format!("{DETAIL_SQL} WHERE d.sce_id = ANY(%s) ORDER BY d.scd_id DESC"), &params![sce_ids]).await?;
    for q in queries.iter_mut() {
        let id = s(q, "qry_id");
        q.insert("results".into(), json!(results.iter().filter(|r| s(r, "qry_id") == id).collect::<Vec<_>>()));
    }
    for sc in scenarios.iter_mut() {
        let id = s(sc, "sce_id");
        sc.insert("detail".into(), details.iter().find(|d| s(d, "sce_id") == id).map(|d| Value::Object(d.clone())).unwrap_or(Value::Null));
    }
    for sec in sections.iter_mut() {
        let id = s(sec, "sct_id");
        sec.insert("queries".into(), json!(queries.iter().filter(|q| s(q, "sct_id") == id).collect::<Vec<_>>()));
        sec.insert("scenarios".into(), json!(scenarios.iter().filter(|x| s(x, "sct_id") == id).collect::<Vec<_>>()));
    }
    rep.insert("sections".into(), json!(sections));
    rep.insert("citations".into(), json!(db.all("SELECT * FROM rpt.rpcitations WHERE rep_id = %s ORDER BY cit_id", &params![rep_id]).await?));
    let mut v = Value::Object(rep);
    let auto = auto_citations(db, &v).await?;
    v["auto_citations"] = json!(auto);
    Ok(Some(v))
}

fn period(query: &Value) -> String {
    let a = query.get("date_from").and_then(Value::as_str).filter(|x| !x.is_empty());
    let b = query.get("date_to").and_then(Value::as_str).filter(|x| !x.is_empty());
    if a.is_none() && b.is_none() {
        return "all dates".into();
    }
    let cut = |x: Option<&str>, d: &str| x.map(|x| x.chars().take(10).collect::<String>()).filter(|x| !x.is_empty()).unwrap_or(d.to_string());
    format!("{} to {}", cut(a, "the first record"), cut(b, "the latest record"))
}

/// (text, url): a citation that is only a link becomes the url.
fn url_or_text(c: Option<&str>) -> (Option<String>, Option<String>) {
    let c = c.unwrap_or("").trim();
    if c.is_empty() {
        return (None, None);
    }
    if (c.starts_with("http://") || c.starts_with("https://")) && !c.contains(' ') {
        return (None, Some(c.into()));
    }
    (Some(c.into()), None)
}

/// Citations the report's content implies, derived every time (never stored): the DesInventar /
/// DELTA methodology and the DIX database of each region queried, with the queries' periods, then
/// the citation of every function and reference dataset its scenarios use, the reference dataset
/// each query is shown with (its view's second variable) and the land cover source of the dasymetric
/// layer a query's map was spread over (the view's `map.dsm_source`, kept when it was captured).
pub async fn auto_citations(db: &Db, rep: &Value) -> DbResult<Vec<Value>> {
    let default = rep["regions"].as_array().and_then(|a| a.first()).and_then(Value::as_str).map(str::to_string);
    let mut periods: IndexMap<String, Vec<String>> = IndexMap::new();
    let (mut fnc_ids, mut ref_ids): (Vec<String>, Vec<String>) = (vec![], vec![]);
    let mut dsm_sources: Vec<Value> = vec![];
    for sec in rep["sections"].as_array().into_iter().flatten() {
        for x in sec["queries"].as_array().into_iter().flatten() {
            let query = x.get("query").filter(|q| q.is_object()).cloned().unwrap_or(json!({}));
            let reg = query.get("reg_id").and_then(Value::as_str).filter(|r| !r.is_empty()).map(str::to_string).or(default.clone());
            if let Some(reg) = reg {
                let p = period(&query);
                let list = periods.entry(reg).or_default();
                if !list.contains(&p) {
                    list.push(p);
                }
            }
            let view = query.get("view").filter(|v| v.is_object()).cloned().unwrap_or(json!({}));
            // the reference dataset shown with the query (map circles, graphs' second axis)
            if let Some(r) = view["reference"]["ref_id"].as_str().filter(|r| !r.is_empty()) {
                ref_ids.push(r.into());
            }
            // the dasymetric layer its map was spread over
            let m = &view["map"];
            if crate::truthy(&m["concentration"]) && m["dsm_source"].is_object() {
                let src = &m["dsm_source"];
                let name = src["name"].as_str().unwrap_or("").trim();
                let citation = src["citation"].as_str().unwrap_or("").trim();
                if !name.is_empty() || !citation.is_empty() {
                    let period = src["period"].as_str().filter(|p| !p.is_empty()).map(|p| format!(" ({p})")).unwrap_or_default();
                    let text = format!("Dasymetric layer: land cover {}{period}{}", if name.is_empty() { "source" } else { name },
                        if citation.is_empty() { String::new() } else { format!(": {citation}") });
                    let url = src["url"].as_str().or(src["data_url"].as_str()).filter(|u| !u.is_empty()).map(|u| json!(u)).unwrap_or(Value::Null);
                    let c = json!({"kind": "dasymetric", "url": url, "citation": text});
                    if !dsm_sources.contains(&c) {
                        dsm_sources.push(c);
                    }
                }
            }
        }
        for c in sec["scenarios"].as_array().into_iter().flatten() {
            let d = c.get("detail").filter(|d| d.is_object()).cloned().unwrap_or(json!({}));
            if let Some(f) = d.get("fnc_id").and_then(Value::as_str).filter(|f| !f.is_empty()) {
                fnc_ids.push(f.into());
            }
            let refs: Vec<String> = d["links"]["refs"].as_object().map(|m| m.values().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default();
            if !refs.is_empty() {
                ref_ids.extend(refs);
            } else if let Some(r) = d.get("ref_id").and_then(Value::as_str).filter(|r| !r.is_empty()) {
                ref_ids.push(r.into());
            }
        }
    }
    let mut out = vec![];
    if !periods.is_empty() {
        out.push(json!({
            "kind": "methodology",
            "citation": "UNDRR, DesInventar Sendai / DELTA Resilience methodology for disaster loss and damage \
accounting: records of disaster events by hazard, place and date, with their human effects, \
damaged and destroyed assets and economic losses, aligned with the Sendai Framework indicators",
            "url": "https://www.desinventar.net/",
        }));
        let regs: Vec<String> = periods.keys().cloned().collect();
        let names: HashMap<String, String> = db
            .all("SELECT region_id, name FROM geo.region WHERE region_id = ANY(%s)", &params![regs])
            .await?
            .into_iter()
            .filter_map(|r| Some((s(&r, "region_id")?, s(&r, "name").unwrap_or_default())))
            .collect();
        for (reg, ps) in &periods {
            let mut ps = ps.clone();
            ps.sort();
            out.push(json!({"kind": "database", "url": null, "citation": format!(
                "DIX disaster loss database, {} ({reg}), records from DesInventar and DELTA Resilience; period of the queries: {}",
                names.get(reg).cloned().unwrap_or(reg.clone()), ps.join("; "))}));
        }
    }
    let uniq = |v: Vec<String>| -> Vec<String> {
        let mut out: Vec<String> = vec![];
        for x in v {
            if !out.contains(&x) {
                out.push(x);
            }
        }
        out
    };
    for f in db.all("SELECT fnc_id, name, citation FROM rpt.rp_functions WHERE fnc_id = ANY(%s) ORDER BY name", &params![uniq(fnc_ids)]).await? {
        let (text, url) = url_or_text(f.get("citation").and_then(Value::as_str));
        let name = s(&f, "name").unwrap_or_else(|| "None".into());
        out.push(json!({"kind": "function", "url": url, "citation": format!("Function \"{name}\"{}", text.map(|t| format!(": {t}")).unwrap_or_default())}));
    }
    for r in db.all("SELECT ref_id, name, citation FROM ref.reference WHERE ref_id = ANY(%s) ORDER BY name", &params![uniq(ref_ids)]).await? {
        let (text, url) = url_or_text(r.get("citation").and_then(Value::as_str));
        out.push(json!({"kind": "reference", "url": url, "citation": format!(
            "Reference dataset \"{}\" ({}){}", s(&r, "name").unwrap_or_default(), s(&r, "ref_id").unwrap_or_default(),
            text.map(|t| format!(": {t}")).unwrap_or_default())}));
    }
    out.extend(dsm_sources);
    Ok(out)
}

// ------------------------------------------------------- authoring writes

/// prefix + 10 random hex characters (uuid4().hex[:10]).
pub fn gen_id(prefix: &str) -> String {
    format!("{prefix}{}", &uuid::Uuid::new_v4().simple().to_string()[..10])
}

/// table and key come from code, never from a request.
pub async fn exists(db: &Db, table: &str, key: &str, value: &str) -> DbResult<bool> {
    Ok(db.one(&format!("SELECT 1 FROM rpt.{table} WHERE {key} = %s"), &params![value]).await?.is_some())
}

/// rep_id owning a section / query / result / scenario / citation.
pub async fn report_of(db: &Db, table: &str, value: &str) -> DbResult<Option<String>> {
    let sql = match table {
        "rpsections" => "SELECT rep_id FROM rpt.rpsections WHERE sct_id = %s",
        "rpqueries" => "SELECT s.rep_id FROM rpt.rpqueries q JOIN rpt.rpsections s USING (sct_id) WHERE q.qry_id = %s",
        "rpresults" => {
            "SELECT s.rep_id FROM rpt.rpresults r JOIN rpt.rpqueries q USING (qry_id)
                        JOIN rpt.rpsections s USING (sct_id) WHERE r.res_id = %s"
        }
        "rpscenarios" => "SELECT s.rep_id FROM rpt.rpscenarios c JOIN rpt.rpsections s USING (sct_id) WHERE c.sce_id = %s",
        _ => "SELECT rep_id FROM rpt.rpcitations WHERE cit_id = %s",
    };
    Ok(db.one(sql, &params![value]).await?.and_then(|r| s(&r, "rep_id")))
}

/// A report's owner: None when there is no such report, Some(None) for one made before owners.
pub async fn report_owner(db: &Db, rep_id: &str) -> DbResult<Option<Option<String>>> {
    Ok(db.one("SELECT owner FROM rpt.reports WHERE rep_id = %s", &params![rep_id]).await?.map(|r| s(&r, "owner")))
}

pub async fn set_owner(db: &Db, rep_id: &str, owner: &str) -> DbResult<()> {
    db.execute("UPDATE rpt.reports SET owner = %s WHERE rep_id = %s", &params![owner, rep_id]).await?;
    Ok(())
}

/// Whether the report an item belongs to (`reports` itself or any of its tables) is published:
/// then only its header (PUT /reports/{id}) changes, until it is set back to Draft.
pub async fn is_published(db: &Db, table: &str, value: &str) -> DbResult<bool> {
    let rep_id = if table == "reports" { Some(value.to_string()) } else { report_of(db, table, value).await? };
    let Some(rep_id) = rep_id else { return Ok(false) };
    Ok(db.one("SELECT 1 FROM rpt.reports WHERE rep_id = %s AND lower(status) = 'published'", &params![rep_id]).await?.is_some())
}

async fn touch<C: deadpool_postgres::GenericClient>(c: &C, rep_id: Option<&str>) -> DbResult<()> {
    if let Some(r) = rep_id {
        execute_on(c, "UPDATE rpt.reports SET updated = now() WHERE rep_id = %s", &params![r]).await?;
    }
    Ok(())
}

async fn touch_of(db: &Db, table: &str, id: &str) -> DbResult<()> {
    let rep = report_of(db, table, id).await?;
    touch(&db.client().await?, rep.as_deref()).await
}

fn jsonb_or_null(v: Option<&Value>) -> P {
    match v {
        Some(x) if !x.is_null() => P::Json(x.clone()),
        _ => P::Null,
    }
}

/// Insert (create) or update a report; `regions` is replaced only when given.
pub async fn save_report(db: &Db, rep_id: &str, body: &Map<String, Value>, create: bool) -> DbResult<Option<Value>> {
    let cols = ["title", "author", "summary", "status", "report_type", "options"];
    let values: Vec<P> = cols.iter().map(|c| if *c == "options" { jsonb_or_null(body.get(*c)) } else { P::Json(body.get(*c).cloned().unwrap_or(Value::Null)) }).collect();
    let mut client = db.client().await?;
    let tx = client.transaction().await?;
    if create {
        let mut p = params![rep_id];
        p.extend(values);
        p.push(P::Json(body.get("owner").cloned().unwrap_or(Value::Null)));
        execute_on(
            &tx,
            &format!("INSERT INTO rpt.reports (rep_id, {}, owner, updated) VALUES (%s, {}, %s, now())", cols.join(", "), vec!["%s"; cols.len()].join(", ")),
            &p,
        )
        .await?;
    } else {
        let mut p = values;
        p.push(P::from(rep_id));
        execute_on(
            &tx,
            &format!("UPDATE rpt.reports SET {}, updated = now() WHERE rep_id = %s", cols.iter().map(|c| format!("{c} = %s")).collect::<Vec<_>>().join(", ")),
            &p,
        )
        .await?;
    }
    if let Some(Value::Array(regions)) = body.get("regions") {
        execute_on(&tx, "DELETE FROM rpt.rp_report_regions WHERE rep_id = %s", &params![rep_id]).await?;
        let names: Vec<String> = regions.iter().filter_map(|r| r.as_str().map(str::to_string)).collect();
        for r in &names {
            execute_on(&tx, "INSERT INTO rpt.rp_report_regions (rep_id, region_id) VALUES (%s, %s)", &params![rep_id, r.as_str()]).await?;
        }
        let joined = names.join(",");
        execute_on(&tx, "UPDATE rpt.reports SET regions = %s WHERE rep_id = %s", &params![(!joined.is_empty()).then_some(joined), rep_id]).await?;
    }
    tx.commit().await.map_err(DbError::from)?;
    get_report(db, rep_id).await
}

/// Deletes a report / section / query / result / scenario / citation (children cascade).
pub async fn delete_row(db: &Db, table: &str, key: &str, value: &str) -> DbResult<()> {
    let rep_id = if table == "reports" { Some(value.to_string()) } else { report_of(db, table, value).await? };
    let mut client = db.client().await?;
    let tx = client.transaction().await?;
    execute_on(&tx, &format!("DELETE FROM rpt.{table} WHERE {key} = %s"), &params![value]).await?;
    if table == "reports" {
        // its search chunks have no foreign key
        execute_on(&tx, "DELETE FROM rpt.rp_embeddings WHERE rep_id = %s", &params![value]).await?;
    } else {
        touch(&tx, rep_id.as_deref()).await?;
    }
    tx.commit().await.map_err(DbError::from)?;
    Ok(())
}

pub async fn create_section(db: &Db, rep_id: &str, sct_id: &str, body: &Map<String, Value>) -> DbResult<Option<Row>> {
    let mut client = db.client().await?;
    let tx = client.transaction().await?;
    execute_on(
        &tx,
        "INSERT INTO rpt.rpsections (sct_id, rep_id, subtitle, observation, layout, \"order\")
               VALUES (%s, %s, %s, %s, %s,
                       (SELECT COALESCE(max(\"order\"), -1) + 1 FROM rpt.rpsections WHERE rep_id = %s))",
        &params![sct_id, rep_id, P::Json(body.get("subtitle").cloned().unwrap_or(Value::Null)), P::Json(body.get("observation").cloned().unwrap_or(Value::Null)), jsonb_or_null(body.get("layout")), rep_id],
    )
    .await?;
    touch(&tx, Some(rep_id)).await?;
    tx.commit().await.map_err(DbError::from)?;
    db.one("SELECT * FROM rpt.rpsections WHERE sct_id = %s", &params![sct_id]).await
}

/// Updates only the fields present in body (subtitle, observation, layout).
pub async fn update_section(db: &Db, sct_id: &str, body: &Map<String, Value>) -> DbResult<Option<Row>> {
    let (mut sets, mut p) = (vec![], vec![]);
    for c in ["subtitle", "observation", "layout"] {
        if let Some(v) = body.get(c) {
            sets.push(format!("{c} = %s"));
            p.push(if c == "layout" { jsonb_or_null(Some(v)) } else { P::Json(v.clone()) });
        }
    }
    let rep = report_of(db, "rpsections", sct_id).await?;
    let mut client = db.client().await?;
    let tx = client.transaction().await?;
    if !sets.is_empty() {
        p.push(P::from(sct_id));
        execute_on(&tx, &format!("UPDATE rpt.rpsections SET {} WHERE sct_id = %s", sets.join(", ")), &p).await?;
    }
    touch(&tx, rep.as_deref()).await?;
    tx.commit().await.map_err(DbError::from)?;
    db.one("SELECT * FROM rpt.rpsections WHERE sct_id = %s", &params![sct_id]).await
}

/// Swap `order` with the neighbour above or below; false at either end.
pub async fn move_section(db: &Db, sct_id: &str, direction: &str) -> DbResult<bool> {
    let mut client = db.client().await?;
    let tx = client.transaction().await?;
    let sct = one_on(&tx, "SELECT rep_id, \"order\" FROM rpt.rpsections WHERE sct_id = %s FOR UPDATE", &params![sct_id]).await?.unwrap_or_default();
    let (cmp, sort) = if direction == "up" { ("<", "DESC") } else { (">", "ASC") };
    let other = one_on(
        &tx,
        &format!("SELECT sct_id, \"order\" FROM rpt.rpsections WHERE rep_id = %s AND \"order\" {cmp} %s ORDER BY \"order\" {sort} LIMIT 1"),
        &[P::Json(sct.get("rep_id").cloned().unwrap_or(Value::Null)), P::Json(sct.get("order").cloned().unwrap_or(Value::Null))],
    )
    .await?;
    let Some(other) = other else { return Ok(false) };
    execute_on(&tx, "UPDATE rpt.rpsections SET \"order\" = %s WHERE sct_id = %s", &[P::Json(other["order"].clone()), P::from(sct_id)]).await?;
    execute_on(&tx, "UPDATE rpt.rpsections SET \"order\" = %s WHERE sct_id = %s", &[P::Json(sct["order"].clone()), P::Json(other["sct_id"].clone())]).await?;
    touch(&tx, sct.get("rep_id").and_then(Value::as_str)).await?;
    tx.commit().await.map_err(DbError::from)?;
    Ok(true)
}

/// Insert when sct_id is given, else update (the query definition only when given).
pub async fn save_query(db: &Db, qry_id: &str, body: &Map<String, Value>, sct_id: Option<&str>) -> DbResult<Option<Row>> {
    let name = P::Json(body.get("name").cloned().unwrap_or(Value::Null));
    let desc = P::Json(body.get("description").cloned().unwrap_or(Value::Null));
    let mut client = db.client().await?;
    let tx = client.transaction().await?;
    match (sct_id, body.get("query").filter(|q| !q.is_null())) {
        (Some(sct), q) => {
            execute_on(
                &tx,
                "INSERT INTO rpt.rpqueries (qry_id, sct_id, name, description, query) VALUES (%s, %s, %s, %s, %s)",
                &[P::from(qry_id), P::from(sct), name, desc, P::Json(q.cloned().unwrap_or(Value::Null))],
            )
            .await?;
        }
        (None, Some(q)) => {
            execute_on(&tx, "UPDATE rpt.rpqueries SET name = %s, description = %s, query = %s WHERE qry_id = %s", &[name, desc, P::Json(q.clone()), P::from(qry_id)]).await?;
        }
        (None, None) => {
            execute_on(&tx, "UPDATE rpt.rpqueries SET name = %s, description = %s WHERE qry_id = %s", &[name, desc, P::from(qry_id)]).await?;
        }
    }
    let rep = one_on(&tx, "SELECT rep_id FROM rpt.rpsections WHERE sct_id = (SELECT sct_id FROM rpt.rpqueries WHERE qry_id = %s)", &params![qry_id]).await?;
    touch(&tx, rep.as_ref().and_then(|r| r.get("rep_id")).and_then(Value::as_str)).await?;
    tx.commit().await.map_err(DbError::from)?;
    get_query(db, qry_id).await
}

pub async fn get_query(db: &Db, qry_id: &str) -> DbResult<Option<Row>> {
    db.one("SELECT * FROM rpt.rpqueries WHERE qry_id = %s", &params![qry_id]).await
}

pub async fn save_result(db: &Db, res_id: &str, body: &Map<String, Value>, qry_id: Option<&str>) -> DbResult<Option<Row>> {
    let name = P::Json(body.get("name").cloned().unwrap_or(Value::Null));
    let desc = P::Json(body.get("description").cloned().unwrap_or(Value::Null));
    let style = P::Json(body.get("style").cloned().unwrap_or(Value::Null));
    match qry_id {
        Some(q) => db.execute("INSERT INTO rpt.rpresults (res_id, qry_id, name, description, style) VALUES (%s, %s, %s, %s, %s)", &[P::from(res_id), P::from(q), name, desc, style]).await?,
        None => db.execute("UPDATE rpt.rpresults SET name = %s, description = %s, style = %s WHERE res_id = %s", &[name, desc, style, P::from(res_id)]).await?,
    };
    touch_of(db, "rpresults", res_id).await?;
    get_result(db, res_id).await
}

/// A result with its query (the result's data is always recomputed from the query, never stored).
pub async fn get_result(db: &Db, res_id: &str) -> DbResult<Option<Row>> {
    let Some(mut row) = db.one("SELECT * FROM rpt.rpresults WHERE res_id = %s", &params![res_id]).await? else { return Ok(None) };
    let q = get_query(db, &s(&row, "qry_id").unwrap_or_default()).await?;
    row.insert("query_row".into(), q.map(Value::Object).unwrap_or(Value::Null));
    Ok(Some(row))
}

pub async fn save_scenario(db: &Db, sce_id: &str, body: &Map<String, Value>, sct_id: Option<&str>) -> DbResult<Option<Row>> {
    let name = P::Json(body.get("name").cloned().unwrap_or(Value::Null));
    let desc = P::Json(body.get("description").cloned().unwrap_or(Value::Null));
    match sct_id {
        Some(sct) => db.execute("INSERT INTO rpt.rpscenarios (sce_id, sct_id, name, description) VALUES (%s, %s, %s, %s)", &[P::from(sce_id), P::from(sct), name, desc]).await?,
        None => db.execute("UPDATE rpt.rpscenarios SET name = %s, description = %s WHERE sce_id = %s", &[name, desc, P::from(sce_id)]).await?,
    };
    touch_of(db, "rpscenarios", sce_id).await?;
    get_scenario(db, sce_id).await
}

pub async fn get_scenario(db: &Db, sce_id: &str) -> DbResult<Option<Row>> {
    let Some(mut sce) = db.one("SELECT * FROM rpt.rpscenarios WHERE sce_id = %s", &params![sce_id]).await? else { return Ok(None) };
    let d = db.one(&format!("{DETAIL_SQL} WHERE d.sce_id = %s ORDER BY d.scd_id DESC LIMIT 1"), &params![sce_id]).await?;
    sce.insert("detail".into(), d.map(Value::Object).unwrap_or(Value::Null));
    Ok(Some(sce))
}

/// A scenario links one reference or one function: the detail is replaced, never appended.
pub async fn set_scenario_detail(db: &Db, sce_id: &str, body: &Map<String, Value>) -> DbResult<Value> {
    {
        let mut client = db.client().await?;
        let tx = client.transaction().await?;
        execute_on(&tx, "DELETE FROM rpt.rpscen_details WHERE sce_id = %s", &params![sce_id]).await?;
        execute_on(
            &tx,
            "INSERT INTO rpt.rpscen_details (scd_id, sce_id, ref_id, fnc_id, links) VALUES (%s, %s, %s, %s, %s)",
            &[
                P::Text(gen_id(&format!("{sce_id}_d_"))),
                P::from(sce_id),
                P::Json(body.get("ref_id").cloned().unwrap_or(Value::Null)),
                P::Json(body.get("fnc_id").cloned().unwrap_or(Value::Null)),
                P::Json(body.get("links").cloned().unwrap_or(Value::Null)),
            ],
        )
        .await?;
        tx.commit().await.map_err(DbError::from)?;
    }
    touch_of(db, "rpscenarios", sce_id).await?;
    Ok(get_scenario(db, sce_id).await?.and_then(|s| s.get("detail").cloned()).unwrap_or(Value::Null))
}

pub async fn reference_names(db: &Db, ref_ids: Vec<String>) -> DbResult<HashMap<String, String>> {
    Ok(db
        .all("SELECT ref_id, name FROM ref.reference WHERE ref_id = ANY(%s)", &params![ref_ids])
        .await?
        .into_iter()
        .filter_map(|r| Some((s(&r, "ref_id")?, s(&r, "name").unwrap_or_default())))
        .collect())
}

/// Reference datasets with values for the given places: at the place or below it (`places_own`) or
/// only at an ancestor (counted in `places` too).
pub async fn reference_coverage(db: &Db, places: Vec<String>) -> DbResult<Vec<Row>> {
    db.all(
        "WITH p AS (SELECT DISTINCT unnest(%s::text[]) AS geo_id),
           cov AS (
               SELECT r.ref_id, count(*) FILTER (WHERE o.own) AS places_own, count(*) AS places
               FROM ref.reference r CROSS JOIN p
               CROSS JOIN LATERAL (SELECT EXISTS (
                   SELECT 1 FROM ref.ref_items i
                   WHERE i.ref_id = r.ref_id AND i.geogra_id >= p.geo_id AND i.geogra_id < p.geo_id || 'z') AS own) o
               WHERE o.own
                  OR EXISTS (SELECT 1 FROM ref.ref_items i
                             WHERE i.ref_id = r.ref_id
                               AND i.geogra_id = ANY(ARRAY(SELECT left(p.geo_id, n * 5)
                                                           FROM generate_series(1, length(p.geo_id) / 5 - 1) n)))
               GROUP BY r.ref_id)
           SELECT r.ref_id, r.name, r.description, r.metric, r.reftype, cov.places_own, cov.places
           FROM cov JOIN ref.reference r USING (ref_id)
           ORDER BY cov.places_own DESC, cov.places DESC, r.name",
        &params![places],
    )
    .await
}

/// First and last year with a value, per reference dataset (a full scan: callers cache it).
pub async fn reference_year_spans(db: &Db) -> DbResult<HashMap<String, (i64, i64)>> {
    Ok(db
        .all(
            "SELECT ref_id, min(year_ini) AS year_from, max(COALESCE(year_end, year_ini)) AS year_to
           FROM ref.ref_items WHERE value IS NOT NULL GROUP BY ref_id",
            &[],
        )
        .await?
        .into_iter()
        .filter_map(|r| Some((s(&r, "ref_id")?, (r.get("year_from")?.as_i64()?, r.get("year_to")?.as_i64()?))))
        .collect())
}

pub async fn section_queries(db: &Db, sct_id: &str) -> DbResult<Vec<Row>> {
    db.all("SELECT * FROM rpt.rpqueries WHERE sct_id = %s ORDER BY qry_id", &params![sct_id]).await
}

pub async fn fetch_section(db: &Db, sct_id: &str) -> DbResult<Option<Row>> {
    db.one("SELECT * FROM rpt.rpsections WHERE sct_id = %s", &params![sct_id]).await
}

pub async fn query_results(db: &Db, qry_id: &str) -> DbResult<Vec<Row>> {
    db.all("SELECT * FROM rpt.rpresults WHERE qry_id = %s ORDER BY res_id", &params![qry_id]).await
}

/// A web address (http or https): the only links a report shows. Any other scheme (javascript:,
/// data:) would run in a reader's browser when clicked.
pub fn is_web_url(u: &str) -> bool {
    let l = u.trim().to_ascii_lowercase();
    l.starts_with("http://") || l.starts_with("https://")
}

/// A citation's url must be a web address (or empty).
pub fn check_citation_url(body: &Map<String, Value>) -> Result<(), String> {
    match body.get("url").and_then(Value::as_str).map(str::trim).filter(|u| !u.is_empty()) {
        Some(u) if !is_web_url(u) => Err(format!("A citation's url must start with http:// or https:// (got '{u}')")),
        _ => Ok(()),
    }
}

pub async fn save_citation(db: &Db, cit_id: &str, body: &Map<String, Value>, rep_id: Option<&str>) -> DbResult<Option<Row>> {
    let cit = P::Json(body.get("citation").cloned().unwrap_or(Value::Null));
    let url = P::Json(body.get("url").cloned().unwrap_or(Value::Null));
    match rep_id {
        Some(r) => db.execute("INSERT INTO rpt.rpcitations (cit_id, rep_id, citation, url) VALUES (%s, %s, %s, %s)", &[P::from(cit_id), P::from(r), cit, url]).await?,
        None => db.execute("UPDATE rpt.rpcitations SET citation = %s, url = %s WHERE cit_id = %s", &[cit, url, P::from(cit_id)]).await?,
    };
    touch_of(db, "rpcitations", cit_id).await?;
    db.one("SELECT * FROM rpt.rpcitations WHERE cit_id = %s", &params![cit_id]).await
}

/// Automatic mode: create or update the sections and queries of the options spec under
/// deterministic ids (<rep_id>_spec_<key>, <sct_id>_spec_<key>), so a re-sync updates instead of
/// duplicating. Never deletes, never touches manually added rows, keeps manual order. With a
/// periodicity, also adds the next period's section (see periods).
pub async fn sync_report(db: &Db, rep_id: &str, options: &Value) -> DbResult<Value> {
    let (mut cs, mut us, mut cq, mut uq) = (vec![], vec![], vec![], vec![]);
    let mut next_period = Value::Null;
    let mut client = db.client().await?;
    let tx = client.transaction().await?;
    let mut next_order = one_on(&tx, "SELECT COALESCE(max(\"order\"), -1) + 1 AS n FROM rpt.rpsections WHERE rep_id = %s", &params![rep_id])
        .await?
        .and_then(|r| r.get("n").and_then(Value::as_i64))
        .unwrap_or(0);
    for sec in options["sections"].as_array().into_iter().flatten() {
        let sct_id = format!("{rep_id}_spec_{}", sv(sec, "key"));
        let n = execute_on(
            &tx,
            "UPDATE rpt.rpsections SET subtitle = %s, observation = %s WHERE sct_id = %s",
            &[P::Json(sec.get("subtitle").cloned().unwrap_or(Value::Null)), P::Json(sec.get("observation").cloned().unwrap_or(Value::Null)), P::from(sct_id.as_str())],
        )
        .await?;
        if n > 0 {
            us.push(sct_id.clone());
        } else {
            execute_on(
                &tx,
                "INSERT INTO rpt.rpsections (sct_id, rep_id, subtitle, observation, \"order\") VALUES (%s, %s, %s, %s, %s)",
                &[P::from(sct_id.as_str()), P::from(rep_id), P::Json(sec.get("subtitle").cloned().unwrap_or(Value::Null)), P::Json(sec.get("observation").cloned().unwrap_or(Value::Null)), P::Int(next_order)],
            )
            .await?;
            next_order += 1;
            cs.push(sct_id.clone());
        }
        for qd in sec["queries"].as_array().into_iter().flatten() {
            let qry_id = format!("{sct_id}_spec_{}", sv(qd, "key"));
            let (name, desc, query) = (P::Json(qd["name"].clone()), P::Json(qd.get("description").cloned().unwrap_or(Value::Null)), P::Json(qd["query"].clone()));
            let n = execute_on(&tx, "UPDATE rpt.rpqueries SET name = %s, description = %s, query = %s WHERE qry_id = %s", &[name.clone(), desc.clone(), query.clone(), P::from(qry_id.as_str())]).await?;
            if n > 0 {
                uq.push(qry_id);
            } else {
                execute_on(&tx, "INSERT INTO rpt.rpqueries (qry_id, sct_id, name, description, query) VALUES (%s, %s, %s, %s, %s)", &[P::from(qry_id.as_str()), P::from(sct_id.as_str()), name, desc, query]).await?;
                cq.push(qry_id);
            }
        }
    }
    if let Some(per) = options.get("periodicity").and_then(Value::as_str).filter(|p| !p.is_empty()) {
        next_period = json!(next_period_section(&tx, rep_id, per, next_order).await?);
    }
    touch(&tx, Some(rep_id)).await?;
    tx.commit().await.map_err(DbError::from)?;
    Ok(json!({"created_sections": cs, "updated_sections": us, "created_queries": cq, "updated_queries": uq, "next_period_section": next_period}))
}

/// Adds the section after the newest period one (idempotent); None when there is none to extend or it exists.
async fn next_period_section<C: deadpool_postgres::GenericClient>(c: &C, rep_id: &str, periodicity: &str, order: i64) -> DbResult<Option<String>> {
    let found: Vec<Row> = all_on(c, "SELECT sct_id, subtitle, observation FROM rpt.rpsections WHERE rep_id = %s", &params![rep_id])
        .await?
        .into_iter()
        .filter(|x| periods::is_period(x.get("subtitle").and_then(Value::as_str), periodicity))
        .collect();
    let sub = |x: &Row| s(x, "subtitle").unwrap_or_default();
    let Some(latest) = found.iter().max_by_key(|x| sub(x)) else { return Ok(None) };
    let label = periods::next_label(&sub(latest), periodicity);
    if found.iter().any(|x| sub(x) == label) {
        return Ok(None);
    }
    // clone from the newest period that has queries, so an empty placeholder is not propagated
    let ids: Vec<String> = found.iter().filter_map(|x| s(x, "sct_id")).collect();
    let populated: std::collections::HashSet<String> =
        all_on(c, "SELECT DISTINCT sct_id FROM rpt.rpqueries WHERE sct_id = ANY(%s)", &params![ids]).await?.iter().filter_map(|r| s(r, "sct_id")).collect();
    let source = found.iter().filter(|x| s(x, "sct_id").is_some_and(|i| populated.contains(&i))).max_by_key(|x| sub(x));
    let mut sct_id = format!("{rep_id}_{label}");
    if one_on(c, "SELECT 1 FROM rpt.rpsections WHERE sct_id = %s", &params![sct_id.as_str()]).await?.is_some() {
        sct_id = gen_id(&format!("{rep_id}_sct_"));
    }
    execute_on(
        c,
        "INSERT INTO rpt.rpsections (sct_id, rep_id, subtitle, observation, \"order\") VALUES (%s, %s, %s, %s, %s)",
        &[P::from(sct_id.as_str()), P::from(rep_id), P::from(label.as_str()), P::Json(source.unwrap_or(latest).get("observation").cloned().unwrap_or(Value::Null)), P::Int(order)],
    )
    .await?;
    if let Some(src) = source {
        let (start, end) = periods::date_range(&label, periodicity);
        let src_label = sub(src);
        for q in all_on(c, "SELECT name, description, query FROM rpt.rpqueries WHERE sct_id = %s ORDER BY qry_id", &params![s(src, "sct_id").unwrap_or_default()]).await? {
            let name = s(&q, "name").unwrap_or_default();
            let new_name = name.replace(&src_label, &label);
            let name_v = if new_name.is_empty() { q.get("name").cloned().unwrap_or(Value::Null) } else { json!(new_name) };
            let desc = match q.get("description").and_then(Value::as_str) {
                Some(d) if !d.is_empty() => json!(d.replace(&src_label, &label)),
                _ => q.get("description").cloned().unwrap_or(Value::Null),
            };
            execute_on(
                c,
                "INSERT INTO rpt.rpqueries (qry_id, sct_id, name, description, query) VALUES (%s, %s, %s, %s, %s)",
                &[P::Text(gen_id(&format!("{sct_id}_q_"))), P::from(sct_id.as_str()), P::Json(name_v), P::Json(desc), P::Json(periods::set_dates(q.get("query").unwrap_or(&Value::Null), &start, &end))],
            )
            .await?;
        }
    }
    Ok(Some(sct_id))
}

// ------------------------------------------------------------- functions

pub async fn list_functions(db: &Db) -> DbResult<Vec<Row>> {
    db.all(
        "SELECT f.fnc_id, f.name, f.description, f.author, f.citation, f.disclaimer,
                  COALESCE((SELECT array_agg(i.ref_id) FROM rpt.rp_function_inputs i WHERE i.fnc_id = f.fnc_id), '{}') AS refs
           FROM rpt.rp_functions f ORDER BY f.name",
        &[],
    )
    .await
}

pub async fn get_function(db: &Db, fnc_id: &str) -> DbResult<Option<Row>> {
    db.one("SELECT * FROM rpt.rp_functions WHERE fnc_id = %s", &params![fnc_id]).await
}

pub async fn upsert_function(db: &Db, fnc_id: &str, body: &Map<String, Value>) -> DbResult<Option<Row>> {
    let g = |k: &str| P::Json(body.get(k).cloned().unwrap_or(Value::Null));
    let formula = body.get("formula").filter(|f| !f.is_null() && f.as_object().is_none_or(|m| !m.is_empty())).cloned().unwrap_or(json!({}));
    db.execute(
        "INSERT INTO rpt.rp_functions (fnc_id, name, description, formula, author, citation, disclaimer)
               VALUES (%s, %s, %s, %s, %s, %s, %s)
               ON CONFLICT (fnc_id) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description,
                 formula = EXCLUDED.formula, author = EXCLUDED.author, citation = EXCLUDED.citation,
                 disclaimer = EXCLUDED.disclaimer",
        &[P::from(fnc_id), g("name"), g("description"), P::Json(formula), g("author"), g("citation"), g("disclaimer")],
    )
    .await?;
    get_function(db, fnc_id).await
}

/// Err with a foreign key violation while a scenario still uses the function.
pub async fn delete_function(db: &Db, fnc_id: &str) -> DbResult<()> {
    let mut client = db.client().await?;
    let tx = client.transaction().await?;
    execute_on(&tx, "DELETE FROM rpt.rp_function_inputs WHERE fnc_id = %s", &params![fnc_id]).await?;
    execute_on(&tx, "DELETE FROM rpt.rp_functions WHERE fnc_id = %s", &params![fnc_id]).await?;
    tx.commit().await.map_err(DbError::from)?;
    Ok(())
}

// ----------------------------------------------------------- calculators

pub async fn list_calculators(db: &Db) -> DbResult<Vec<Row>> {
    db.all("SELECT calc_id, name, description, status, author, updated_at FROM rpt.rp_calculators ORDER BY name", &[]).await
}

pub async fn get_calculator(db: &Db, calc_id: &str) -> DbResult<Option<Row>> {
    db.one("SELECT * FROM rpt.rp_calculators WHERE calc_id = %s", &params![calc_id]).await
}

pub async fn upsert_calculator(db: &Db, calc_id: &str, body: &Map<String, Value>) -> DbResult<Option<Row>> {
    let g = |k: &str| P::Json(body.get(k).cloned().unwrap_or(Value::Null));
    let list = |k: &str| P::Json(body.get(k).filter(|v| v.as_array().is_some_and(|a| !a.is_empty())).cloned().unwrap_or(json!([])));
    let status = body.get("status").and_then(Value::as_str).filter(|x| !x.is_empty()).unwrap_or("draft").to_string();
    db.execute(
        "INSERT INTO rpt.rp_calculators (calc_id, name, description, inputs, steps, outputs, disclaimer,
                                                author, citation, status)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
               ON CONFLICT (calc_id) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description,
                 inputs = EXCLUDED.inputs, steps = EXCLUDED.steps, outputs = EXCLUDED.outputs,
                 disclaimer = EXCLUDED.disclaimer, author = EXCLUDED.author, citation = EXCLUDED.citation,
                 status = EXCLUDED.status, updated_at = now()",
        &[P::from(calc_id), g("name"), g("description"), list("inputs"), list("steps"), list("outputs"), g("disclaimer"), g("author"), g("citation"), P::Text(status)],
    )
    .await?;
    get_calculator(db, calc_id).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn citation_links_are_web_addresses() {
        let body = |u: &str| json!({"citation": "x", "url": u}).as_object().unwrap().clone();
        assert!(check_citation_url(&body("https://doi.org/10.1/x")).is_ok());
        assert!(check_citation_url(&body("HTTP://example.org")).is_ok());
        assert!(check_citation_url(&body("")).is_ok());
        assert!(check_citation_url(&json!({"citation": "x"}).as_object().unwrap().clone()).is_ok());
        assert!(check_citation_url(&body("javascript:alert(1)")).is_err());
        assert!(check_citation_url(&body(" JavaScript:alert(1)")).is_err());
        assert!(check_citation_url(&body("data:text/html,<script>")).is_err());
    }
}
