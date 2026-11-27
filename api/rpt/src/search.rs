// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Reports retrieval index (rpt.rp_embeddings). Text chunks of reports, sections,
// citations, functions, calculators and reference datasets, with an embedding when EMBEDDING_PROVIDER
// is set (OpenAI or Ollama) and always a full-text column. Search is semantic (cosine, pgvector or
// real[]) when the index has vectors of the configured model, else full-text, else substring.

use std::time::Duration;

use dix_common::app::Core;
use dix_common::db::{DbError, P, execute_on};
use dix_common::jsonx::py_sum;
use dix_common::params;
use serde_json::{Value, json};

const CHUNK: usize = 1200;
const OVERLAP: usize = 150;

fn embedding_model(c: &Core) -> Option<String> {
    let s = &c.settings;
    match s.get("EMBEDDING_PROVIDER").as_deref() {
        Some("openai") if s.get("OPENAI_API_KEY").is_some() => Some(s.get("OPENAI_EMBEDDING_MODEL").unwrap_or("text-embedding-3-small".into())),
        Some("ollama") if s.get("OLLAMA_URL").is_some() => Some(s.get("OLLAMA_EMBEDDING_MODEL").unwrap_or("nomic-embed-text".into())),
        _ => None,
    }
}

/// Vectors for texts with the configured provider, or None when there is none.
async fn embed(c: &Core, texts: &[String]) -> Result<Option<Vec<Vec<f64>>>, String> {
    let Some(model) = embedding_model(c) else { return Ok(None) };
    if texts.is_empty() {
        return Ok(None);
    }
    let h = reqwest::Client::builder().timeout(Duration::from_secs(60)).connect_timeout(Duration::from_secs(10)).build().unwrap_or_default();
    let floats = |v: &Value| -> Vec<f64> { v.as_array().map(|a| a.iter().map(|x| x.as_f64().unwrap_or(0.0)).collect()).unwrap_or_default() };
    if c.settings.get("EMBEDDING_PROVIDER").as_deref() == Some("openai") {
        let r = h
            .post("https://api.openai.com/v1/embeddings")
            .bearer_auth(c.settings.get("OPENAI_API_KEY").unwrap_or_default())
            .json(&json!({"model": model, "input": texts}))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !r.status().is_success() {
            return Err(format!("embeddings: HTTP {}", r.status().as_u16()));
        }
        let mut data = r.json::<Value>().await.map_err(|e| e.to_string())?["data"].as_array().cloned().unwrap_or_default();
        data.sort_by_key(|d| d["index"].as_i64().unwrap_or(0));
        return Ok(Some(data.iter().map(|d| floats(&d["embedding"])).collect()));
    }
    let url = format!("{}/api/embed", c.settings.get("OLLAMA_URL").unwrap_or_default().trim_end_matches('/'));
    let r = h.post(&url).json(&json!({"model": model, "input": texts})).send().await.map_err(|e| e.to_string())?;
    if !r.status().is_success() {
        return Err(format!("embeddings: HTTP {}", r.status().as_u16()));
    }
    let v = r.json::<Value>().await.map_err(|e| e.to_string())?;
    Ok(Some(v["embeddings"].as_array().into_iter().flatten().map(floats).collect()))
}

/// 'vector' (pgvector), '_float4' (real[]) or None when the table is missing.
async fn vector_type(c: &Core) -> Result<Option<String>, DbError> {
    let row = c
        .db
        .one(
            "SELECT udt_name FROM information_schema.columns
                       WHERE table_schema = 'rpt' AND table_name = 'rp_embeddings' AND column_name = 'embedding'",
            &[],
        )
        .await?;
    Ok(row.and_then(|r| r.get("udt_name").and_then(Value::as_str).map(str::to_string)))
}

fn chars(s: &str) -> usize {
    s.chars().count()
}

fn take(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// Paragraph-aware chunks of about `size` characters; long paragraphs are cut with overlap.
pub fn chunks(text: &str) -> Vec<String> {
    let text = text.trim();
    if text.is_empty() {
        return vec![];
    }
    let (mut parts, mut current) = (vec![], String::new());
    for para in text.split("\n\n").map(str::trim).filter(|p| !p.is_empty()) {
        let mut para = para.to_string();
        while chars(&para) > CHUNK {
            if !current.is_empty() {
                parts.push(std::mem::take(&mut current));
            }
            parts.push(take(&para, CHUNK));
            para = para.chars().skip(CHUNK - OVERLAP).collect();
        }
        if !current.is_empty() && chars(&current) + chars(&para) + 2 > CHUNK {
            parts.push(std::mem::take(&mut current));
        }
        current = if current.is_empty() { para } else { format!("{current}\n\n{para}") };
    }
    if !current.is_empty() {
        parts.push(current);
    }
    parts
}

fn t(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(x) => crate::peers::python_str(x),
    }
}

fn t_none(v: Option<&Value>) -> String {
    crate::peers::python_str(v.unwrap_or(&Value::Null))
}

/// (object_type, object_id, text) for one report.
async fn report_documents(c: &Core, rep_id: &str) -> Result<Vec<(String, String, String)>, DbError> {
    let Some(rep) = c.db.one("SELECT rep_id, title, author, summary FROM rpt.reports WHERE rep_id = %s", &params![rep_id]).await? else {
        return Ok(vec![]);
    };
    let title = t_none(rep.get("title"));
    let mut docs = vec![("report".to_string(), rep_id.to_string(), format!("{title}\n\n{}\n\nAuthor: {}", t(rep.get("summary")), t_none(rep.get("author"))))];
    for s in c
        .db
        .all(
            "SELECT s.sct_id, s.subtitle, s.observation,
                      string_agg(DISTINCT q.name, '; ') AS queries, string_agg(DISTINCT r.name, '; ') AS results,
                      string_agg(DISTINCT c.name, '; ') AS scenarios
               FROM rpt.rpsections s
               LEFT JOIN rpt.rpqueries q ON q.sct_id = s.sct_id
               LEFT JOIN rpt.rpresults r ON r.qry_id = q.qry_id
               LEFT JOIN rpt.rpscenarios c ON c.sct_id = s.sct_id
               WHERE s.rep_id = %s GROUP BY s.sct_id",
            &params![rep_id],
        )
        .await?
    {
        let sub = s.get("subtitle").and_then(Value::as_str).filter(|x| !x.is_empty()).unwrap_or("Section");
        let parts: Vec<String> = [
            Some(format!("{title} - {sub}")),
            s.get("observation").and_then(Value::as_str).filter(|x| !x.is_empty()).map(str::to_string),
            s.get("queries").and_then(Value::as_str).filter(|x| !x.is_empty()).map(|x| format!("Queries: {x}")),
            s.get("results").and_then(Value::as_str).filter(|x| !x.is_empty()).map(|x| format!("Results: {x}")),
            s.get("scenarios").and_then(Value::as_str).filter(|x| !x.is_empty()).map(|x| format!("Scenarios: {x}")),
        ]
        .into_iter()
        .flatten()
        .collect();
        docs.push(("section".into(), t_none(s.get("sct_id")), parts.join("\n\n")));
    }
    for cit in c.db.all("SELECT cit_id, citation, url FROM rpt.rpcitations WHERE rep_id = %s", &params![rep_id]).await? {
        docs.push(("citation".into(), t_none(cit.get("cit_id")), format!("{} {}", t_none(cit.get("citation")), t(cit.get("url")))));
    }
    Ok(docs)
}

async fn catalog_documents(c: &Core) -> Result<Vec<(String, String, String)>, DbError> {
    let mut docs = vec![];
    for f in c.db.all("SELECT fnc_id, name, description, citation, disclaimer FROM rpt.rp_functions", &[]).await? {
        docs.push(("function".into(), t_none(f.get("fnc_id")), format!("{}\n\n{}\n\n{}\n\n{}", t_none(f.get("name")), t(f.get("description")), t(f.get("citation")), t(f.get("disclaimer")))));
    }
    for x in c.db.all("SELECT calc_id, name, description, disclaimer FROM rpt.rp_calculators", &[]).await? {
        docs.push(("calculator".into(), t_none(x.get("calc_id")), format!("{}\n\n{}\n\n{}", t_none(x.get("name")), t(x.get("description")), t(x.get("disclaimer")))));
    }
    for r in c.db.all("SELECT ref_id, name, description, citation FROM ref.reference", &[]).await? {
        docs.push(("reference".into(), t_none(r.get("ref_id")), format!("{}\n\n{}\n\nSource: {}", t_none(r.get("name")), t(r.get("description")), t(r.get("citation")))));
    }
    Ok(docs)
}

async fn write(c: &Core, docs: Vec<(String, String, String)>, rep_id: Option<&str>, delete_sql: &str, delete_params: Vec<P>) -> Result<Value, String> {
    let rows: Vec<(String, String, usize, String)> = docs.into_iter().flat_map(|(t, oid, body)| chunks(&body).into_iter().enumerate().map(move |(i, x)| (t.clone(), oid.clone(), i, x)).collect::<Vec<_>>()).collect();
    let model = embedding_model(c).unwrap_or("none".into());
    let vectors = if model != "none" && !rows.is_empty() { embed(c, &rows.iter().map(|r| r.3.clone()).collect::<Vec<_>>()).await? } else { None };
    let vtype = vector_type(c).await.map_err(|e| e.0)?.ok_or("rpt.rp_embeddings is missing - run dix-migrate")?;
    let cast = if vtype == "vector" { "::text::vector" } else { "::real[]" };
    let e = |e: DbError| e.0;
    let mut client = c.db.client().await.map_err(e)?;
    let tx = client.transaction().await.map_err(|x| x.to_string())?;
    execute_on(&tx, delete_sql, &delete_params).await.map_err(e)?;
    let sql = format!("INSERT INTO rpt.rp_embeddings (object_type, object_id, chunk_no, content, model, embedding, rep_id) VALUES (%s, %s, %s, %s, %s, %s{cast}, %s)");
    for (n, (t, oid, i, text)) in rows.iter().enumerate() {
        let emb = match &vectors {
            Some(v) if vtype == "vector" => P::Text(format!("[{}]", v[n].iter().map(|x| dix_common::jsonx::py_float_repr(*x)).collect::<Vec<_>>().join(", "))),
            Some(v) => P::FloatArr(v[n].clone()),
            None => P::Null,
        };
        execute_on(&tx, &sql, &[P::from(t.as_str()), P::from(oid.as_str()), P::Int(*i as i64), P::from(text.as_str()), P::from(model.as_str()), emb, P::from(rep_id.map(str::to_string))])
            .await
            .map_err(e)?;
    }
    tx.commit().await.map_err(|x| x.to_string())?;
    Ok(json!({"chunks": rows.len(), "model": model, "embedded": vectors.is_some()}))
}

/// Re-indexes one report (its rows are replaced).
pub async fn index_report(c: &Core, rep_id: &str) -> Result<Value, String> {
    let docs = report_documents(c, rep_id).await.map_err(|e| e.0)?;
    write(c, docs, Some(rep_id), "DELETE FROM rpt.rp_embeddings WHERE rep_id = %s", params![rep_id]).await
}

/// Re-indexes functions, calculators and reference datasets.
pub async fn index_catalog(c: &Core) -> Result<Value, String> {
    let docs = catalog_documents(c).await.map_err(|e| e.0)?;
    write(c, docs, None, "DELETE FROM rpt.rp_embeddings WHERE rep_id IS NULL AND object_type IN ('function', 'calculator', 'reference')", vec![]).await
}

pub async fn reindex_all(c: &Core) -> Result<Value, String> {
    c.db.execute("DELETE FROM rpt.rp_embeddings WHERE rep_id IS NOT NULL AND rep_id NOT IN (SELECT rep_id FROM rpt.reports)", &[]).await.map_err(|e| e.0)?;
    let catalog = index_catalog(c).await?;
    let (mut reports, mut chunks_n) = (0, 0i64);
    for r in c.db.all("SELECT rep_id FROM rpt.reports ORDER BY rep_id", &[]).await.map_err(|e| e.0)? {
        chunks_n += index_report(c, &t_none(r.get("rep_id"))).await?["chunks"].as_i64().unwrap_or(0);
        reports += 1;
    }
    chunks_n += catalog["chunks"].as_i64().unwrap_or(0);
    Ok(json!({"catalog": catalog, "reports": reports, "chunks": chunks_n}))
}

/// Best chunks for `text`, optionally within one report or some object types.
pub async fn search(c: &Core, text: &str, rep_id: Option<&str>, types: Option<Vec<String>>, limit: i64) -> Result<Value, String> {
    let e = |e: DbError| e.0;
    let (mut wh, mut p): (Vec<&str>, Vec<P>) = (vec!["true"], vec![]);
    if let Some(r) = rep_id.filter(|r| !r.is_empty()) {
        wh.push("e.rep_id = %s");
        p.push(P::from(r));
    }
    if let Some(t) = types.filter(|t| !t.is_empty()) {
        wh.push("e.object_type = ANY(%s)");
        p.push(P::TextArr(t));
    }
    let w = wh.join(" AND ");
    let cols = "e.object_type, e.object_id, e.chunk_no, e.rep_id, e.content";
    let model = embedding_model(c);
    let vtype = vector_type(c).await.map_err(e)?;
    if let (Some(model), Some(vtype)) = (&model, &vtype)
        && c.db.one("SELECT 1 FROM rpt.rp_embeddings WHERE model = %s AND embedding IS NOT NULL LIMIT 1", &params![model.as_str()]).await.map_err(e)?.is_some()
    {
        let vec = embed(c, &[text.to_string()]).await?.and_then(|v| v.into_iter().next()).unwrap_or_default();
        let (score, extra) = if vtype == "vector" {
            ("1 - (e.embedding <=> %s::text::vector)".to_string(), vec![P::Text(format!("[{}]", vec.iter().map(|x| dix_common::jsonx::py_float_repr(*x)).collect::<Vec<_>>().join(", ")))])
        } else {
            (
                "(SELECT sum(a * b) FROM unnest(e.embedding, %s::real[]) AS t(a, b))
                       / NULLIF(sqrt((SELECT sum(a * a) FROM unnest(e.embedding) AS t(a))) * %s, 0)"
                    .to_string(),
                vec![P::FloatArr(vec.clone()), P::Float(py_sum(vec.iter().map(|v| v * v)).sqrt())],
            )
        };
        let mut pp = extra;
        pp.extend(p);
        pp.push(P::from(model.as_str()));
        pp.push(P::Int(limit));
        let rows = c
            .db
            .all(
                &format!(
                    "SELECT {cols}, ({score})::float8 AS score FROM rpt.rp_embeddings e
                WHERE {w} AND e.model = %s AND e.embedding IS NOT NULL
                ORDER BY score DESC NULLS LAST LIMIT %s"
                ),
                &pp,
            )
            .await
            .map_err(e)?;
        return Ok(json!({"mode": "semantic", "model": model, "results": rows}));
    }
    let lexical = format!(
        "SELECT DISTINCT ON (e.object_type, e.object_id, e.chunk_no) {cols},
                         ts_rank(e.tsv, websearch_to_tsquery('simple', %s))::float8 AS score
                  FROM rpt.rp_embeddings e
                  WHERE {w} AND e.tsv @@ websearch_to_tsquery('simple', %s)"
    );
    let mut pp = vec![P::from(text)];
    pp.extend(p.clone());
    pp.push(P::from(text));
    pp.push(P::Int(limit));
    let rows = c.db.all(&format!("SELECT * FROM ({lexical}) x ORDER BY score DESC LIMIT %s"), &pp).await.map_err(e)?;
    if !rows.is_empty() {
        return Ok(json!({"mode": "fulltext", "model": null, "results": rows}));
    }
    let mut pp = p;
    pp.push(P::Text(format!("%{}%", text.trim())));
    pp.push(P::Int(limit));
    let rows = c
        .db
        .all(
            &format!(
                "SELECT DISTINCT ON (e.object_type, e.object_id, e.chunk_no) {cols}, 0::float8 AS score
            FROM rpt.rp_embeddings e WHERE {w} AND e.content ILIKE %s LIMIT %s"
            ),
            &pp,
        )
        .await
        .map_err(e)?;
    Ok(json!({"mode": "substring", "model": null, "results": rows}))
}
