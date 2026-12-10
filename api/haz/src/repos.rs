// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Hazards - external repositories of hazardous events, searched live and imported on
// demand: GDACS (www.gdacs.org: earthquakes, tropical cyclones, floods, volcanoes, droughts, wildfires),
// USGS earthquakes (earthquake.usgs.gov, ComCat) and NASA EONET (eonet.gsfc.nasa.gov: storms, fires,
// volcanoes, floods, dust, extreme temperatures...). Each source record becomes a candidate event with
// the same fields as haz.events (HIP, period, severity, countries, intensity, footprint); its id is
// `<repository>:<type>:<source id>`, the one the GDACS bulk importer (dix-haz-gdacs) also uses, so a
// record imported twice is one event.

use chrono::{DateTime, NaiveDate};
use serde_json::{Value, json};

pub struct Repo {
    pub id: &'static str,
    pub name: &'static str,
    pub source: &'static str,
    pub url: &'static str,
    pub description: &'static str,
    /// (type code, label) the search can ask for
    pub types: &'static [(&'static str, &'static str)],
}

pub const REPOS: [Repo; 3] = [
    Repo {
        id: "gdacs",
        name: "GDACS",
        source: "GDACS",
        url: "https://www.gdacs.org",
        description: "Global Disaster Alert and Coordination System (UN, European Commission): alerts with their \
affected countries and footprints (intensity / alert polygons). Alert Green / Orange / Red is the severity \
yellow / orange / red.",
        types: &[("EQ", "Earthquakes"), ("TC", "Tropical cyclones"), ("FL", "Floods"), ("VO", "Volcanoes"), ("DR", "Droughts"), ("WF", "Wildfires")],
    },
    Repo {
        id: "usgs",
        name: "USGS earthquakes",
        source: "USGS",
        url: "https://earthquake.usgs.gov",
        description: "U.S. Geological Survey Comprehensive Catalog (ComCat): earthquakes worldwide with magnitude, depth \
and epicentre (the footprint). The PAGER alert, when given, is the severity (green -> yellow).",
        types: &[("EQ", "Earthquakes")],
    },
    Repo {
        id: "eonet",
        name: "NASA EONET",
        source: "NASA EONET",
        url: "https://eonet.gsfc.nasa.gov",
        description: "NASA Earth Observatory Natural Event Tracker: natural events curated from several sources, with \
their positions over time (a storm's track, a fire's location) as the footprint. No severity.",
        types: &[
            ("severeStorms", "Severe storms"),
            ("wildfires", "Wildfires"),
            ("volcanoes", "Volcanoes"),
            ("floods", "Floods"),
            ("drought", "Drought"),
            ("dustHaze", "Dust and haze"),
            ("earthquakes", "Earthquakes"),
            ("landslides", "Landslides"),
            ("snow", "Snow"),
            ("tempExtremes", "Temperature extremes"),
        ],
    },
];

pub fn repo(id: &str) -> Option<&'static Repo> {
    REPOS.iter().find(|r| r.id == id)
}

const GDACS: &str = "https://www.gdacs.org/gdacsapi/api";
const USGS: &str = "https://earthquake.usgs.gov/fdsnws/event/1/query";
const EONET: &str = "https://eonet.gsfc.nasa.gov/api/v3/events";
const UA: &str = "dix-haz (OSSO Foundation)";

/// What a search asks a repository for.
pub struct Search {
    pub types: Vec<String>,
    pub date_from: NaiveDate,
    pub date_to: NaiveDate,
    /// a DIX region: (ISO3, name, [min lon, min lat, max lon, max lat])
    pub region: Option<(String, String, [f64; 4])>,
    pub severities: Vec<String>,
    pub min_magnitude: f64,
    pub limit: usize,
}

const HIP_EQ: &str = "hips210_78531";

fn gdacs_hip(t: &str) -> Option<&'static str> {
    Some(match t {
        "EQ" => HIP_EQ,
        "TC" => "hips210_78622",
        "FL" => "hips210_94492",
        "VO" => "hips210_1069", // the Volcanic cluster: GDACS does not say which volcanic hazard
        "DR" => "hips210_78600",
        "WF" => "hips210_78521",
        _ => return None,
    })
}

/// An EONET category (and the event's title, for storms and temperatures) -> its HIP.
pub fn eonet_hip(category: &str, title: &str) -> Option<&'static str> {
    let t = title.to_lowercase();
    Some(match category {
        "severeStorms" if ["cyclone", "hurricane", "typhoon", "tropical"].iter().any(|w| t.contains(w)) => "hips210_78622",
        "severeStorms" => "hips210_1071", // Convective-related
        "wildfires" => "hips210_78521",
        "volcanoes" => "hips210_1069",
        "floods" => "hips210_94492",
        "drought" => "hips210_78600",
        "dustHaze" => "hips210_78580",
        "earthquakes" => HIP_EQ,
        "landslides" => "hips210_94093",
        "snow" => "hips210_78603",
        "tempExtremes" if t.contains("heat") => "hips210_78612",
        "tempExtremes" if t.contains("cold") || t.contains("frost") => "hips210_78605",
        "tempExtremes" => "hips210_1077", // Temperature-related
        _ => return None,
    })
}

/// GDACS alert level / USGS PAGER alert -> severity (green is the lowest alert: yellow).
pub fn severity(alert: &str) -> Option<&'static str> {
    match alert.to_lowercase().as_str() {
        "green" | "yellow" => Some("yellow"),
        "orange" => Some("orange"),
        "red" => Some("red"),
        _ => None,
    }
}

fn ymd(d: NaiveDate) -> [i64; 3] {
    use chrono::Datelike;
    [d.year() as i64, d.month() as i64, d.day() as i64]
}

/// "2025-06-08T13:08:06", "2025-12-23T20:00:00Z" -> the date (UTC).
fn date_of(v: &Value) -> Option<NaiveDate> {
    NaiveDate::parse_from_str(v.as_str()?.get(..10)?, "%Y-%m-%d").ok()
}

fn round4(v: &Value) -> Value {
    match v {
        Value::Number(n) => n.as_f64().map(|x| json!((x * 1e4).round() / 1e4)).unwrap_or(v.clone()),
        Value::Array(a) => Value::Array(a.iter().map(round4).collect()),
        _ => v.clone(),
    }
}

async fn get_json(http: &reqwest::Client, url: &str, query: &[(&str, String)]) -> Result<Option<Value>, String> {
    let r = http
        .get(url)
        .query(query)
        .header("User-Agent", UA)
        .timeout(std::time::Duration::from_secs(60))
        .send()
        .await
        .map_err(|e| format!("the repository did not answer: {e}"))?;
    let status = r.status();
    if status.as_u16() == 404 || status.as_u16() == 204 {
        return Ok(None);
    }
    let text = r.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!("the repository answered {status}"));
    }
    if text.trim().is_empty() {
        return Ok(None); // GDACS answers an empty body when nothing matches
    }
    serde_json::from_str(&text).map(Some).map_err(|_| "the repository answered something that is not JSON".into())
}

fn candidate(id: String, source: &str, source_id: String, event_type: &str, hip_id: &str, start: NaiveDate, end: NaiveDate) -> Value {
    let (s, e) = (ymd(start), ymd(end.max(start)));
    json!({
        "event_id": id, "source": source, "source_id": source_id, "event_type": event_type, "hip_id": hip_id,
        "start_year": s[0], "start_month": s[1], "start_day": s[2], "end_year": e[0], "end_month": e[1], "end_day": e[2],
        "date_from": start.to_string(), "date_to": end.max(start).to_string(),
    })
}

fn set(c: &mut Value, k: &str, v: Value) {
    if !v.is_null() {
        c[k] = v;
    }
}

// ----------------------------------------------------------------- GDACS

/// One GDACS feature (list or event data) -> a candidate; its footprint is fetched on import.
pub fn gdacs_candidate(f: &Value) -> Option<Value> {
    let p = f.get("properties")?;
    let t = p["eventtype"].as_str()?;
    let hip = gdacs_hip(t)?;
    let eid = match &p["eventid"] {
        Value::Number(n) => n.to_string(),
        Value::String(s) if !s.is_empty() => s.clone(),
        _ => return None,
    };
    let start = date_of(&p["fromdate"])?;
    let end = date_of(&p["todate"]).unwrap_or(start);
    let mut c = candidate(format!("gdacs:{t}:{eid}"), "GDACS", eid, t, hip, start, end);
    let mut countries: Vec<String> = p["affectedcountries"]
        .as_array()
        .map(|a| a.iter().filter_map(|x| x["iso3"].as_str().map(str::to_string)).collect())
        .unwrap_or_default();
    if let Some(iso) = p["iso3"].as_str().filter(|s| !s.is_empty()) {
        if !countries.iter().any(|c| c == iso) {
            countries.insert(0, iso.to_string());
        }
        c["iso3"] = json!(iso);
    }
    c["countries"] = json!(countries);
    set(&mut c, "name", p.get("name").or(p.get("eventname")).cloned().unwrap_or(Value::Null));
    set(&mut c, "description", p.get("htmldescription").or(p.get("description")).cloned().unwrap_or(Value::Null));
    set(&mut c, "severity", p["alertlevel"].as_str().and_then(severity).map(Value::from).unwrap_or(Value::Null));
    set(&mut c, "alert_score", p["alertscore"].clone());
    set(&mut c, "glide", p["glide"].as_str().filter(|s| !s.is_empty()).map(Value::from).unwrap_or(Value::Null));
    let sev = &p["severitydata"];
    set(&mut c, "intensity", sev["severity"].clone());
    set(&mut c, "intensity_unit", sev["severityunit"].as_str().filter(|s| !s.is_empty()).map(Value::from).unwrap_or(Value::Null));
    set(&mut c, "intensity_text", sev["severitytext"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(Value::from).unwrap_or(Value::Null));
    let coords = &f["geometry"]["coordinates"];
    set(&mut c, "lon", coords[0].clone());
    set(&mut c, "lat", coords[1].clone());
    set(&mut c, "episode", p["episodeid"].as_i64().map(|e| json!(e.to_string())).or(p["episodeid"].as_str().map(Value::from)).unwrap_or(Value::Null));
    set(&mut c, "url", p["url"]["report"].clone());
    c["geometry_url"] = p["url"]["geometry"].clone();
    c["data"] = p.clone();
    Some(c)
}

/// GDACS' geometry features -> the footprint: the 'Poly_' polygons (intensity / alert areas) as one
/// MultiPolygon, without the 100 km circle when there are others; else the circle; else the centre.
pub fn gdacs_footprint(fc: &Value) -> Option<Value> {
    let (mut polys, mut circles, mut point) = (vec![], vec![], None);
    for f in fc["features"].as_array().into_iter().flatten() {
        let g = &f["geometry"];
        let class = f["properties"]["Class"].as_str().unwrap_or("");
        match g["type"].as_str() {
            Some("Polygon") | Some("MultiPolygon") if class.starts_with("Poly_") => {
                if class == "Poly_Circle" { circles.push(g) } else { polys.push(g) }
            }
            Some("Point") if point.is_none() => point = Some(g),
            _ => {}
        }
    }
    let parts = if polys.is_empty() { circles } else { polys };
    if !parts.is_empty() {
        let mut coords = vec![];
        for g in parts {
            if g["type"] == "Polygon" {
                coords.push(round4(&g["coordinates"]));
            } else if let Some(a) = g["coordinates"].as_array() {
                coords.extend(a.iter().map(round4));
            }
        }
        return Some(json!({"type": "MultiPolygon", "coordinates": coords}));
    }
    point.map(|g| json!({"type": "Point", "coordinates": round4(&json!(g["coordinates"].as_array().map(|a| a[..a.len().min(2)].to_vec()).unwrap_or_default()))}))
}

async fn gdacs_search(http: &reqwest::Client, s: &Search) -> Result<Vec<Value>, String> {
    let types = if s.types.is_empty() { "EQ;TC;FL;VO;DR;WF".to_string() } else { s.types.join(";") };
    let alerts = if s.severities.is_empty() {
        "Green;Orange;Red".to_string()
    } else {
        s.severities.iter().map(|x| match x.as_str() { "yellow" => "Green", "orange" => "Orange", _ => "Red" }).collect::<Vec<_>>().join(";")
    };
    let mut out = vec![];
    for page in 1..=10 {
        let mut q = vec![
            ("eventlist", types.clone()),
            ("fromDate", s.date_from.to_string()),
            ("toDate", s.date_to.to_string()),
            ("alertlevel", alerts.clone()),
            ("pagenumber", page.to_string()),
        ];
        if let Some((_, name, _)) = &s.region {
            q.push(("country", name.clone()));
        }
        let data = get_json(http, &format!("{GDACS}/events/geteventlist/SEARCH"), &q).await?;
        let features = data.as_ref().and_then(|d| d["features"].as_array()).cloned().unwrap_or_default();
        let n = features.len();
        out.extend(features.iter().filter_map(gdacs_candidate).filter(|c| match &s.region {
            Some((iso, ..)) => c["countries"].as_array().is_some_and(|a| a.iter().any(|x| x == iso)),
            None => true,
        }));
        if n < 100 || out.len() >= s.limit {
            break;
        }
    }
    Ok(out)
}

async fn gdacs_one(http: &reqwest::Client, event_type: &str, id: &str) -> Result<Option<Value>, String> {
    let Some(f) = get_json(http, &format!("{GDACS}/events/geteventdata"), &[("eventtype", event_type.into()), ("eventid", id.into())]).await? else {
        return Ok(None);
    };
    let Some(mut c) = gdacs_candidate(&f) else { return Ok(None) };
    // the event data is large (impacts, images, documents): the list's fields are enough
    if let Some(d) = c["data"].as_object_mut() {
        d.retain(|k, _| !["impacts", "images", "documents", "additionalinfos", "shakemap", "episodes"].contains(&k.as_str()));
    }
    let url = c["geometry_url"].as_str().map(str::to_string).unwrap_or_else(|| {
        format!("{GDACS}/polygons/getgeometry?eventtype={event_type}&eventid={id}&episodeid={}", c["episode"].as_str().unwrap_or(""))
    });
    if let Ok(Some(fc)) = get_json(http, &url, &[]).await {
        if let Some(g) = gdacs_footprint(&fc) {
            c["footprint"] = g;
        }
    }
    Ok(Some(c))
}

// ----------------------------------------------------------------- USGS

pub fn usgs_candidate(f: &Value) -> Option<Value> {
    let p = &f["properties"];
    let id = f["id"].as_str()?;
    let day = DateTime::from_timestamp_millis(p["time"].as_i64()?)?.date_naive();
    let mut c = candidate(format!("usgs:EQ:{id}"), "USGS", id.to_string(), "EQ", HIP_EQ, day, day);
    let coords = f["geometry"]["coordinates"].as_array()?;
    let depth = coords.get(2).and_then(Value::as_f64);
    set(&mut c, "name", p["title"].clone());
    let mag = p["mag"].as_f64();
    let text = match (mag, depth) {
        (Some(m), Some(d)) => format!("Magnitude {m} {}, depth {d} km", p["magType"].as_str().unwrap_or("")),
        (Some(m), None) => format!("Magnitude {m} {}", p["magType"].as_str().unwrap_or("")),
        _ => String::new(),
    };
    set(&mut c, "description", p["place"].clone());
    set(&mut c, "intensity", mag.map(Value::from).unwrap_or(Value::Null));
    set(&mut c, "intensity_unit", p["magType"].clone());
    if !text.is_empty() {
        c["intensity_text"] = json!(text.replace("  ", " ").trim());
    }
    set(&mut c, "severity", p["alert"].as_str().and_then(severity).map(Value::from).unwrap_or(Value::Null));
    set(&mut c, "url", p["url"].clone());
    c["lon"] = round4(&coords[0]);
    c["lat"] = round4(&coords[1]);
    c["footprint"] = json!({"type": "Point", "coordinates": [c["lon"], c["lat"]]});
    c["data"] = p.clone();
    Some(c)
}

async fn usgs_search(http: &reqwest::Client, s: &Search) -> Result<Vec<Value>, String> {
    let mut q = vec![
        ("format", "geojson".to_string()),
        ("starttime", s.date_from.to_string()),
        ("endtime", (s.date_to + chrono::Duration::days(1)).to_string()),
        ("minmagnitude", s.min_magnitude.to_string()),
        ("orderby", "time".into()),
        ("limit", s.limit.to_string()),
    ];
    if let Some((_, _, b)) = &s.region {
        q.extend([("minlongitude", b[0].to_string()), ("minlatitude", b[1].to_string()), ("maxlongitude", b[2].to_string()), ("maxlatitude", b[3].to_string())]);
    }
    let data = get_json(http, USGS, &q).await?.unwrap_or(Value::Null);
    let mut out: Vec<Value> = data["features"].as_array().into_iter().flatten().filter_map(usgs_candidate).collect();
    if !s.severities.is_empty() {
        out.retain(|c| c["severity"].as_str().is_some_and(|x| s.severities.iter().any(|w| w == x)));
    }
    Ok(out)
}

async fn usgs_one(http: &reqwest::Client, id: &str) -> Result<Option<Value>, String> {
    Ok(get_json(http, USGS, &[("format", "geojson".into()), ("eventid", id.into())]).await?.and_then(|f| usgs_candidate(&f)))
}

// ----------------------------------------------------------------- EONET

/// The positions of an EONET event -> its footprint: one point, a storm's track (a line through the
/// positions in time order), several points, or the polygons given.
pub fn eonet_footprint(geoms: &[Value], track: bool) -> Option<Value> {
    let points: Vec<Value> = geoms.iter().filter(|g| g["type"] == "Point").map(|g| round4(&g["coordinates"])).collect();
    let polys: Vec<Value> = geoms.iter().filter(|g| g["type"] == "Polygon").map(|g| round4(&g["coordinates"])).collect();
    if !polys.is_empty() {
        return Some(json!({"type": "MultiPolygon", "coordinates": polys}));
    }
    let mut distinct = points.clone();
    distinct.dedup();
    match distinct.len() {
        0 => None,
        1 => Some(json!({"type": "Point", "coordinates": distinct[0]})),
        _ if track => Some(json!({"type": "LineString", "coordinates": distinct})),
        _ => Some(json!({"type": "MultiPoint", "coordinates": distinct})),
    }
}

pub fn eonet_candidate(e: &Value) -> Option<Value> {
    let id = e["id"].as_str()?;
    let category = e["categories"][0]["id"].as_str()?;
    let title = e["title"].as_str().unwrap_or("");
    let hip = eonet_hip(category, title)?;
    let geoms: Vec<Value> = e["geometry"].as_array().cloned().unwrap_or_default();
    let dates: Vec<NaiveDate> = geoms.iter().filter_map(|g| date_of(&g["date"])).collect();
    let start = *dates.iter().min()?;
    let end = date_of(&e["closed"]).or(dates.iter().max().copied()).unwrap_or(start);
    let mut c = candidate(format!("eonet:{category}:{id}"), "NASA EONET", id.to_string(), category, hip, start, end);
    set(&mut c, "name", e["title"].clone());
    let sources: Vec<&str> = e["sources"].as_array().into_iter().flatten().filter_map(|s| s["id"].as_str()).collect();
    let desc = e["description"].as_str().map(str::to_string).unwrap_or_else(|| if sources.is_empty() { String::new() } else { format!("Sources: {}", sources.join(", ")) });
    if !desc.is_empty() {
        c["description"] = json!(desc);
    }
    // the largest magnitude given (a storm's wind in kts, a fire's acres...)
    if let Some(g) = geoms.iter().filter(|g| g["magnitudeValue"].is_number()).max_by(|a, b| a["magnitudeValue"].as_f64().partial_cmp(&b["magnitudeValue"].as_f64()).unwrap()) {
        c["intensity"] = g["magnitudeValue"].clone();
        set(&mut c, "intensity_unit", g["magnitudeUnit"].clone());
        c["intensity_text"] = json!(format!("{} {}", g["magnitudeValue"], g["magnitudeUnit"].as_str().unwrap_or("")).trim());
    }
    set(&mut c, "url", e["sources"][0]["url"].clone());
    if let Some(fp) = eonet_footprint(&geoms, category == "severeStorms") {
        if fp["type"] == "Point" {
            c["lon"] = fp["coordinates"][0].clone();
            c["lat"] = fp["coordinates"][1].clone();
        }
        c["footprint"] = fp;
    }
    let mut data = e.clone();
    if let Some(o) = data.as_object_mut() {
        o.remove("geometry");
    }
    c["data"] = data;
    Some(c)
}

async fn eonet_search(http: &reqwest::Client, s: &Search) -> Result<Vec<Value>, String> {
    let cats: Vec<&str> = if s.types.is_empty() {
        repo("eonet").unwrap().types.iter().map(|t| t.0).collect()
    } else {
        s.types.iter().map(String::as_str).collect()
    };
    let mut q = vec![
        ("start", s.date_from.to_string()),
        ("end", s.date_to.to_string()),
        ("status", "all".to_string()),
        ("category", cats.join(",")),
        ("limit", s.limit.to_string()),
    ];
    if let Some((_, _, b)) = &s.region {
        // EONET's box: west, north, east, south
        q.push(("bbox", format!("{},{},{},{}", b[0], b[3], b[2], b[1])));
    }
    let data = get_json(http, EONET, &q).await?.unwrap_or(Value::Null);
    Ok(data["events"].as_array().into_iter().flatten().filter_map(eonet_candidate).collect())
}

async fn eonet_one(http: &reqwest::Client, id: &str) -> Result<Option<Value>, String> {
    Ok(get_json(http, &format!("{EONET}/{id}"), &[]).await?.and_then(|e| eonet_candidate(&e)))
}

// ----------------------------------------------------------------- dispatch

pub async fn search(http: &reqwest::Client, repo: &str, s: &Search) -> Result<Vec<Value>, String> {
    let mut out = match repo {
        "gdacs" => gdacs_search(http, s).await?,
        "usgs" => usgs_search(http, s).await?,
        _ => eonet_search(http, s).await?,
    };
    out.sort_by(|a, b| b["date_from"].as_str().cmp(&a["date_from"].as_str()));
    out.dedup_by(|a, b| a["event_id"] == b["event_id"]);
    out.truncate(s.limit);
    Ok(out)
}

/// One record again, by its event id (`gdacs:EQ:1485124`), with its footprint: what an import stores.
pub async fn fetch(http: &reqwest::Client, event_id: &str) -> Result<Option<Value>, String> {
    let mut parts = event_id.splitn(3, ':');
    let (Some(repo), Some(t), Some(id)) = (parts.next(), parts.next(), parts.next()) else { return Ok(None) };
    match repo {
        "gdacs" if gdacs_hip(t).is_some() && id.chars().all(|c| c.is_ascii_digit()) => gdacs_one(http, t, id).await,
        "usgs" if id.chars().all(|c| c.is_ascii_alphanumeric()) => usgs_one(http, id).await,
        "eonet" if id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') => eonet_one(http, id).await,
        _ => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gdacs_feature_becomes_a_candidate() {
        let f = json!({"geometry": {"type": "Point", "coordinates": [-76.24, 4.84]}, "properties": {
            "eventtype": "EQ", "eventid": 1485124, "episodeid": 1642572, "name": "Earthquake in Colombia",
            "fromdate": "2025-06-08T13:08:06", "todate": "2025-06-08T13:08:06", "alertlevel": "Orange", "iso3": "COL",
            "affectedcountries": [{"iso3": "ECU"}], "severitydata": {"severity": 6.3, "severityunit": "M", "severitytext": " Magnitude 6.3M "},
            "url": {"report": "https://www.gdacs.org/report.aspx?eventid=1485124", "geometry": "g"}}});
        let c = gdacs_candidate(&f).unwrap();
        assert_eq!(c["event_id"], "gdacs:EQ:1485124");
        assert_eq!(c["severity"], "orange");
        assert_eq!(c["countries"], json!(["COL", "ECU"]));
        assert_eq!((c["start_year"].as_i64(), c["end_day"].as_i64()), (Some(2025), Some(8)));
        assert_eq!(c["intensity_text"], "Magnitude 6.3M");
        assert_eq!(c["episode"], "1642572");
        let fc = json!({"features": [
            {"geometry": {"type": "Point", "coordinates": [1, 2]}, "properties": {}},
            {"geometry": {"type": "Polygon", "coordinates": [[[0, 0], [1, 0], [1, 1], [0, 0]]]}, "properties": {"Class": "Poly_Circle"}},
            {"geometry": {"type": "Polygon", "coordinates": [[[0, 0], [2, 0], [2, 2.123456], [0, 0]]]}, "properties": {"Class": "Poly_Intensity"}}]});
        let g = gdacs_footprint(&fc).unwrap();
        assert_eq!(g["coordinates"].as_array().unwrap().len(), 1);
        assert_eq!(g["coordinates"][0][0][2], json!([2.0, 2.1235]));
    }

    #[test]
    fn usgs_and_eonet_records() {
        let f = json!({"id": "us6000rw3h", "geometry": {"type": "Point", "coordinates": [-77.9623, -0.7716, 10]},
            "properties": {"mag": 5.1, "magType": "mww", "place": "22 km NW of Archidona, Ecuador", "time": 1766181594472_i64,
                           "alert": "green", "title": "M 5.1 - 22 km NW of Archidona, Ecuador", "url": "u"}});
        let c = usgs_candidate(&f).unwrap();
        assert_eq!((c["event_id"].as_str(), c["severity"].as_str(), c["date_from"].as_str()), (Some("usgs:EQ:us6000rw3h"), Some("yellow"), Some("2025-12-19")));
        assert_eq!(c["intensity_text"], "Magnitude 5.1 mww, depth 10 km");
        assert_eq!(c["footprint"]["type"], "Point");
        let e = json!({"id": "EONET_1", "title": "Hurricane Melissa", "categories": [{"id": "severeStorms"}], "closed": null,
            "sources": [{"id": "JTWC", "url": "s"}], "geometry": [
                {"date": "2025-10-21T00:00:00Z", "type": "Point", "coordinates": [-70.0, 15.0], "magnitudeValue": 35, "magnitudeUnit": "kts"},
                {"date": "2025-10-28T00:00:00Z", "type": "Point", "coordinates": [-77.0, 18.0], "magnitudeValue": 160, "magnitudeUnit": "kts"}]});
        let c = eonet_candidate(&e).unwrap();
        assert_eq!((c["hip_id"].as_str(), c["date_to"].as_str()), (Some("hips210_78622"), Some("2025-10-28")));
        assert_eq!((c["footprint"]["type"].as_str(), c["intensity_text"].as_str()), (Some("LineString"), Some("160 kts")));
        assert_eq!(eonet_hip("tempExtremes", "Heatwave in India"), Some("hips210_78612"));
        assert_eq!(eonet_hip("seaLakeIce", "Iceberg"), None);
    }
}
