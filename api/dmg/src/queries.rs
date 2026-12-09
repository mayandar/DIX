// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Damages SQL (schema dmg; geography read from geo). HIPs catalogue (latest version
// only, cached), impact dimensions, records with their nested effects, record upsert, and impact
// summaries by year, hazard or admin unit. Records without geography are kept ("location not
// specified") instead of disappearing as they did in DIX_4. Writes for the ETL: effect dimensions
// with their source codes, region links, HIPs join rules and hazard reclassification. DIX_ETL's
// dix.py mirrors the record and link writes: change both together.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use dix_common::db::{Db, DbError, DbResult, P, Row, all_on, execute_on, named, one_on};
use dix_common::i18n::{self, Names};
use dix_common::params;
use dix_common::sql::event_date_expr;
use indexmap::IndexMap;
use serde_json::{Map, Value, json};

pub const HUMAN_TYPES: &[&str] =
    &["deaths", "missing", "injured", "directaffected", "indirectaffected", "evacuated", "relocated", "displaced", "otherhuman"];

/// Columns of the dmg.record_impacts materialized view (migration 004).
pub fn impact_columns() -> Vec<&'static str> {
    let mut c = HUMAN_TYPES.to_vec();
    c.extend(["assets_destroyed", "assets_damaged", "economic_assets", "economic_usd"]);
    c
}

fn s(r: &Row, k: &str) -> Option<String> {
    r.get(k).and_then(Value::as_str).map(str::to_string)
}

fn text(v: Option<&Value>) -> Option<&str> {
    v.and_then(Value::as_str).filter(|t| !t.is_empty())
}

// ------------------------------------------------------------------ HIPs

/// The configured catalogue by id, in (level, code) order.
pub struct Hips {
    pub catalogue: String,
    pub rows: IndexMap<String, Row>,
}

impl Hips {
    pub fn get(&self, id: &str) -> Option<&Row> {
        self.rows.get(id)
    }
    pub fn level(r: &Row) -> i64 {
        r.get("level").and_then(Value::as_i64).unwrap_or(0)
    }
    pub fn parent(r: &Row) -> Option<&str> {
        text(r.get("parent_id"))
    }
    /// fullname or name
    pub fn label(r: &Row) -> Value {
        r.get("fullname").filter(|v| v.as_str().is_some_and(|t| !t.is_empty())).or(r.get("name")).cloned().unwrap_or(Value::Null)
    }

    pub fn path(&self, hip_id: &str) -> Vec<Value> {
        let mut path = vec![];
        let mut cur = self.get(hip_id);
        while let Some(h) = cur {
            path.insert(0, json!({"id": h["id"], "code": h["code"], "name": Self::label(h), "level": h["level"]}));
            cur = Self::parent(h).and_then(|p| self.get(p));
        }
        path
    }

    pub fn descendants(&self, hip_id: &str) -> Vec<String> {
        let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
        for h in self.rows.values() {
            if let (Some(p), Some(id)) = (Self::parent(h), text(h.get("id"))) {
                children.entry(p).or_default().push(id);
            }
        }
        let (mut out, mut stack) = (vec![], vec![hip_id.to_string()]);
        while let Some(h) = stack.pop() {
            if let Some(c) = children.get(h.as_str()) {
                stack.extend(c.iter().map(|x| x.to_string()));
            }
            out.push(h);
        }
        out
    }

    /// The hazard's ancestor at `level`; the hazard itself when it has none there; None if unknown.
    pub fn ancestor_at(&self, hip_id: &str, level: i64) -> Option<String> {
        let path = self.path(hip_id);
        for step in &path {
            if step["level"].as_i64() == Some(level) {
                return step["id"].as_str().map(str::to_string);
            }
        }
        (!path.is_empty()).then(|| hip_id.to_string())
    }
}

static HIPS_CACHE: LazyLock<Mutex<Option<(Instant, Arc<Hips>)>>> = LazyLock::new(|| Mutex::new(None));

/// All HIPs of the configured catalogue by id (cached 5 minutes).
pub async fn hips_index(db: &Db, catalogue: &str) -> DbResult<Arc<Hips>> {
    if let Some((at, h)) = HIPS_CACHE.lock().unwrap().as_ref()
        && at.elapsed() < Duration::from_secs(300)
        && !h.rows.is_empty()
        && h.catalogue == catalogue
    {
        return Ok(h.clone());
    }
    let rows = db
        .all(
            "SELECT id, code, name, fullname, description, parent_id, level, keywords, reference
           FROM dmg.groups WHERE cat_id = %s ORDER BY level, code",
            &params![catalogue],
        )
        .await?;
    let hips = Arc::new(Hips {
        catalogue: catalogue.to_string(),
        rows: rows.into_iter().map(|r| (s(&r, "id").unwrap_or_default(), r)).collect(),
    });
    *HIPS_CACHE.lock().unwrap() = Some((Instant::now(), hips.clone()));
    Ok(hips)
}

pub fn forget_hips() {
    *HIPS_CACHE.lock().unwrap() = None;
}

pub async fn get_hip(db: &Db, cat: &str, hip_id: &str) -> DbResult<Option<Value>> {
    let idx = hips_index(db, cat).await?;
    let Some(hip) = idx.get(hip_id) else { return Ok(None) };
    let related = db
        .all(
            "SELECT e.target AS id, g.name, g.fullname, e.weight FROM dmg.groups_edges e
           JOIN dmg.groups g ON g.id = e.target WHERE e.source = %s
           UNION
           SELECT e.source, g.name, g.fullname, e.weight FROM dmg.groups_edges e
           JOIN dmg.groups g ON g.id = e.source WHERE e.target = %s",
            &params![hip_id, hip_id],
        )
        .await?;
    let children: Vec<Value> = idx
        .rows
        .values()
        .filter(|h| Hips::parent(h) == Some(hip_id))
        .map(|c| json!({"id": c["id"], "code": c["code"], "name": Hips::label(c)}))
        .collect();
    let mut out = hip.clone();
    out.insert("catalogue".into(), json!(cat));
    out.insert("path".into(), json!(idx.path(hip_id)));
    out.insert("children".into(), json!(children));
    out.insert("related".into(), json!(related));
    Ok(Some(Value::Object(out)))
}

/// The causal network of the catalogue's specific hazards (source causes target), each node with
/// its type and cluster, each edge once.
pub async fn hips_network(db: &Db, cat: &str) -> DbResult<Value> {
    let idx = hips_index(db, cat).await?;
    let ancestor = |h: &Row, level: i64| -> Option<Row> {
        let mut cur = Some(h.clone());
        while let Some(c) = &cur {
            if Hips::level(c) <= level {
                break;
            }
            cur = Hips::parent(c).and_then(|p| idx.get(p)).cloned();
        }
        cur.filter(|c| Hips::level(c) == level)
    };
    let edges = db
        .all(
            "SELECT e.source, e.target, max(e.weight) AS weight FROM dmg.groups_edges e
           JOIN dmg.groups s ON s.id = e.source AND s.cat_id = %s
           JOIN dmg.groups g ON g.id = e.target AND g.cat_id = %s
           WHERE e.source <> e.target GROUP BY e.source, e.target ORDER BY e.source, e.target",
            &params![cat, cat],
        )
        .await?;
    let linked: HashSet<String> = edges.iter().flat_map(|e| [s(e, "source"), s(e, "target")]).flatten().collect();
    let leaf = idx.rows.values().map(Hips::level).max().unwrap_or(0);
    let mut nodes = vec![];
    for h in idx.rows.values() {
        let id = s(h, "id").unwrap_or_default();
        if Hips::level(h) != leaf && !linked.contains(&id) {
            continue;
        }
        let (typ, cluster) = (ancestor(h, 1), ancestor(h, 2));
        nodes.push(json!({
            "id": h["id"], "code": h["code"], "name": h["name"], "level": h["level"],
            "type_id": typ.as_ref().map(|t| t["id"].clone()), "type": typ.as_ref().map(|t| t["name"].clone()),
            "cluster_id": cluster.as_ref().map(|t| t["id"].clone()), "cluster": cluster.as_ref().map(|t| t["name"].clone()),
        }));
    }
    Ok(json!({"catalogue": cat, "nodes": nodes, "edges": edges}))
}

pub async fn search_hips(db: &Db, cat: &str, q: &str, limit: i64) -> DbResult<Vec<Row>> {
    let like = format!("%{}%", q.trim());
    db.all(
        "SELECT id, code, name, fullname, level, parent_id FROM dmg.groups
           WHERE cat_id = %s AND (code ILIKE %s OR name ILIKE %s OR fullname ILIKE %s OR keywords ILIKE %s)
           ORDER BY level, name LIMIT %s",
        &params![cat, like.clone(), like.clone(), like.clone(), like, limit],
    )
    .await
}

/// One region id, a comma separated list ('ETH,KEN') -> ['ETH', 'KEN'], in order, no repeats.
pub fn regions_of(reg_id: &str) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    for r in reg_id.split(',').map(str::trim).filter(|r| !r.is_empty()) {
        if !out.iter().any(|x| x == r) {
            out.push(r.to_string());
        }
    }
    out
}

/// HIPs as a tree; with reg_id (one or several regions), each node carries the number of published
/// records using it (own + descendants).
pub async fn hips_tree(db: &Db, cat: &str, reg_id: Option<&str>) -> DbResult<Value> {
    let mut counts: HashMap<String, i64> = HashMap::new();
    if let Some(r) = reg_id.filter(|r| !r.is_empty()) {
        for row in db
            .all(
                "SELECT gr.grp_id, count(DISTINCT r.rec_uuid) AS n FROM dmg.records r
               JOIN dmg.groupsrecord gr ON gr.record_id = r.rec_uuid
               WHERE r.reg_id = ANY(%s) AND r.status = 'published' GROUP BY 1",
                &params![regions_of(r)],
            )
            .await?
        {
            counts.insert(s(&row, "grp_id").unwrap_or_default(), row.get("n").and_then(Value::as_i64).unwrap_or(0));
        }
    }
    let idx = hips_index(db, cat).await?;
    // children in catalogue order, built bottom-up
    let mut kids: HashMap<String, Vec<String>> = HashMap::new();
    let mut roots = vec![];
    for h in idx.rows.values() {
        let id = s(h, "id").unwrap_or_default();
        match Hips::parent(h).filter(|p| idx.get(p).is_some()) {
            Some(p) => kids.entry(p.to_string()).or_default().push(id),
            None => roots.push(id),
        }
    }
    fn node(id: &str, idx: &Hips, kids: &HashMap<String, Vec<String>>, counts: &HashMap<String, i64>) -> (Value, i64) {
        let h = idx.get(id).unwrap();
        let label = [h.get("fullname"), h.get("name"), h.get("code")]
            .into_iter()
            .flatten()
            .find(|v| v.as_str().is_some_and(|t| !t.is_empty()))
            .cloned()
            .unwrap_or(Value::Null);
        let own = *counts.get(id).unwrap_or(&0);
        let mut total = own;
        let mut children = vec![];
        for c in kids.get(id).into_iter().flatten() {
            let (n, t) = node(c, idx, kids, counts);
            total += t;
            children.push(n);
        }
        (json!({"id": h["id"], "code": h["code"], "label": label, "level": h["level"], "records": own, "children": children, "records_total": total}), total)
    }
    Ok(Value::Array(roots.iter().map(|r| node(r, &idx, &kids, &counts).0).collect()))
}

// ------------------------------------------------------------ dimensions

/// Regions that have published records (the dashboard's region switcher).
pub async fn regions_with_records(db: &Db) -> DbResult<Vec<Row>> {
    db.all(
        "SELECT g.region_id, g.name, x.records FROM geo.region g
           JOIN (SELECT reg_id, count(*) AS records FROM dmg.records WHERE status = 'published' GROUP BY reg_id) x
             ON x.reg_id = g.region_id
           ORDER BY g.name",
        &[],
    )
    .await
}

/// All sectors; with reg_id only those whose assets have damages in the region(s), plus their ancestors.
pub async fn sectors(db: &Db, reg_id: Option<&str>) -> DbResult<Vec<Row>> {
    match reg_id.filter(|r| !r.is_empty()) {
        None => db.all("SELECT id, name, description, parent_id, codeql FROM dmg.sectors ORDER BY id", &[]).await,
        Some(r) => {
            db.all(
                "WITH RECURSIVE used AS (
               SELECT DISTINCT a.sector_id AS id FROM dmg.damages d
               JOIN dmg.records r ON r.rec_uuid = d.record_id AND r.reg_id = ANY(%s)
               JOIN dmg.assets a ON a.id = d.asset_id
               UNION
               SELECT s.parent_id FROM dmg.sectors s JOIN used u ON s.id = u.id WHERE s.parent_id IS NOT NULL)
           SELECT id, name, description, parent_id, codeql FROM dmg.sectors WHERE id IN (SELECT id FROM used) ORDER BY id",
                &params![regions_of(r)],
            )
            .await
        }
    }
}

/// Assets (with their sector name), optionally of some sectors and only those with damages in the region(s).
pub async fn assets(db: &Db, sector_ids: Option<Vec<String>>, reg_id: Option<&str>) -> DbResult<Vec<Row>> {
    let (mut wh, mut p) = (vec![], vec![]);
    if let Some(ids) = sector_ids {
        wh.push("a.sector_id = ANY(%s)");
        p.push(P::TextArr(ids));
    }
    if let Some(r) = reg_id.filter(|r| !r.is_empty()) {
        wh.push(
            "EXISTS (SELECT 1 FROM dmg.damages d JOIN dmg.records r ON r.rec_uuid = d.record_id
                               WHERE d.asset_id = a.id AND r.reg_id = ANY(%s))",
        );
        p.push(P::TextArr(regions_of(r)));
    }
    let w = if wh.is_empty() { String::new() } else { format!("WHERE {}", wh.join(" AND ")) };
    db.all(
        &format!(
            "SELECT a.id, a.code, a.name, a.description, a.measure, a.sector_id, s.name AS sector_name, a.parent_id
            FROM dmg.assets a LEFT JOIN dmg.sectors s ON s.id = a.sector_id
            {w}
            ORDER BY s.name NULLS LAST, a.name"
        ),
        &p,
    )
    .await
}

// Translated names (migration 017): dmg.translation, ?lang=xx, the stored name as fallback.
pub static SECTOR_NAMES: LazyLock<Names> = LazyLock::new(|| Names::new("SELECT id, name FROM dmg.translation WHERE entity = 'sector' AND lang = %s"));
pub static ASSET_NAMES: LazyLock<Names> = LazyLock::new(|| Names::new("SELECT id, name FROM dmg.translation WHERE entity = 'asset' AND lang = %s"));
pub static HAZARD_NAMES: LazyLock<Names> = LazyLock::new(|| Names::new("SELECT id, name FROM dmg.translation WHERE entity = 'hazard' AND lang = %s"));
/// (id field, name field) pairs that name a hazard (migration 018)
const HAZARD_FIELDS: &[(&str, &str)] = &[
    ("hips_id", "hips_name"),
    ("id", "name"),
    ("id", "label"),
    ("id", "fullname"),
    ("grp_id", "hip_name"),
    ("hip_id", "hip_name"),
    ("type_id", "type"),
    ("cluster_id", "cluster"),
    ("key", "label"),
];

/// (hip_id, stored text) -> the hazard's name in the language: the short name, or the whole
/// "Type/Cluster/Hazard" path when the stored text is a path.
struct HazardNamer {
    short: HashMap<String, String>,
    idx: Arc<Hips>,
}

impl HazardNamer {
    fn name(&self, hip_id: &Value, stored: &Value) -> Option<String> {
        let id = hip_id.as_str()?;
        let h = self.idx.get(id)?;
        let short = self.short.get(id)?;
        if !stored.as_str().is_some_and(|t| t.contains('/')) {
            return Some(short.clone());
        }
        let mut parts = vec![];
        let mut cur = Some(h);
        while let Some(c) = cur {
            let cid = c.get("id").and_then(Value::as_str).unwrap_or("");
            parts.insert(0, self.short.get(cid).cloned().unwrap_or_else(|| c.get("name").and_then(Value::as_str).unwrap_or("").to_string()));
            cur = Hips::parent(c).and_then(|p| self.idx.get(p));
        }
        Some(parts.join("/"))
    }
}

/// Sector, asset and hazard names in `lang` wherever a response carries them (lists of sectors and
/// assets, analysis rows, HIPs lists, trees and networks, the hazards of records, the HIPS column of
/// the analysis table).
pub async fn translate_rows(db: &Db, cat: &str, mut v: Value, lang: Option<&str>) -> DbResult<Value> {
    if i18n::normalize_lang(lang).is_none() {
        return Ok(v);
    }
    let sectors = SECTOR_NAMES.get(db, lang).await?;
    let assets_ = ASSET_NAMES.get(db, lang).await?;
    let short = HAZARD_NAMES.get(db, lang).await?;
    let hazard = if short.is_empty() { None } else { Some(HazardNamer { short, idx: hips_index(db, cat).await? }) };
    if sectors.is_empty() && assets_.is_empty() && hazard.is_none() {
        return Ok(v);
    }
    i18n::walk(&mut v, &mut |r: &mut Map<String, Value>| {
        if let Some(hz) = &hazard {
            for (id_key, name_key) in HAZARD_FIELDS {
                if let (Some(id), Some(stored)) = (r.get(*id_key), r.get(*name_key))
                    && let Some(n) = hz.name(id, stored)
                {
                    r.insert(name_key.to_string(), json!(n));
                }
            }
            if let (Some(Value::Array(ids)), true) = (r.get("hazard_ids").cloned(), r.contains_key("hazards")) {
                let joined = ids
                    .iter()
                    .map(|i| {
                        hz.name(i, &Value::Null)
                            .or_else(|| i.as_str().and_then(|x| hz.idx.get(x)).and_then(|h| h.get("name").and_then(Value::as_str).filter(|t| !t.is_empty()).map(str::to_string)))
                            .unwrap_or_else(|| i.as_str().unwrap_or("").to_string())
                    })
                    .collect::<Vec<_>>()
                    .join("; ");
                if !joined.is_empty() {
                    r.insert("hazards".into(), json!(joined));
                }
            }
            if let Some(Value::Array(cols)) = r.get("columns").cloned()
                && let Some(k) = cols.iter().position(|c| c == "HIPS")
                && let Some(Value::Array(rows)) = r.get_mut("rows")
            {
                for row in rows.iter_mut() {
                    let Some(o) = row.as_object_mut() else { continue };
                    let id = o.get("ids").and_then(Value::as_array).and_then(|a| a.get(k)).cloned();
                    if let (Some(id), Some(Value::Array(parts))) = (id, o.get_mut("parts"))
                        && let Some(part) = parts.get_mut(k)
                        && let Some(n) = hz.name(&id, part)
                    {
                        *part = json!(n);
                    }
                }
            }
        }
        if let Some(n) = r.get("sector_id").and_then(Value::as_str).and_then(|id| sectors.get(id)).filter(|n| !n.is_empty()).cloned() {
            for k in ["sector", "sector_name"] {
                if r.contains_key(k) {
                    r.insert(k.into(), json!(n));
                }
            }
        }
        if r.contains_key("asset") {
            if let Some(n) = r
                .get("asset_id")
                .and_then(Value::as_str)
                .and_then(|id| assets_.get(id).filter(|n| !n.is_empty()).or_else(|| sectors.get(id)))
                .filter(|n| !n.is_empty())
                .cloned()
            {
                r.insert("asset".into(), json!(n));
            }
        }
        if r.contains_key("id") && r.contains_key("name") && (r.contains_key("codeql") || r.contains_key("measure")) {
            let table = if r.contains_key("codeql") { &sectors } else { &assets_ };
            if let Some(n) = r.get("id").and_then(Value::as_str).and_then(|id| table.get(id)).filter(|n| !n.is_empty()).cloned() {
                r.insert("name".into(), json!(n));
            }
        }
    });
    Ok(v)
}

/// Global effects (no '=' in id) plus the region's (or regions') extensions ('<REG>=...').
pub async fn human_effects(db: &Db, reg_id: &str) -> DbResult<Vec<Row>> {
    let pats: Vec<String> = regions_of(reg_id).iter().map(|r| format!("{r}=%")).collect();
    db.all(
        "SELECT id, type::text AS type, name, description FROM dmg.humaneff
           WHERE id NOT LIKE '%%=%%' OR id LIKE ANY(%s) ORDER BY type, id",
        &params![pats],
    )
    .await
}

// --------------------------------------------------------------- records

pub async fn get_record(db: &Db, rec_uuid: &str) -> DbResult<Option<Row>> {
    let Some(mut rec) = db
        .one(&format!("SELECT r.*, r.status::text AS status, {} AS event_date FROM dmg.records r WHERE r.rec_uuid = %s", event_date_expr()), &params![rec_uuid])
        .await?
    else {
        return Ok(None);
    };
    let parts: [(&str, &str); 5] = [
        (
            "damages",
            "SELECT d.asset_id, a.name AS asset_name, d.total, d.destroyed, d.damaged, d.economic, d.extid
           FROM dmg.damages d LEFT JOIN dmg.assets a ON a.id = d.asset_id WHERE d.record_id = %s",
        ),
        ("disruptions", "SELECT sector_id, disruptnum, extid FROM dmg.disruptions WHERE record_id = %s"),
        (
            "human",
            "SELECT h.humaneff_id, he.type::text AS type, he.name, h.value, h.withaffect
           FROM dmg.human h JOIN dmg.humaneff he ON he.id = h.humaneff_id WHERE h.record_id = %s",
        ),
        (
            "georecord",
            "SELECT g.geogra_id, g.location, COALESCE(ld.fullname, ld.label, ld.name) AS geo_name
           FROM dmg.georecord g LEFT JOIN geo.layer_data ld ON ld.guuid = g.geogra_id WHERE g.record_id = %s",
        ),
        (
            "groupsrecord",
            "SELECT gr.grp_id, gr.grp_info, g.code, COALESCE(g.fullname, g.name) AS hip_name
           FROM dmg.groupsrecord gr LEFT JOIN dmg.groups g ON g.id = gr.grp_id WHERE gr.record_id = %s",
        ),
    ];
    for (k, sql) in parts {
        rec.insert(k.into(), json!(db.all(sql, &params![rec_uuid]).await?));
    }
    Ok(Some(rec))
}

/// Record filters shared by the list and the summary.
#[derive(Default, Clone)]
pub struct RecordFilters {
    pub year_from: Option<i64>,
    pub year_to: Option<i64>,
    pub hip_id: Option<String>,
    pub geo_id: Option<String>,
}

async fn record_where(db: &Db, cat: &str, reg_id: &str, f: &RecordFilters, status: Option<&str>) -> DbResult<(String, Vec<P>)> {
    let mut wh = vec!["r.reg_id = %s".to_string()];
    let mut p = params![reg_id];
    if let Some(st) = status.filter(|s| !s.is_empty()) {
        wh.push("r.status = %s::dmg.rec_status".into());
        p.push(P::from(st));
    }
    if let Some(y) = f.year_from {
        wh.push("r.year >= %s".into());
        p.push(P::Int(y));
    }
    if let Some(y) = f.year_to {
        wh.push("r.year <= %s".into());
        p.push(P::Int(y));
    }
    if let Some(h) = f.hip_id.as_deref().filter(|h| !h.is_empty()) {
        wh.push("EXISTS (SELECT 1 FROM dmg.groupsrecord gr WHERE gr.record_id = r.rec_uuid AND gr.grp_id = ANY(%s))".into());
        p.push(P::TextArr(hips_index(db, cat).await?.descendants(h)));
    }
    if let Some(g) = f.geo_id.as_deref().filter(|g| !g.is_empty()) {
        wh.push("EXISTS (SELECT 1 FROM dmg.georecord g WHERE g.record_id = r.rec_uuid AND g.geogra_id LIKE %s)".into());
        p.push(P::Text(format!("{g}%")));
    }
    Ok((wh.join(" AND "), p))
}

pub async fn list_records(db: &Db, cat: &str, reg_id: &str, f: &RecordFilters, status: Option<&str>, limit: i64, offset: i64) -> DbResult<Value> {
    let (w, p) = record_where(db, cat, reg_id, f, status).await?;
    let total = db.scalar(&format!("SELECT count(*) AS n FROM dmg.records r WHERE {w}"), &p).await?;
    let mut pp = p.clone();
    pp.push(P::Int(limit));
    pp.push(P::Int(offset));
    let rows = db
        .all(
            &format!(
                "SELECT r.rec_uuid, r.serial, {} AS event_date, r.status::text AS status, r.duration,
                   (SELECT string_agg(COALESCE(g.fullname, g.name), '; ') FROM dmg.groupsrecord gr
                      JOIN dmg.groups g ON g.id = gr.grp_id WHERE gr.record_id = r.rec_uuid) AS hazards,
                   (SELECT string_agg(COALESCE(ld.fullname, ld.label), '; ') FROM dmg.georecord gg
                      JOIN geo.layer_data ld ON ld.guuid = gg.geogra_id WHERE gg.record_id = r.rec_uuid) AS places
            FROM dmg.records r WHERE {w}
            ORDER BY event_date DESC, r.serial LIMIT %s OFFSET %s",
                event_date_expr()
            ),
            &pp,
        )
        .await?;
    Ok(json!({"total": total, "limit": limit, "offset": offset, "records": rows}))
}

/// Published records and human-effect totals grouped by year, hazard (HIPs at `level`) or admin
/// unit (Geography level `level`; 'not specified' for records without geography).
pub async fn summary(db: &Db, cat: &str, reg_id: &str, group_by: &str, f: &RecordFilters, level: i64) -> DbResult<Value> {
    let (w, mut p) = record_where(db, cat, reg_id, f, Some("published")).await?;
    let sums = impact_columns().iter().map(|c| format!("COALESCE(sum(i.{c}), 0)::float8 AS {c}")).collect::<Vec<_>>().join(", ");
    let idx = hips_index(db, cat).await?;
    let (key_sql, join) = match group_by {
        "year" => (format!("extract(year FROM {})::int", event_date_expr()), String::new()),
        "hazard" => {
            // every HIP mapped to its ancestor at `level` in SQL, so DISTINCT (key, record) never
            // double counts a record linked to several sub-hazards of the same parent
            let hips: Vec<String> = idx.rows.keys().cloned().collect();
            let anc: Vec<Option<String>> = hips.iter().map(|h| idx.ancestor_at(h, level)).collect();
            let mut np = vec![P::TextArr(hips), P::OptTextArr(anc)];
            np.extend(p);
            p = np;
            (
                "m.anc".into(),
                "LEFT JOIN dmg.groupsrecord gr ON gr.record_id = r.rec_uuid
                  LEFT JOIN unnest(%s::varchar[], %s::varchar[]) AS m(hip, anc) ON m.hip = gr.grp_id"
                    .to_string(),
            )
        }
        "geography" => {
            let mut np = vec![P::Int((level + 1) * 5)];
            np.extend(p);
            p = np;
            ("left(g.geogra_id, %s)".into(), "LEFT JOIN dmg.georecord g ON g.record_id = r.rec_uuid".into())
        }
        _ => return Err(DbError::msg("group_by must be year, hazard or geography")),
    };
    let mut rows = db
        .all(
            &format!(
                "WITH rk AS (
                SELECT DISTINCT {key_sql} AS key, r.rec_uuid
                FROM dmg.records r {join} WHERE {w}
            )
            SELECT rk.key, count(*) AS records, {sums}
            FROM rk LEFT JOIN dmg.record_impacts i ON i.record_id = rk.rec_uuid
            GROUP BY 1 ORDER BY 1 NULLS LAST"
            ),
            &p,
        )
        .await?;
    if group_by == "hazard" {
        for r in rows.iter_mut() {
            let label = r.get("key").and_then(Value::as_str).and_then(|k| idx.get(k)).map(Hips::label).unwrap_or(json!("hazard not specified"));
            r.insert("label".into(), label);
        }
        rows.sort_by_key(|r| -r.get("records").and_then(Value::as_i64).unwrap_or(0));
    } else if group_by == "geography" {
        let keys: Vec<String> = rows.iter().filter_map(|r| s(r, "key")).collect();
        let names: HashMap<String, Value> = db
            .all("SELECT guuid, COALESCE(label, fullname, name) AS name FROM geo.layer_data WHERE guuid = ANY(%s)", &params![keys])
            .await?
            .into_iter()
            .map(|r| (s(&r, "guuid").unwrap_or_default(), r.get("name").cloned().unwrap_or(Value::Null)))
            .collect();
        for r in rows.iter_mut() {
            let key = r.get("key").cloned().unwrap_or(Value::Null);
            let label = match &key {
                Value::Null => json!("location not specified"),
                Value::String(k) => names.get(k).cloned().unwrap_or(key.clone()),
                other => other.clone(),
            };
            r.insert("label".into(), label);
        }
    }
    Ok(json!({"reg_id": reg_id, "group_by": group_by, "level": level, "rows": rows}))
}

/// Refresh Damages materialized views (record_impacts, record_dsi) and planner statistics.
pub async fn refresh_views(db: &Db) -> DbResult<Vec<&'static str>> {
    db.execute_unlimited("REFRESH MATERIALIZED VIEW CONCURRENTLY dmg.record_impacts", &[]).await?;
    db.execute_unlimited("REFRESH MATERIALIZED VIEW CONCURRENTLY dmg.record_dsi", &[]).await?;
    for t in ["dmg.records", "dmg.damages", "dmg.human", "dmg.georecord", "dmg.groupsrecord"] {
        db.execute(&format!("ANALYZE {t}"), &[]).await?;
    }
    Ok(vec!["dmg.record_impacts", "dmg.record_dsi", "statistics"])
}

// ----------------------------------------------------------------- writes

fn ids_of(body: &Value, list: &str, key: &str) -> Vec<String> {
    body.get(list).and_then(Value::as_array).into_iter().flatten().filter_map(|x| x.get(key).and_then(Value::as_str).map(str::to_string)).collect()
}

/// Checks against Geography and the HIPs catalogue before writing (several FKs are NOT VALID in the DB).
pub async fn validate_record(db: &Db, cat: &str, body: &Value) -> DbResult<Vec<String>> {
    let mut errors = vec![];
    let reg = body["reg_id"].as_str().unwrap_or("");
    if db.one("SELECT 1 FROM geo.region WHERE region_id = %s", &params![reg]).await?.is_none() {
        errors.push(format!("unknown reg_id '{reg}' (not in Geography)"));
    }
    let geo_ids = ids_of(body, "georecord", "geogra_id");
    if !geo_ids.is_empty() {
        let found: HashSet<String> =
            db.all("SELECT guuid FROM geo.layer_data WHERE guuid = ANY(%s)", &params![geo_ids.clone()]).await?.iter().filter_map(|r| s(r, "guuid")).collect();
        errors.extend(geo_ids.iter().filter(|g| !found.contains(*g)).map(|g| format!("unknown geogra_id '{g}' (not in Geography)")));
    }
    let idx = hips_index(db, cat).await?;
    errors.extend(ids_of(body, "groupsrecord", "grp_id").into_iter().filter(|g| idx.get(g).is_none()).map(|g| format!("grp_id '{g}' is not in {cat}")));
    for (key, table, label) in [("damages", "assets", "asset_id"), ("human", "humaneff", "humaneff_id"), ("disruptions", "sectors", "sector_id")] {
        let ids = ids_of(body, key, label);
        if !ids.is_empty() {
            let found: HashSet<String> =
                db.all(&format!("SELECT id FROM dmg.{table} WHERE id = ANY(%s)"), &params![ids.clone()]).await?.iter().filter_map(|r| s(r, "id")).collect();
            errors.extend(ids.iter().filter(|i| !found.contains(*i)).map(|i| format!("unknown {label} '{i}'")));
        }
    }
    Ok(errors)
}

const RECORD_COLS: &[&str] = &[
    "reg_id", "serial", "year", "month", "day", "sources", "card_usereff", "status", "eff_econusd", "eff_econlcu", "eff_other", "eff_withother",
    "card_version", "duration", "extid", "card_userdate", "comments",
];

/// Same contract as DIX_4: a child list present in the body (even []) replaces that table's rows.
pub async fn upsert_record(db: &Db, rec_uuid: &str, body: &Value) -> DbResult<Option<Row>> {
    let mut client = db.client().await?;
    let tx = client.transaction().await?;
    let mut p = params![rec_uuid];
    p.extend(RECORD_COLS.iter().map(|c| P::Json(body.get(*c).cloned().unwrap_or(Value::Null))));
    execute_on(
        &tx,
        &format!(
            "INSERT INTO dmg.records (rec_uuid, {}, created, updated)
                VALUES (%s, {}, now(), now())
                ON CONFLICT (rec_uuid) DO UPDATE SET
                {}, updated = now()",
            RECORD_COLS.join(", "),
            vec!["%s"; RECORD_COLS.len()].join(", "),
            RECORD_COLS.iter().map(|c| format!("{c} = EXCLUDED.{c}")).collect::<Vec<_>>().join(", ")
        ),
        &p,
    )
    .await?;
    let children: [(&str, &[&str]); 5] = [
        ("damages", &["asset_id", "total", "destroyed", "damaged", "economic", "extid"]),
        ("disruptions", &["sector_id", "disruptnum", "extid"]),
        ("human", &["humaneff_id", "value", "withaffect"]),
        ("georecord", &["geogra_id", "location"]),
        ("groupsrecord", &["grp_id", "grp_info"]),
    ];
    for (table, cols) in children {
        let Some(list) = body.get(table).and_then(Value::as_array) else { continue };
        execute_on(&tx, &format!("DELETE FROM dmg.{table} WHERE record_id = %s"), &params![rec_uuid]).await?;
        let sql = format!("INSERT INTO dmg.{table} (record_id, {}) VALUES (%s, {})", cols.join(", "), vec!["%s"; cols.len()].join(", "));
        for row in list {
            let mut p = params![rec_uuid];
            p.extend(cols.iter().map(|c| P::Json(row.get(*c).cloned().unwrap_or(Value::Null))));
            execute_on(&tx, &sql, &p).await?;
        }
    }
    tx.commit().await.map_err(DbError::from)?;
    get_record(db, rec_uuid).await
}

// ------------------------------------------------- ETL: dimensions and links

pub const ASSET_COLS: &[&str] =
    &["name", "description", "sector_id", "parent_id", "codeqt_tot", "codeqt_dst", "codeqt_dmg", "codeqt_eco", "measure", "extid", "code", "kind"];
pub const HUMANEFF_COLS: &[&str] = &["name", "description", "type", "codeqt", "codeql"];

/// Every effect dimension with its source codes (=var or =a||=b), and the region's links.
pub async fn effects_catalog(db: &Db, reg_id: Option<&str>) -> DbResult<Map<String, Value>> {
    let mut out = Map::new();
    out.insert(
        "human_effects".into(),
        json!(db.all("SELECT id, name, description, type::text AS type, codeqt, codeql FROM dmg.humaneff ORDER BY id", &[]).await?),
    );
    out.insert("assets".into(), json!(db.all(&format!("SELECT id, {} FROM dmg.assets ORDER BY id", ASSET_COLS.join(", ")), &[]).await?));
    out.insert(
        "sectors".into(),
        json!(db.all("SELECT id, name, description, parent_id, codeql, extid FROM dmg.sectors ORDER BY id", &[]).await?),
    );
    if let Some(r) = reg_id.filter(|r| !r.is_empty()) {
        out.insert(
            "links".into(),
            json!(db.all("SELECT humaneff_id, sector_id, asset_id, extid FROM dmg.regeffects WHERE reg_id = %s", &params![r]).await?),
        );
    }
    Ok(out)
}

pub async fn upsert_dimension(db: &Db, table: &str, cols: &[&str], id: &str, body: &Value, read_sql: &str) -> DbResult<Option<Row>> {
    let mut p = params![id];
    p.extend(cols.iter().map(|c| P::Json(body.get(*c).cloned().unwrap_or(Value::Null))));
    db.execute(
        &format!(
            "INSERT INTO dmg.{table} (id, {}) VALUES (%s, {})
                ON CONFLICT (id) DO UPDATE SET {}",
            cols.join(", "),
            vec!["%s"; cols.len()].join(", "),
            cols.iter().map(|c| format!("{c} = EXCLUDED.{c}")).collect::<Vec<_>>().join(", ")
        ),
        &p,
    )
    .await?;
    db.one(read_sql, &params![id]).await
}

/// Deletes a region-defined asset or human effect that no record and no region uses; false when in use.
pub async fn delete_effect(db: &Db, kind: &str, id: &str) -> DbResult<bool> {
    let (table, data, col) = if kind == "asset" { ("assets", "damages", "asset_id") } else { ("humaneff", "human", "humaneff_id") };
    Ok(db
        .execute(
            &format!(
                "DELETE FROM dmg.{table} t WHERE t.id = %s
                AND NOT EXISTS (SELECT 1 FROM dmg.{data} x WHERE x.{col} = t.id)
                AND NOT EXISTS (SELECT 1 FROM dmg.regeffects e WHERE e.{col} = t.id)"
            ),
            &params![id],
        )
        .await?
        > 0)
}

type LinkKey = (Option<String>, Option<String>, Option<String>);

fn link_key(r: &Map<String, Value>) -> LinkKey {
    let t = |k: &str| r.get(k).and_then(Value::as_str).map(str::to_string);
    (t("humaneff_id"), t("sector_id"), t("asset_id"))
}

/// Replaces the region's effect links with `links`; a link left out whose effect still has data in
/// the region is kept (and reported).
pub async fn set_region_links(db: &Db, reg_id: &str, links: &[Map<String, Value>]) -> DbResult<Value> {
    let mut wanted: IndexMap<LinkKey, &Map<String, Value>> = IndexMap::new();
    for l in links {
        wanted.insert(link_key(l), l);
    }
    let (mut kept, mut removed) = (vec![], 0u64);
    let mut client = db.client().await?;
    let tx = client.transaction().await?;
    for r in all_on(&tx, "SELECT humaneff_id, sector_id, asset_id FROM dmg.regeffects WHERE reg_id = %s", &params![reg_id]).await? {
        let key = link_key(&r);
        if wanted.contains_key(&key) {
            continue;
        }
        let (sql, p) = named(
            "SELECT 1 FROM dmg.records rr WHERE rr.reg_id = %(reg)s AND (
                       EXISTS (SELECT 1 FROM dmg.damages d WHERE d.record_id = rr.rec_uuid AND d.asset_id = %(a)s)
                    OR EXISTS (SELECT 1 FROM dmg.human h WHERE h.record_id = rr.rec_uuid AND h.humaneff_id = %(h)s)
                    OR EXISTS (SELECT 1 FROM dmg.disruptions x WHERE x.record_id = rr.rec_uuid AND x.sector_id = %(s)s))
                   LIMIT 1",
            &[("reg", P::from(reg_id)), ("a", P::from(key.2.clone())), ("h", P::from(key.0.clone())), ("s", P::from(key.1.clone()))],
        );
        if one_on(&tx, &sql, &p).await?.is_some() {
            kept.push(Value::Object(r.into_iter().filter(|(_, v)| v.as_str().is_some_and(|t| !t.is_empty())).collect()));
            continue;
        }
        removed += execute_on(
            &tx,
            "DELETE FROM dmg.regeffects WHERE reg_id = %s AND humaneff_id IS NOT DISTINCT FROM %s
                   AND sector_id IS NOT DISTINCT FROM %s AND asset_id IS NOT DISTINCT FROM %s",
            &params![reg_id, key.0, key.1, key.2],
        )
        .await?;
    }
    let have: HashSet<LinkKey> =
        all_on(&tx, "SELECT humaneff_id, sector_id, asset_id FROM dmg.regeffects WHERE reg_id = %s", &params![reg_id]).await?.iter().map(link_key).collect();
    let added: Vec<&&Map<String, Value>> = wanted.iter().filter(|(k, _)| !have.contains(*k)).map(|(_, l)| l).collect();
    for l in &added {
        let t = |k: &str| l.get(k).and_then(Value::as_str).map(str::to_string);
        execute_on(
            &tx,
            "INSERT INTO dmg.regeffects (reg_id, humaneff_id, sector_id, asset_id, extid) VALUES (%s, %s, %s, %s, %s)",
            &params![reg_id, t("humaneff_id"), t("sector_id"), t("asset_id"), t("extid")],
        )
        .await?;
    }
    tx.commit().await.map_err(DbError::from)?;
    Ok(json!({"reg_id": reg_id, "links": wanted.len() + kept.len(), "added": added.len(), "removed": removed, "kept_with_data": kept}))
}

/// The current catalogue with the fields the ETL matches source hazards on, and DELTA ids (extid).
pub async fn hips_rules(db: &Db, cat: &str) -> DbResult<Vec<Row>> {
    db.all(
        "SELECT id, code, name, fullname, description, parent_id, level, join_rules, keywords, extid
           FROM dmg.groups WHERE cat_id = %s ORDER BY level, code",
        &params![cat],
    )
    .await
}

/// Adds ("added") or removes ("removed") a rule ("REG=label") of a hazard's join_rules.
pub async fn change_join_rule(db: &Db, cat: &str, hip_id: &str, rule: &str, add: bool) -> DbResult<Option<Row>> {
    let sql = if add {
        "UPDATE dmg.groups SET join_rules = concat_ws('|', NULLIF(join_rules, ''), %s::text)
               WHERE cat_id = %s AND id = %s
                 AND NOT (%s::text = ANY(string_to_array(COALESCE(join_rules, ''), '|')))
               RETURNING id"
    } else {
        "UPDATE dmg.groups
               SET join_rules = NULLIF(array_to_string(array_remove(array_remove(
                       string_to_array(COALESCE(join_rules, ''), '|'), %s::text), ''), '|'), '')
               WHERE cat_id = %s AND id = %s AND %s::text = ANY(string_to_array(COALESCE(join_rules, ''), '|'))
               RETURNING id"
    };
    let changed = db.one(sql, &params![rule, cat, hip_id, rule]).await?.is_some();
    forget_hips();
    let row = db.one("SELECT id, join_rules FROM dmg.groups WHERE cat_id = %s AND id = %s", &params![cat, hip_id]).await?;
    Ok(row.map(|mut r| {
        r.insert(if add { "added" } else { "removed" }.into(), json!(changed));
        r
    }))
}

/// Every record's HIPs link in a region, with the source event and cause it was matched on (grp_info).
pub async fn hazard_links(db: &Db, cat: &str, reg_id: &str) -> DbResult<Vec<Row>> {
    db.all(
        "SELECT gr.record_id, gr.grp_id, gr.grp_info
           FROM dmg.groupsrecord gr
           JOIN dmg.records r ON r.rec_uuid = gr.record_id
           JOIN dmg.groups g ON g.id = gr.grp_id AND g.cat_id = %s
           WHERE r.reg_id = %s",
        &params![cat, reg_id],
    )
    .await
}

/// Moves records of a region from one HIP to another (a reclassification); Err(text) for HIPs not
/// in the catalogue.
pub async fn set_hazard_links(db: &Db, cat: &str, reg_id: &str, links: &[Value]) -> Result<Value, Result<String, DbError>> {
    let idx = hips_index(db, cat).await.map_err(Err)?;
    let bad: std::collections::BTreeSet<String> =
        links.iter().filter_map(|l| l["grp_id"].as_str()).filter(|g| idx.get(g).is_none()).map(str::to_string).collect();
    if !bad.is_empty() {
        return Err(Ok(format!("not in {cat}: {}", bad.into_iter().take(20).collect::<Vec<_>>().join(", "))));
    }
    let col = |k: &str| P::OptTextArr(links.iter().map(|l| l.get(k).and_then(Value::as_str).map(str::to_string)).collect());
    let mut client = db.client().await.map_err(Err)?;
    let tx = client.transaction().await.map_err(|e| Err(e.into()))?;
    let rows = all_on(
        &tx,
        "UPDATE dmg.groupsrecord gr
               SET grp_id = t.grp_id, grp_info = COALESCE(t.grp_info, gr.grp_info)
               FROM unnest(%s::varchar[], %s::varchar[], %s::varchar[], %s::text[]) AS t(record_id, old_grp_id, grp_id, grp_info),
                    dmg.records r
               WHERE gr.record_id = t.record_id AND gr.grp_id = t.old_grp_id
                 AND r.rec_uuid = gr.record_id AND r.reg_id = %s
               RETURNING gr.record_id, t.old_grp_id <> t.grp_id AS moved",
        &[col("record_id"), col("old_grp_id"), col("grp_id"), col("grp_info"), P::from(reg_id)],
    )
    .await
    .map_err(Err)?;
    let moved: Vec<String> = rows.iter().filter(|r| r.get("moved").and_then(Value::as_bool) == Some(true)).filter_map(|r| s(r, "record_id")).collect();
    if !moved.is_empty() {
        execute_on(&tx, "UPDATE dmg.records SET updated = now() WHERE rec_uuid = ANY(%s)", &params![moved.clone()]).await.map_err(Err)?;
    }
    tx.commit().await.map_err(|e| Err(e.into()))?;
    Ok(json!({"reg_id": reg_id, "requested": links.len(), "updated": rows.len(), "moved": moved.len()}))
}

/// rec_uuid -> card_version for a region (the ETL sends only new or changed records).
pub async fn record_versions(db: &Db, reg_id: &str) -> DbResult<Value> {
    let rows = db.all("SELECT rec_uuid, card_version FROM dmg.records WHERE reg_id = %s", &params![reg_id]).await?;
    Ok(Value::Object(rows.into_iter().map(|r| (s(&r, "rec_uuid").unwrap_or_default(), r.get("card_version").cloned().unwrap_or(Value::Null))).collect()))
}

// ---------------------------------------------------------- hazardous events

const EVENT_COLUMNS: &str = "e.event_id, e.source, e.source_id, e.event_type, e.hip_id, g.name AS hip_name, e.name, e.description,
    e.glide, e.alert_level, e.alert_score, e.severity, e.severity_unit, e.severity_text, e.date_from, e.date_to,
    e.iso3, e.countries, e.regions, e.lon, e.lat, e.episode, e.url, e.footprint_status";

#[derive(Default)]
pub struct EventFilters {
    pub reg_id: Option<String>,
    pub event_type: Option<String>,
    pub alert_level: Option<String>,
    pub date_from: Option<String>,
    pub date_to: Option<String>,
    pub hip_id: Option<String>,
}

fn capitalize(s: &str) -> String {
    let mut c = s.chars();
    match c.next() {
        Some(f) => f.to_uppercase().collect::<String>() + &c.as_str().to_lowercase(),
        None => String::new(),
    }
}

/// Hazardous events, newest first: by region(s), type, alert, period (overlap) and HIP (with descendants).
pub async fn list_events(db: &Db, cat: &str, f: &EventFilters, limit: i64, offset: i64) -> DbResult<Value> {
    let (mut wh, mut p): (Vec<&str>, Vec<P>) = (vec![], vec![]);
    if let Some(r) = f.reg_id.as_deref().filter(|r| !r.is_empty()) {
        wh.push("e.regions && %s::varchar[]");
        p.push(P::TextArr(regions_of(r)));
    }
    if let Some(t) = f.event_type.as_deref().filter(|t| !t.is_empty()) {
        wh.push("e.event_type = ANY(%s)");
        p.push(P::TextArr(t.split(',').map(|x| x.trim().to_uppercase()).collect()));
    }
    if let Some(a) = f.alert_level.as_deref().filter(|a| !a.is_empty()) {
        wh.push("e.alert_level = ANY(%s)");
        p.push(P::TextArr(a.split(',').map(|x| capitalize(x.trim())).collect()));
    }
    if let Some(d) = f.date_from.as_deref().filter(|d| !d.is_empty()) {
        wh.push("COALESCE(e.date_to, e.date_from) >= %s::date");
        p.push(P::from(d));
    }
    if let Some(d) = f.date_to.as_deref().filter(|d| !d.is_empty()) {
        wh.push("e.date_from < %s::date + 1");
        p.push(P::from(d));
    }
    if let Some(h) = f.hip_id.as_deref().filter(|h| !h.is_empty()) {
        wh.push("e.hip_id = ANY(%s)");
        p.push(P::TextArr(hips_index(db, cat).await?.descendants(h)));
    }
    let w = if wh.is_empty() { String::new() } else { format!("WHERE {}", wh.join(" AND ")) };
    let total = db.scalar(&format!("SELECT count(*) AS n FROM dmg.events e {w}"), &p).await?;
    let mut pp = p.clone();
    pp.push(P::Int(limit));
    pp.push(P::Int(offset));
    let rows = db
        .all(
            &format!(
                "SELECT {EVENT_COLUMNS} FROM dmg.events e LEFT JOIN dmg.groups g ON g.id = e.hip_id
            {w} ORDER BY e.date_from DESC NULLS LAST, e.event_id LIMIT %s OFFSET %s"
            ),
            &pp,
        )
        .await?;
    Ok(json!({"total": total, "limit": limit, "offset": offset, "events": rows}))
}

pub async fn get_event(db: &Db, event_id: &str) -> DbResult<Option<Row>> {
    db.one(
        &format!(
            "SELECT {EVENT_COLUMNS}, e.data, e.imported, e.updated,
                   (SELECT count(*) FROM dmg.event_records x WHERE x.event_id = e.event_id) AS linked_records
            FROM dmg.events e LEFT JOIN dmg.groups g ON g.id = e.hip_id WHERE e.event_id = %s"
        ),
        &params![event_id],
    )
    .await
}

/// Names of geo units by guuid (COALESCE(label, fullname, name)) with their layer.
pub async fn unit_names(db: &Db, ids: Vec<String>) -> DbResult<HashMap<String, Row>> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    Ok(db
        .all("SELECT guuid, COALESCE(label, fullname, name) AS name, lay_id FROM geo.layer_data WHERE guuid = ANY(%s)", &params![ids])
        .await?
        .into_iter()
        .map(|r| (s(&r, "guuid").unwrap_or_default(), r))
        .collect())
}
