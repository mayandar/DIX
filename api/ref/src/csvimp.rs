// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Reference CSV import - the logic behind DIX_4's 3-step wizard (preview, resolve
// geography, import) without SQL: parsing with delimiter sniffing (as Python's csv.Sniffer), long
// (one value column) and wide (one column per year) layouts, tolerant year/number parsing, and
// matching raw place values (geo_id, admin code, ISO code or name, accents and case ignored,
// optionally under a parent column) to the region's admin units.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use indexmap::IndexMap;
use regex::Regex;
use serde_json::{Map, Value, json};
use unicode_normalization::UnicodeNormalization;

use crate::queries::ItemRow;

static YEAR_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*(\d{4})\s*$").unwrap());
static YEAR_RANGE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*(\d{4})\s*[-/–]\s*(\d{4})\s*$").unwrap());
static DATE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*(\d{4})-\d{1,2}(-\d{1,2})?").unwrap());
static THOUSANDS_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^-?\d{1,3}(,\d{3}){2,}$").unwrap());
const MISSING: &[&str] = &["", "-", "..", "na", "n/a", "nan", "null", "none", "#n/a"];
const MAX_ISSUES: usize = 200;
/// geo_map key for a (parent, value) pair when a parent column is used
pub const KEY_SEP: char = '\u{1f}';

/// A CSV row as Python's DictReader gives it: column -> value (None when the row is short), and
/// the extra fields of a long row under the key None (written "null" in JSON).
#[derive(Clone, Debug, Default)]
pub struct CsvRow {
    pub fields: IndexMap<String, Option<String>>,
    pub extra: Vec<String>,
}

impl CsvRow {
    pub fn get(&self, k: &str) -> Option<&str> {
        self.fields.get(k).and_then(|v| v.as_deref())
    }

    pub fn to_json(&self) -> Value {
        let mut m: Map<String, Value> = self.fields.iter().map(|(k, v)| (k.clone(), json!(v))).collect();
        if !self.extra.is_empty() {
            m.insert("null".into(), json!(self.extra));
        }
        Value::Object(m)
    }
}

const DELIMITERS: &[char] = &[',', ';', '\t'];

/// CPython csv.Sniffer._guess_quote_and_delimiter: a quoted field next to delimiters.
/// Returns (quotechar, delimiter, skipinitialspace); delimiter None when not found.
fn guess_quote_and_delimiter(data: &str) -> Option<(char, Option<char>, bool)> {
    let patterns = [
        r#"(?sm)(?P<delim>[^\w\n"'])(?P<space> ?)(?P<quote>["']).*?(?P=quote)(?P=delim)"#, // ,".*?",
        r#"(?sm)(?:^|\n)(?P<quote>["']).*?(?P=quote)(?P<delim>[^\w\n"'])(?P<space> ?)"#, //  ".*?",
        r#"(?sm)(?P<delim>[^\w\n"'])(?P<space> ?)(?P<quote>["']).*?(?P=quote)(?:$|\n)"#, // ,".*?"
        r#"(?sm)(?:^|\n)(?P<quote>["']).*?(?P=quote)(?:$|\n)"#,                         //  ".*?"
    ];
    for pat in patterns {
        let re = fancy_regex::Regex::new(pat).ok()?;
        let caps: Vec<fancy_regex::Captures> = re.captures_iter(data).filter_map(Result::ok).collect();
        if caps.is_empty() {
            continue;
        }
        let mut quotes: indexmap::IndexMap<char, usize> = indexmap::IndexMap::new();
        let mut delims: indexmap::IndexMap<char, usize> = indexmap::IndexMap::new();
        let mut spaces = 0;
        for c in &caps {
            if let Some(q) = c.name("quote").and_then(|m| m.as_str().chars().next()) {
                *quotes.entry(q).or_default() += 1;
            }
            let Some(d) = c.name("delim") else { continue };
            if let Some(d) = d.as_str().chars().next().filter(|d| DELIMITERS.contains(d)) {
                *delims.entry(d).or_default() += 1;
            }
            if c.name("space").is_some_and(|s| !s.as_str().is_empty()) {
                spaces += 1;
            }
        }
        // max() keeps the first of equal counts
        let first_max = |m: &indexmap::IndexMap<char, usize>| {
            let best = m.values().copied().max()?;
            m.iter().find(|(_, v)| **v == best).map(|(k, v)| (*k, *v))
        };
        let quote = first_max(&quotes).map(|q| q.0).unwrap_or('"');
        return Some(match first_max(&delims) {
            Some((d, n)) if d != '\n' => (quote, Some(d), n == spaces),
            _ => (quote, None, false),
        });
    }
    None
}

/// CPython csv.Sniffer._guess_delimiter: the character whose count per line is the most consistent.
fn guess_delimiter(data: &str) -> Option<(char, bool)> {
    let lines: Vec<&str> = data.split('\n').filter(|l| !l.is_empty()).collect();
    if lines.is_empty() {
        return None;
    }
    let skip = |d: char| lines[0].matches(d).count() == lines[0].matches(&format!("{d} ")).count();
    let chunk = lines.len().min(10);
    // per character: frequency of each count, in first-seen order
    let mut freq: indexmap::IndexMap<char, indexmap::IndexMap<usize, usize>> = indexmap::IndexMap::new();
    let mut delims: indexmap::IndexMap<char, (usize, i64)> = indexmap::IndexMap::new();
    let (mut start, mut end, mut iteration) = (0usize, chunk, 0usize);
    while start < lines.len() {
        iteration += 1;
        for line in &lines[start..end.min(lines.len())] {
            for &ch in DELIMITERS {
                *freq.entry(ch).or_default().entry(line.matches(ch).count()).or_default() += 1;
            }
        }
        let mut modes: Vec<(char, (usize, i64))> = vec![];
        for (ch, items) in &freq {
            if items.len() == 1 && items.contains_key(&0) {
                continue;
            }
            let best = *items.values().max().unwrap();
            let (&count, &times) = items.iter().find(|(_, t)| **t == best).unwrap();
            let rest: usize = items.iter().filter(|(c, _)| **c != count).map(|(_, t)| *t).sum();
            modes.push((*ch, (count, times as i64 - if items.len() > 1 { rest as i64 } else { 0 })));
        }
        let total = (chunk * iteration).min(lines.len()) as f64;
        let mut consistency = 1.0;
        while delims.is_empty() && consistency >= 0.9 {
            for (k, v) in &modes {
                if v.0 > 0 && v.1 > 0 && v.1 as f64 / total >= consistency {
                    delims.insert(*k, *v);
                }
            }
            consistency -= 0.01;
        }
        if delims.len() == 1 {
            let d = *delims.keys().next().unwrap();
            return Some((d, skip(d)));
        }
        start = end;
        end += chunk;
    }
    if delims.is_empty() {
        return None;
    }
    for d in [',', '\t', ';'] {
        if delims.contains_key(&d) {
            return Some((d, skip(d)));
        }
    }
    None
}

/// Python csv.Sniffer().sniff(sample, delimiters=",;\t"): (delimiter, quotechar, skipinitialspace);
/// None when it cannot tell (Python then reads with the excel dialect: comma).
fn sniff(sample: &str) -> Option<(char, char, bool)> {
    let (quote, delim, skip) = guess_quote_and_delimiter(sample).unwrap_or(('"', None, false));
    match delim {
        Some(d) => Some((d, quote, skip)),
        None => guess_delimiter(sample).map(|(d, s)| (d, quote, s)),
    }
}

/// Sniffs the delimiter (, ; tab; falls back to comma); returns (columns, rows).
pub fn parse_csv_text(csv_text: &str) -> (Vec<String>, Vec<CsvRow>) {
    let normalized = csv_text.trim_start_matches('\u{feff}').replace("\r\n", "\n").replace('\r', "\n");
    let sample: String = normalized.chars().take(8192).collect();
    let (delim, quote, skip_space) = sniff(&sample).unwrap_or((',', '"', false));
    let mut reader = csv::ReaderBuilder::new()
        .delimiter(delim as u8)
        .quote(quote as u8)
        .has_headers(false)
        .flexible(true)
        .trim(csv::Trim::None)
        .from_reader(normalized.as_bytes());
    let mut records = reader.records().filter_map(Result::ok).map(|r| {
        r.iter().map(|f| if skip_space { f.trim_start_matches(' ').to_string() } else { f.to_string() }).collect::<Vec<String>>()
    });
    let Some(header) = records.next() else { return (vec![], vec![]) };
    let columns: Vec<String> = header.iter().map(|c| c.trim().to_string()).collect();
    let mut rows = vec![];
    for rec in records {
        if rec.is_empty() || (rec.len() == 1 && rec[0].is_empty()) {
            continue; // blank line
        }
        let mut row = CsvRow::default();
        for (i, c) in columns.iter().enumerate() {
            row.fields.insert(c.clone(), rec.get(i).cloned());
        }
        if rec.len() > columns.len() {
            row.extra = rec[columns.len()..].to_vec();
        }
        if row.fields.values().any(|v| v.as_deref().is_some_and(|s| !s.trim().is_empty())) {
            rows.push(row);
        }
    }
    (columns, rows)
}

fn is_year_header(c: &str) -> bool {
    YEAR_RE.is_match(c) || YEAR_RANGE_RE.is_match(c)
}

/// Columns whose header is a year (wide layout, e.g. World Bank downloads).
pub fn year_columns(columns: &[String]) -> Vec<String> {
    columns.iter().filter(|c| is_year_header(c)).cloned().collect()
}

/// Lower case, accents removed, punctuation folded to single spaces.
pub fn normalize(text: &str) -> String {
    let ascii: String = text.nfkd().filter(char::is_ascii).collect::<String>().to_lowercase();
    let mut out = String::new();
    let mut gap = false;
    for c in ascii.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            if gap && !out.is_empty() {
                out.push(' ');
            }
            gap = false;
            out.push(c);
        } else {
            gap = true;
        }
    }
    out
}

/// A first guess for the wizard's column mapping: wide if 2+ headers are years, else long by header words.
pub fn suggest_mapping(columns: &[String]) -> Value {
    let years = year_columns(columns);
    let others: Vec<&String> = columns.iter().filter(|c| !years.contains(c)).collect();
    let pick = |words: &[&str], avoid: &[Option<&String>]| -> Option<String> {
        for w in words {
            for c in &others {
                if avoid.iter().any(|a| *a == Some(*c)) {
                    continue;
                }
                if normalize(c).split(' ').any(|x| x == *w) {
                    return Some((*c).clone());
                }
            }
        }
        None
    };
    let geo = pick(&["geo", "guuid", "code", "codigo", "cod", "divipola", "iso", "iso3"], &[])
        .or_else(|| {
            pick(
                &[
                    "municipio", "municipality", "district", "distrito", "place", "admin", "name", "nombre", "departamento", "province",
                    "provincia", "state", "estado", "region", "country", "pais",
                ],
                &[],
            )
        })
        .or_else(|| others.first().map(|c| (*c).clone()));
    let parent = pick(&["departamento", "department", "province", "provincia", "state", "estado", "region"], &[geo.as_ref()]);
    if years.len() >= 2 {
        return json!({"layout": "wide", "geo_column": geo, "parent_column": parent, "year_columns": years});
    }
    let year = pick(&["year", "ano", "anio", "periodo", "period", "date", "fecha"], &[geo.as_ref()]);
    let value = pick(&["value", "valor", "total", "amount", "population", "poblacion"], &[geo.as_ref(), year.as_ref(), parent.as_ref()]);
    json!({"layout": "long", "geo_column": geo, "parent_column": parent, "year_column": year, "value_column": value})
}

/// Python's float(): also "inf", "nan", "1_000", surrounding spaces.
fn py_float(text: &str) -> Option<f64> {
    let t = text.trim();
    if t.is_empty() {
        return None;
    }
    let t = if t.contains('_') {
        // underscores only between digits
        let ok = t.split('_').all(|p| !p.is_empty()) && t.chars().all(|c| c.is_ascii_digit() || "_.eE+-".contains(c));
        if !ok {
            return None;
        }
        t.replace('_', "")
    } else {
        t.to_string()
    };
    match t.to_lowercase().as_str() {
        "inf" | "+inf" | "infinity" | "+infinity" => Some(f64::INFINITY),
        "-inf" | "-infinity" => Some(f64::NEG_INFINITY),
        "nan" | "+nan" | "-nan" => Some(f64::NAN),
        _ => t.parse::<f64>().ok().filter(|_| !t.to_lowercase().contains("inf") && !t.to_lowercase().contains("nan")),
    }
}

/// '2020', '2020.0', '2018-2020', '2020-06-30' -> (year_ini, year_end or None); (None, None) if invalid.
pub fn parse_year(raw: Option<&str>) -> (Option<i64>, Option<i64>) {
    let text = raw.unwrap_or("").trim();
    if let Some(m) = YEAR_RANGE_RE.captures(text) {
        let (a, b): (i64, i64) = (m[1].parse().unwrap(), m[2].parse().unwrap());
        return if b >= a { (Some(a), Some(b)) } else { (None, None) };
    }
    if let Some(m) = DATE_RE.captures(text)
        && !YEAR_RE.is_match(text)
    {
        return (Some(m[1].parse().unwrap()), None);
    }
    match py_float(text) {
        Some(y) if y.fract() == 0.0 && (1000.0..=3000.0).contains(&y) => (Some(y as i64), None),
        _ => (None, None),
    }
}

/// '1234.5', '1,234.5', '1.234,5', '1234,5', '12 345', '45%' -> number; Err for text that is not a
/// number; Ok(None) for blanks.
pub fn parse_number(raw: Option<&str>, decimal: &str) -> Result<Option<f64>, ()> {
    let mut text = raw.unwrap_or("").trim().replace('\u{a0}', "").replace(' ', "");
    while text.ends_with('%') {
        text.pop();
    }
    if MISSING.contains(&text.to_lowercase().as_str()) {
        return Ok(None);
    }
    let text = if decimal == "," {
        text.replace('.', "").replace(',', ".")
    } else if decimal == "." {
        text.replace(',', "")
    } else if text.contains(',') && text.contains('.') {
        if text.rfind(',') > text.rfind('.') { text.replace('.', "").replace(',', ".") } else { text.replace(',', "") }
    } else if text.contains(',') {
        if THOUSANDS_RE.is_match(&text) { text.replace(',', "") } else { text.replace(',', ".") }
    } else {
        text
    };
    py_float(&text).map(Some).ok_or(())
}

pub fn geo_key(value: &str, parent: Option<&str>) -> String {
    match parent {
        Some(p) => format!("{p}{KEY_SEP}{value}"),
        None => value.to_string(),
    }
}

// ------------------------------------------------------------------ matching

struct Unit {
    geo_id: String,
    level: Option<i64>,
    names: Vec<String>,
    row: dix_common::Row,
}

/// Matches raw place values to a region's admin units. Rank 0: geo_id, admin code or ISO code;
/// 1: whole name; 2: name contains the value.
pub struct GeoMatcher {
    units: Vec<Unit>,
    by_code: HashMap<String, Vec<usize>>,
    by_name: HashMap<String, Vec<usize>>,
    by_number: HashMap<String, Vec<usize>>, // numeric codes lose leading zeros in spreadsheets
}

fn text_of(r: &dix_common::Row, k: &str) -> String {
    match r.get(k) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Null) | None => String::new(),
        Some(v) => v.to_string(),
    }
}

fn is_digits(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_ascii_digit())
}

impl GeoMatcher {
    pub fn new(rows: Vec<dix_common::Row>) -> GeoMatcher {
        let mut m = GeoMatcher { units: vec![], by_code: HashMap::new(), by_name: HashMap::new(), by_number: HashMap::new() };
        for r in rows {
            let mut names: Vec<String> = vec![];
            for k in ["name", "label", "fullname"] {
                let n = normalize(&text_of(&r, k));
                if !n.is_empty() && !names.contains(&n) {
                    names.push(n);
                }
            }
            let mut codes: Vec<String> = vec![];
            for k in ["geo_id", "code", "iso_code"] {
                let c = text_of(&r, k).trim().to_lowercase();
                if !c.is_empty() && !codes.contains(&c) {
                    codes.push(c);
                }
            }
            let i = m.units.len();
            for c in &codes {
                m.by_code.entry(c.clone()).or_default().push(i);
                if is_digits(c) {
                    m.by_number.entry(c.trim_start_matches('0').to_string()).or_default().push(i);
                }
            }
            for n in &names {
                m.by_name.entry(n.clone()).or_default().push(i);
            }
            m.units.push(Unit { geo_id: text_of(&r, "geo_id"), level: r.get("level").and_then(Value::as_i64), names, row: r });
        }
        m
    }

    /// Candidates for `value`, best first; `within` restricts to descendants of those geo_ids.
    pub fn matches(&self, value: &str, level: Option<i64>, within: Option<&[String]>, limit: usize) -> Vec<Value> {
        let ok = |u: &Unit| {
            if level.is_some() && u.level != level {
                return false;
            }
            within.is_none_or(|w| w.iter().any(|p| u.geo_id.starts_with(p.as_str()) && u.geo_id != *p))
        };
        let raw = value.trim();
        let norm = normalize(raw);
        if norm.is_empty() {
            return vec![];
        }
        let mut seen: HashSet<usize> = HashSet::new();
        let mut out: Vec<(i64, usize)> = vec![];
        let add = |rank: i64, idx: Vec<usize>, seen: &mut HashSet<usize>, out: &mut Vec<(i64, usize)>| {
            let mut idx = idx;
            idx.sort_by(|a, b| {
                let (ua, ub) = (&self.units[*a], &self.units[*b]);
                (ua.geo_id.chars().count(), &ua.geo_id).cmp(&(ub.geo_id.chars().count(), &ub.geo_id))
            });
            for i in idx {
                let gid_seen = out.iter().any(|(_, j)| self.units[*j].geo_id == self.units[i].geo_id);
                if !seen.contains(&i) && !gid_seen && ok(&self.units[i]) {
                    seen.insert(i);
                    out.push((rank, i));
                }
            }
        };
        add(0, self.by_code.get(&raw.to_lowercase()).cloned().unwrap_or_default(), &mut seen, &mut out);
        if is_digits(raw) {
            add(0, self.by_number.get(raw.trim_start_matches('0')).cloned().unwrap_or_default(), &mut seen, &mut out);
        }
        add(1, self.by_name.get(&norm).cloned().unwrap_or_default(), &mut seen, &mut out);
        if out.len() < limit && norm.chars().count() >= 3 {
            let idx: Vec<usize> = self.units.iter().enumerate().filter(|(_, u)| u.names.iter().any(|n| n.contains(&norm))).map(|(i, _)| i).collect();
            add(2, idx, &mut seen, &mut out);
        }
        out.into_iter().take(limit).map(|(rank, i)| candidate(&self.units[i], rank)).collect()
    }
}

fn candidate(u: &Unit, rank: i64) -> Value {
    let r = &u.row;
    let first = ["label", "fullname", "name"].iter().find_map(|k| r.get(*k).filter(|v| v.as_str().is_some_and(|s| !s.is_empty())).cloned());
    json!({
        "geo_id": u.geo_id,
        "geo_name": first.unwrap_or(json!(u.geo_id)),
        "fullname": r.get("fullname"),
        "code": r.get("code"),
        "iso_code": r.get("iso_code"),
        "lay_id": r.get("lay_id"),
        "level": u.level,
        "match_rank": rank,
    })
}

/// One entry per distinct place value (or parent + value pair) with its candidates and a status:
/// 'matched' (one clear best candidate), 'ambiguous' or 'unmatched'. `key` is the geo_map key.
pub fn resolve(
    rows: &[CsvRow],
    geo_column: &str,
    matcher: &GeoMatcher,
    level: Option<i64>,
    parent_column: Option<&str>,
    parent_level: Option<i64>,
) -> Vec<Value> {
    let mut out = vec![];
    let mut seen: HashSet<String> = HashSet::new();
    let mut parent_cache: HashMap<String, Vec<String>> = HashMap::new();
    for row in rows {
        let value = row.get(geo_column).unwrap_or("").trim().to_string();
        let parent = parent_column.map(|p| row.get(p).unwrap_or("").trim().to_string());
        let key = geo_key(&value, parent.as_deref());
        if value.is_empty() || seen.contains(&key) {
            continue;
        }
        seen.insert(key.clone());
        let mut within: Option<Vec<String>> = None;
        if let Some(p) = &parent {
            let ids = parent_cache
                .entry(p.clone())
                .or_insert_with(|| {
                    if p.is_empty() {
                        vec![]
                    } else {
                        matcher
                            .matches(p, parent_level, None, 3)
                            .into_iter()
                            .filter(|c| c["match_rank"].as_i64().unwrap_or(9) < 2)
                            .filter_map(|c| c["geo_id"].as_str().map(str::to_string))
                            .collect()
                    }
                })
                .clone();
            within = (!ids.is_empty()).then_some(ids);
        }
        let matches = matcher.matches(&value, level, within.as_deref(), 5);
        let top = matches.first().map(|m| m["match_rank"].as_i64().unwrap_or(-1)).unwrap_or(-1);
        let best: Vec<&Value> = matches.iter().filter(|m| m["match_rank"].as_i64() == Some(top)).collect();
        let status = if matches.is_empty() {
            "unmatched"
        } else if best.len() == 1 && best[0]["match_rank"].as_i64().unwrap_or(9) < 2 {
            "matched"
        } else {
            "ambiguous"
        };
        out.push(json!({"key": key, "value": value, "parent": parent, "status": status, "matches": matches}));
    }
    out
}

// -------------------------------------------------------------------- rows

#[derive(Clone, Debug, Default)]
pub struct Mapping {
    pub geo_column: String,
    pub year_column: Option<String>,  // long layout
    pub value_column: Option<String>, // long layout
    pub year_end_column: Option<String>,
    pub months_column: Option<String>,
    pub year_columns: Option<Vec<String>>, // wide layout: one value column per year
    pub parent_column: Option<String>,
    pub decimal: String,
}

/// Err when the mapping names missing or conflicting columns.
pub fn check_mapping(columns: &[String], m: &Mapping) -> Result<(), String> {
    let wide = m.year_columns.as_ref().is_some_and(|y| !y.is_empty());
    let set = |o: &Option<String>| o.as_ref().filter(|s| !s.is_empty()).cloned();
    if !wide && !(set(&m.year_column).is_some() && set(&m.value_column).is_some()) {
        return Err("Give year_column and value_column, or year_columns for a wide CSV".into());
    }
    let mut named: Vec<Option<String>> = vec![Some(m.geo_column.clone()), m.parent_column.clone(), m.year_end_column.clone(), m.months_column.clone()];
    if wide {
        named.extend(m.year_columns.clone().unwrap_or_default().into_iter().map(Some));
    } else {
        named.push(m.year_column.clone());
        named.push(m.value_column.clone());
    }
    let used: Vec<String> = named.into_iter().flatten().filter(|c| !c.is_empty()).collect();
    let missing: Vec<&String> = used.iter().filter(|c| !columns.contains(c)).collect();
    if !missing.is_empty() {
        return Err(format!("Column(s) not found in CSV: {}", missing.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(", ")));
    }
    if used.len() != used.iter().collect::<HashSet<_>>().len() {
        return Err("Each mapped column must be different".into());
    }
    if wide {
        let bad: Vec<String> =
            m.year_columns.clone().unwrap_or_default().into_iter().filter(|c| parse_year(Some(c)) == (None, None)).take(10).collect();
        if !bad.is_empty() {
            return Err(format!("Not year headers: {}", bad.join(", ")));
        }
    }
    if !["auto", ".", ","].contains(&m.decimal.as_str()) {
        return Err("decimal must be auto, '.' or ','".into());
    }
    Ok(())
}

/// CSV rows -> ref_items rows. Returns (items, issues, skipped): a row (or a wide cell) whose place
/// is not in geo_map, or whose year/value cannot be read, is skipped and reported; a later duplicate
/// of the same place and years is skipped too. Blank values are skipped silently in wide CSVs.
pub fn build_items(rows: &[CsvRow], m: &Mapping, geo_map: &Map<String, Value>) -> (Vec<ItemRow>, Vec<Value>, usize) {
    let mut items = vec![];
    let mut issues = vec![];
    let mut skipped = 0usize;
    let mut first_row: HashMap<(String, i64, Option<i64>), usize> = HashMap::new();
    let mut skip = |issues: &mut Vec<Value>, row_no: usize, reason: String, column: Option<&str>| {
        skipped += 1;
        if issues.len() < MAX_ISSUES {
            issues.push(json!({"row": row_no, "column": column, "reason": reason}));
        }
    };
    let wide = m.year_columns.as_ref().is_some_and(|y| !y.is_empty());
    for (i, row) in rows.iter().enumerate() {
        let row_no = i + 2; // row 1 is the header
        let value = row.get(&m.geo_column).unwrap_or("").trim().to_string();
        let parent = m.parent_column.as_ref().filter(|p| !p.is_empty()).map(|p| row.get(p).unwrap_or("").trim().to_string());
        let geo_id = geo_map.get(&geo_key(&value, parent.as_deref())).and_then(Value::as_str).filter(|g| !g.is_empty());
        let Some(geo_id) = geo_id else {
            let where_ = parent.as_ref().filter(|p| !p.is_empty()).map(|p| format!(" in '{p}'")).unwrap_or_default();
            skip(&mut issues, row_no, format!("No geography for '{value}'{where_}"), None);
            continue;
        };
        let months = m.months_column.as_ref().filter(|c| !c.is_empty()).and_then(|c| {
            let t = row.get(c).unwrap_or("").trim().to_string();
            (!t.is_empty()).then_some(t)
        });
        let cells: Vec<(String, Option<i64>, Option<i64>, Option<String>)> = if wide {
            m.year_columns
                .clone()
                .unwrap_or_default()
                .into_iter()
                .map(|c| {
                    let (a, b) = parse_year(Some(&c));
                    let raw = row.get(&c).map(str::to_string);
                    (c, a, b, raw)
                })
                .collect()
        } else {
            let yc = m.year_column.clone().unwrap_or_default();
            let raw_year = row.get(&yc);
            let (ini, mut end) = parse_year(raw_year);
            if ini.is_none() {
                skip(&mut issues, row_no, format!("Invalid year '{}'", raw_year.unwrap_or("None")), Some(&yc));
                continue;
            }
            if let Some(ec) = m.year_end_column.as_ref().filter(|c| !c.is_empty())
                && !row.get(ec).unwrap_or("").trim().is_empty()
            {
                let (e, _) = parse_year(row.get(ec));
                if e.is_none() || e < ini {
                    skip(&mut issues, row_no, format!("Invalid year end '{}'", row.get(ec).unwrap_or("None")), Some(ec));
                    continue;
                }
                end = e;
            }
            let vc = m.value_column.clone().unwrap_or_default();
            let raw = row.get(&vc).map(str::to_string);
            vec![(vc, ini, end, raw)]
        };
        for (column, ini, end, raw) in cells {
            let number = match parse_number(raw.as_deref(), &m.decimal) {
                Ok(n) => n,
                Err(()) => {
                    skip(&mut issues, row_no, format!("Invalid value '{}'", raw.as_deref().unwrap_or("None")), Some(&column));
                    continue;
                }
            };
            let Some(number) = number else {
                if !wide {
                    skip(&mut issues, row_no, "Empty value".into(), Some(&column));
                }
                continue;
            };
            let Some(ini) = ini else { continue };
            let end = if end == Some(ini) { None } else { end };
            let pair = (geo_id.to_string(), ini, end);
            if let Some(first) = first_row.get(&pair) {
                skip(&mut issues, row_no, format!("Duplicate of row {first} (same place and years)"), Some(&column));
                continue;
            }
            first_row.insert(pair, row_no);
            items.push(ItemRow { geo_id: geo_id.to_string(), year_ini: ini, year_end: end, months: months.clone(), value: Some(number) });
        }
    }
    (items, issues, skipped)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses() {
        let (cols, rows) = parse_csv_text("\u{feff}Código;Nombre;2020;2021\r\n05001;Medellín;1.234,5;\r\n;;;\r\n");
        assert_eq!(cols, vec!["Código", "Nombre", "2020", "2021"]);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].get("2020"), Some("1.234,5"));
        assert_eq!(parse_number(Some("1.234,5"), "auto"), Ok(Some(1234.5)));
        assert_eq!(parse_number(Some("1,234,567"), "auto"), Ok(Some(1234567.0)));
        assert_eq!(parse_number(Some("12\u{a0}345 %"), "auto"), Ok(Some(12345.0)));
        assert_eq!(parse_number(Some("abc"), "auto"), Err(()));
        assert_eq!(parse_year(Some("2018-2020")), (Some(2018), Some(2020)));
        assert_eq!(parse_year(Some("2020-06-30")), (Some(2020), None));
        assert_eq!(parse_year(Some("2020.0")), (Some(2020), None));
        assert_eq!(normalize("Bogotá, D.C."), "bogota d c");
        assert_eq!(suggest_mapping(&cols)["layout"], "wide");
    }
}
