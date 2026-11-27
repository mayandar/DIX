// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Excel export of the records matching an analysis query - the same records as
// /analysis/{target}/records (analysis::matching_records_sql), with everything stored for them: one
// sheet per record table (records with their headline impacts, human effects, damages by sector and
// asset, disruptions, hazards, geography) plus an "About" sheet with the query. The matching ids go to
// a temporary table once; each sheet streams its rows into a constant-memory workbook.

use chrono::{NaiveDate, NaiveDateTime};
use dix_common::db::{DbError, P, execute_on, named, one_on, typed};
use futures::StreamExt;
use rust_decimal::prelude::ToPrimitive;
use rust_xlsxwriter::{Color, Format, FormatAlign, FormatBorder, Workbook, Worksheet};
use serde_json::Value;
use tokio_postgres::types::Type;

use crate::analysis::{An, AnError, Filters, R, admin_level_of};

const EXCEL_MAX_ROWS: u32 = 1_048_576; // a sheet's rows, header included
const EXCEL_MAX_TEXT: usize = 32_767; // characters in one cell
/// Larger selections would outlast the dashboard proxy's timeout: such queries are refused.
const MAX_EXPORT_RECORDS: i64 = 250_000;

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Text,
    Int,
    Num,
    Date,
    DateTime,
    Bool,
}
use Kind::*;

type Column = (&'static str, f64, Kind);

const RECORDS_COLUMNS: &[Column] = &[
    ("Region", 8.0, Text),
    ("Serial", 14.0, Text),
    ("Event date", 11.0, Date),
    ("Year (reported)", 8.0, Int),
    ("Month (reported)", 8.0, Int),
    ("Day (reported)", 8.0, Int),
    ("Duration (days)", 9.0, Int),
    ("Hazards", 30.0, Text),
    ("HIP codes", 14.0, Text),
    ("Places", 40.0, Text),
    ("Geography codes", 22.0, Text),
    ("Deaths", 9.0, Num),
    ("Missing", 9.0, Num),
    ("Injured", 9.0, Num),
    ("Directly affected", 10.0, Num),
    ("Indirectly affected", 10.0, Num),
    ("Evacuated", 10.0, Num),
    ("Relocated", 10.0, Num),
    ("Displaced", 10.0, Num),
    ("Other human effects", 10.0, Num),
    ("Assets destroyed", 10.0, Num),
    ("Assets damaged", 10.0, Num),
    ("Economic value of assets", 12.0, Num),
    ("Economic loss (US$, reported)", 14.0, Num),
    ("Economic loss (local currency, reported)", 14.0, Num),
    ("Other losses (reported)", 30.0, Text),
    ("Other losses given", 8.0, Bool),
    ("Sources", 40.0, Text),
    ("Comments", 40.0, Text),
    ("Status", 10.0, Text),
    ("Created", 17.0, DateTime),
    ("Updated", 17.0, DateTime),
    ("Card version", 8.0, Text),
    ("External id", 14.0, Text),
    ("Record UUID", 36.0, Text),
];

fn records_sql(ed: &str) -> String {
    format!(
        "
WITH hz AS (
    SELECT gr.record_id, string_agg(COALESCE(g.fullname, g.name), '; ' ORDER BY g.code) AS hazards,
           string_agg(g.code, '; ' ORDER BY g.code) AS hip_codes
    FROM xr JOIN dmg.groupsrecord gr ON gr.record_id = xr.rec_uuid
    JOIN dmg.groups g ON g.id = gr.grp_id AND g.cat_id = %(cat)s
    GROUP BY gr.record_id
), pl AS (
    SELECT gg.record_id, string_agg(COALESCE(ld.fullname, ld.name, gg.geogra_id), '; ' ORDER BY gg.geogra_id) AS places,
           string_agg(gg.geogra_id, '; ' ORDER BY gg.geogra_id) AS geo_codes
    FROM xr JOIN dmg.georecord gg ON gg.record_id = xr.rec_uuid
    LEFT JOIN geo.layer_data ld ON ld.guuid = gg.geogra_id
    GROUP BY gg.record_id
)
SELECT r.reg_id, r.serial, {ed} AS event_date, r.year, r.month, r.day, r.duration,
       hz.hazards, hz.hip_codes, pl.places, pl.geo_codes,
       i.deaths, i.missing, i.injured, i.directaffected, i.indirectaffected, i.evacuated,
       i.relocated, i.displaced, i.otherhuman, i.assets_destroyed, i.assets_damaged, i.economic_assets,
       r.eff_econusd, r.eff_econlcu, r.eff_other, r.eff_withother,
       r.sources, r.comments, r.status::text, r.created, r.updated, r.card_version, r.extid, r.rec_uuid
FROM xr JOIN dmg.records r ON r.rec_uuid = xr.rec_uuid
LEFT JOIN dmg.record_impacts i ON i.record_id = r.rec_uuid
LEFT JOIN hz ON hz.record_id = r.rec_uuid
LEFT JOIN pl ON pl.record_id = r.rec_uuid
ORDER BY xr.n"
    )
}

const HUMAN_COLUMNS: &[Column] = &[
    ("Region", 8.0, Text),
    ("Serial", 14.0, Text),
    ("Event date", 11.0, Date),
    ("Effect id", 16.0, Text),
    ("Effect", 34.0, Text),
    ("Effect type", 14.0, Text),
    ("Defined by", 10.0, Text),
    ("Value", 10.0, Num),
    ("withaffect", 8.0, Bool),
    ("Record UUID", 36.0, Text),
];

fn human_sql(ed: &str) -> String {
    format!(
        "
SELECT r.reg_id, r.serial, {ed} AS event_date, h.humaneff_id,
       COALESCE(he.name, he.description, h.humaneff_id) AS effect, he.type::text AS effect_type,
       CASE WHEN h.humaneff_id LIKE '%%=%%' THEN 'region' ELSE 'standard' END AS defined_by,
       h.value, h.withaffect, r.rec_uuid
FROM xr JOIN dmg.records r ON r.rec_uuid = xr.rec_uuid
JOIN dmg.human h ON h.record_id = r.rec_uuid
LEFT JOIN dmg.humaneff he ON he.id = h.humaneff_id
ORDER BY xr.n, h.humaneff_id"
    )
}

const DAMAGES_COLUMNS: &[Column] = &[
    ("Region", 8.0, Text),
    ("Serial", 14.0, Text),
    ("Event date", 11.0, Date),
    ("Sector id", 9.0, Text),
    ("Sector", 26.0, Text),
    ("Asset id", 12.0, Text),
    ("Asset", 30.0, Text),
    ("Kind", 9.0, Text),
    ("Unit", 12.0, Text),
    ("Total", 10.0, Num),
    ("Damaged", 10.0, Num),
    ("Destroyed", 10.0, Num),
    ("Economic value", 12.0, Num),
    ("External id", 14.0, Text),
    ("Record UUID", 36.0, Text),
];

fn damages_sql(ed: &str) -> String {
    format!(
        "
SELECT r.reg_id, r.serial, {ed} AS event_date, a.sector_id, s.name AS sector,
       d.asset_id, a.name AS asset, a.kind, a.measure,
       d.total, d.damaged, d.destroyed, d.economic, d.extid, r.rec_uuid
FROM xr JOIN dmg.records r ON r.rec_uuid = xr.rec_uuid
JOIN dmg.damages d ON d.record_id = r.rec_uuid
LEFT JOIN dmg.assets a ON a.id = d.asset_id
LEFT JOIN dmg.sectors s ON s.id = a.sector_id
ORDER BY xr.n, a.sector_id, d.asset_id"
    )
}

const DISRUPTIONS_COLUMNS: &[Column] = &[
    ("Region", 8.0, Text),
    ("Serial", 14.0, Text),
    ("Event date", 11.0, Date),
    ("Sector id", 9.0, Text),
    ("Sector", 30.0, Text),
    ("Disruptions", 10.0, Int),
    ("External id", 14.0, Text),
    ("Record UUID", 36.0, Text),
];

fn disruptions_sql(ed: &str) -> String {
    format!(
        "
SELECT r.reg_id, r.serial, {ed} AS event_date, x.sector_id, s.name AS sector,
       x.disruptnum, x.extid, r.rec_uuid
FROM xr JOIN dmg.records r ON r.rec_uuid = xr.rec_uuid
JOIN dmg.disruptions x ON x.record_id = r.rec_uuid
LEFT JOIN dmg.sectors s ON s.id = x.sector_id
ORDER BY xr.n, x.sector_id"
    )
}

const HAZARDS_COLUMNS: &[Column] = &[
    ("Region", 8.0, Text),
    ("Serial", 14.0, Text),
    ("Event date", 11.0, Date),
    ("HIP id", 12.0, Text),
    ("HIP code", 10.0, Text),
    ("Hazard", 34.0, Text),
    ("Level", 6.0, Int),
    ("Level name", 14.0, Text),
    ("Information", 30.0, Text),
    ("Record UUID", 36.0, Text),
];

fn hazards_sql(ed: &str) -> String {
    format!(
        "
SELECT r.reg_id, r.serial, {ed} AS event_date, g.id, g.code, COALESCE(g.fullname, g.name),
       g.level, NULL AS level_name, gr.grp_info, r.rec_uuid
FROM xr JOIN dmg.records r ON r.rec_uuid = xr.rec_uuid
JOIN dmg.groupsrecord gr ON gr.record_id = r.rec_uuid
JOIN dmg.groups g ON g.id = gr.grp_id AND g.cat_id = %(cat)s
ORDER BY xr.n, g.code"
    )
}

const GEOGRAPHY_COLUMNS: &[Column] = &[
    ("Region", 8.0, Text),
    ("Serial", 14.0, Text),
    ("Event date", 11.0, Date),
    ("Geography code", 22.0, Text),
    ("Admin level", 6.0, Int),
    ("Layer", 12.0, Text),
    ("Unit code", 10.0, Text),
    ("Name", 26.0, Text),
    ("Full name", 44.0, Text),
    ("Location (reported)", 30.0, Text),
    ("Record UUID", 36.0, Text),
];

fn geography_sql(ed: &str) -> String {
    format!(
        "
SELECT r.reg_id, r.serial, {ed} AS event_date, gg.geogra_id, NULL::int AS admin_level, ld.lay_id,
       ld.code, ld.name, ld.fullname, gg.location, r.rec_uuid
FROM xr JOIN dmg.records r ON r.rec_uuid = xr.rec_uuid
JOIN dmg.georecord gg ON gg.record_id = r.rec_uuid
LEFT JOIN geo.layer_data ld ON ld.guuid = gg.geogra_id
ORDER BY xr.n, gg.geogra_id"
    )
}

const NOTES: &[&str] = &[
    "Records: one row per record matching the query (the same records as the dashboard's records list), \
newest first. Headline impacts (deaths ... economic value of assets) follow DIX's headline rules \
(dmg.record_impacts): standard effects only, totals at least their breakdowns, no overlaps.",
    "Human effects, Damages, Disruptions: every value stored for those records, as reported. Human effects \
include the Sendai disaggregations (by sex, age...) and region-defined effects ('Defined by' = region), \
so adding the whole Value column double counts: filter one effect id, or use the Records sheet.",
    "Damages: 'Kind' = asset for physical assets; other kinds (money, people, indicator...) are not added to \
asset totals. Units differ by asset (hectares, houses, km...): add Total/Damaged/Destroyed per asset only.",
    "Economic values are in the currency each record reported: US$ and local currency columns in Records; \
Damages 'Economic value' as entered per asset.",
    "Event date: the reported year/month/day made a valid date, as in every DIX analysis: a missing or \
invalid month counts as June, day as the 15th, a day past the month's end as its last day, year as \
1900. The reported parts are kept in Records (Year/Month/Day reported).",
    "Hazards: the current HIPs catalogue only.",
];

/// One database value, as psycopg would give it to the Python writer.
#[derive(Clone, Debug)]
enum Cell {
    Null,
    Text(String),
    Num(f64),
    Bool(bool),
    Date(NaiveDate),
    Stamp(NaiveDateTime),
}

impl Cell {
    /// Python's str(v) for a text column.
    fn text(&self) -> String {
        match self {
            Cell::Null => String::new(),
            Cell::Text(s) => s.clone(),
            Cell::Num(f) => dix_common::jsonx::py_float_repr(*f),
            Cell::Bool(b) => (if *b { "True" } else { "False" }).into(),
            Cell::Date(d) => d.format("%Y-%m-%d").to_string(),
            Cell::Stamp(d) => d.format("%Y-%m-%d %H:%M:%S%.f").to_string(),
        }
    }
    fn num(&self) -> Option<f64> {
        match self {
            Cell::Num(f) => Some(*f),
            Cell::Bool(b) => Some(*b as i64 as f64),
            Cell::Text(s) => s.trim().parse().ok(),
            _ => None,
        }
    }
}

fn cell(row: &tokio_postgres::Row, i: usize) -> Cell {
    let ty = row.columns()[i].type_().clone();
    macro_rules! get {
        ($t:ty) => {
            row.try_get::<_, Option<$t>>(i).ok().flatten()
        };
    }
    match ty {
        Type::BOOL => get!(bool).map(Cell::Bool),
        Type::INT2 => get!(i16).map(|v| Cell::Num(v as f64)),
        Type::INT4 => get!(i32).map(|v| Cell::Num(v as f64)),
        Type::INT8 => get!(i64).map(|v| Cell::Num(v as f64)),
        Type::FLOAT4 => get!(f32).map(|v| Cell::Num(v as f64)),
        Type::FLOAT8 => get!(f64).map(Cell::Num),
        Type::NUMERIC => get!(rust_decimal::Decimal).and_then(|d| d.to_f64()).map(Cell::Num),
        Type::DATE => get!(NaiveDate).map(Cell::Date),
        Type::TIMESTAMP => get!(NaiveDateTime).map(Cell::Stamp),
        Type::TIMESTAMPTZ => get!(chrono::DateTime<chrono::Utc>).map(|d| Cell::Stamp(d.naive_utc())),
        _ => get!(String).map(Cell::Text),
    }
    .unwrap_or(Cell::Null)
}

struct Book {
    wb: Workbook,
    head: Format,
    date: Format,
    datetime: Format,
    num: Format,
    wrap: Format,
    bold: Format,
}

fn xerr(e: rust_xlsxwriter::XlsxError) -> AnError {
    AnError::Db(DbError::msg(format!("xlsx: {e}")))
}

impl Book {
    fn new() -> Book {
        Book {
            wb: Workbook::new(),
            head: Format::new()
                .set_bold()
                .set_background_color(Color::RGB(0xE8F0E8))
                .set_text_wrap()
                .set_align(FormatAlign::Top)
                .set_border(FormatBorder::Thin)
                .set_border_color(Color::RGB(0xC0C0C0)),
            date: Format::new().set_num_format("yyyy-mm-dd"),
            datetime: Format::new().set_num_format("yyyy-mm-dd hh:mm"),
            num: Format::new().set_num_format("#,##0.##"),
            wrap: Format::new().set_text_wrap().set_align(FormatAlign::Top),
            bold: Format::new().set_bold(),
        }
    }

    fn sheet(&mut self, name: &str, columns: &[Column]) -> R<&mut Worksheet> {
        let head = self.head.clone();
        let ws = self.wb.add_worksheet_with_constant_memory();
        ws.set_name(name.chars().take(31).collect::<String>()).map_err(xerr)?;
        for (j, (title, width, _)) in columns.iter().enumerate() {
            ws.set_column_width(j as u16, *width).map_err(xerr)?;
            ws.write_string_with_format(0, j as u16, *title, &head).map_err(xerr)?;
        }
        ws.set_freeze_panes(1, 0).map_err(xerr)?;
        Ok(ws)
    }
}

fn excel_days(d: NaiveDate) -> f64 {
    (d - NaiveDate::from_ymd_opt(1899, 12, 30).unwrap()).num_days() as f64
}

fn excel_datetime(d: NaiveDateTime) -> f64 {
    let epoch = NaiveDate::from_ymd_opt(1899, 12, 30).unwrap().and_hms_opt(0, 0, 0).unwrap();
    (d - epoch).num_microseconds().unwrap_or(0) as f64 / 1e6 / 86400.0
}

fn thousands(n: i64) -> String {
    let s = n.abs().to_string();
    let mut out = String::new();
    for (i, ch) in s.chars().enumerate() {
        if i > 0 && (s.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(ch);
    }
    if n < 0 { format!("-{out}") } else { out }
}

fn level_name(level: f64) -> Option<String> {
    match level as i64 {
        1 => Some("Type".into()),
        2 => Some("Cluster".into()),
        3 => Some("Specific Hazard".into()),
        _ => None,
    }
}

impl An<'_> {
    /// The workbook of the records matching the query, as bytes.
    pub async fn records_xlsx(&self, target: &str, reg_id: &str, f: &Filters, metric: &str, currency: &str) -> R<Vec<u8>> {
        let (match_sql, params) = self.matching_records_sql(target, reg_id, f, metric, currency)?;
        let ed = dix_common::sql::event_date_expr();
        let sheets: [(&str, &[Column], String); 6] = [
            ("Records", RECORDS_COLUMNS, records_sql(&ed)),
            ("Human effects", HUMAN_COLUMNS, human_sql(&ed)),
            ("Damages", DAMAGES_COLUMNS, damages_sql(&ed)),
            ("Disruptions", DISRUPTIONS_COLUMNS, disruptions_sql(&ed)),
            ("Hazards", HAZARDS_COLUMNS, hazards_sql(&ed)),
            ("Geography", GEOGRAPHY_COLUMNS, geography_sql(&ed)),
        ];
        let mut book = Book::new();
        let mut client = self.db.client().await?;
        let tx = client.transaction().await.map_err(DbError::from)?;
        execute_on(&tx, &format!("CREATE TEMP TABLE xr ON COMMIT DROP AS {match_sql}"), &params).await?;
        execute_on(&tx, "ALTER TABLE xr ADD PRIMARY KEY (rec_uuid)", &[]).await?;
        execute_on(&tx, "ANALYZE xr", &[]).await?;
        let n = one_on(&tx, "SELECT count(*) AS n FROM xr", &[]).await?.and_then(|r| r.get("n").and_then(Value::as_i64)).unwrap_or(0);
        if n > MAX_EXPORT_RECORDS {
            return Err(AnError::Bad(format!(
                "{} records match: the Excel export takes at most {}. Narrow the query (dates, hazards, geography) and download in parts.",
                thousands(n),
                thousands(MAX_EXPORT_RECORDS)
            )));
        }
        let mut counts: Vec<(&str, i64)> = vec![];
        for (name, columns, sql) in sheets.iter() {
            let (sql, p) = named(sql, &[("cat", P::from(self.cat))]);
            let stmt = tx.prepare(&typed(&sql, &p)).await.map_err(DbError::from)?;
            let refs: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> = p.iter().map(|x| x as &(dyn tokio_postgres::types::ToSql + Sync)).collect();
            let stream = tx.query_raw(&stmt, refs).await.map_err(DbError::from)?;
            futures::pin_mut!(stream);
            let (mut part, mut i, mut total) = (1, 1u32, 0i64);
            let (date, datetime, num) = (book.date.clone(), book.datetime.clone(), book.num.clone());
            let mut ws = book.sheet(name, columns)?;
            while let Some(row) = stream.next().await {
                let row = row.map_err(DbError::from)?;
                if i == EXCEL_MAX_ROWS {
                    ws.autofilter(0, 0, i - 1, columns.len() as u16 - 1).map_err(xerr)?;
                    part += 1;
                    ws = book.sheet(&format!("{name} ({part})"), columns)?;
                    i = 1;
                }
                let mut cells: Vec<Cell> = (0..row.len()).map(|j| cell(&row, j)).collect();
                if *name == "Hazards" {
                    cells[7] = cells[6].num().filter(|l| *l != 0.0).and_then(level_name).map(Cell::Text).unwrap_or(Cell::Null);
                } else if *name == "Geography" {
                    let lay = cells[5].text();
                    cells[4] = if lay.is_empty() { Cell::Null } else { admin_level_of(&lay).map(|l| Cell::Num(l as f64)).unwrap_or(Cell::Null) };
                }
                for (j, (c, (_, _, kind))) in cells.iter().zip(columns.iter()).enumerate() {
                    if matches!(c, Cell::Null) || matches!(c, Cell::Text(t) if t.is_empty()) {
                        continue;
                    }
                    let col = j as u16;
                    match kind {
                        Text => {
                            let t: String = c.text().chars().take(EXCEL_MAX_TEXT).collect();
                            ws.write_string(i, col, t).map_err(xerr)?;
                        }
                        Bool => {
                            let b = match c {
                                Cell::Bool(b) => *b,
                                Cell::Num(f) => *f != 0.0,
                                Cell::Text(t) => !t.is_empty(),
                                _ => false,
                            };
                            ws.write_boolean(i, col, b).map_err(xerr)?;
                        }
                        Date => {
                            if let Cell::Date(d) = c {
                                ws.write_number_with_format(i, col, excel_days(*d), &date).map_err(xerr)?;
                            }
                        }
                        DateTime => {
                            if let Cell::Stamp(d) = c {
                                ws.write_number_with_format(i, col, excel_datetime(*d), &datetime).map_err(xerr)?;
                            }
                        }
                        Int => {
                            if let Some(x) = c.num() {
                                ws.write_number(i, col, x).map_err(xerr)?;
                            }
                        }
                        Num => {
                            if let Some(x) = c.num() {
                                ws.write_number_with_format(i, col, x, &num).map_err(xerr)?;
                            }
                        }
                    }
                }
                i += 1;
                total += 1;
            }
            ws.autofilter(0, 0, (i - 1).max(1), columns.len() as u16 - 1).map_err(xerr)?;
            counts.push((name, total));
        }
        tx.commit().await.map_err(DbError::from)?;
        self.write_about(&mut book, target, reg_id, f, metric, currency, n, &counts)?;
        book.wb.save_to_buffer().map_err(xerr)
    }

    #[allow(clippy::too_many_arguments)]
    fn write_about(&self, book: &mut Book, target: &str, reg_id: &str, f: &Filters, metric: &str, currency: &str, n: i64, counts: &[(&str, i64)]) -> R<()> {
        let hazards = f
            .hips_ids
            .iter()
            .flatten()
            .map(|h| match self.hips.get(h) {
                Some(r) => format!(
                    "{} {}",
                    r.get("code").and_then(Value::as_str).unwrap_or(""),
                    r.get("fullname").and_then(Value::as_str).filter(|t| !t.is_empty()).or(r.get("name").and_then(Value::as_str)).unwrap_or("None")
                ),
                None => h.clone(),
            })
            .collect::<Vec<_>>()
            .join("; ");
        let joined = |v: &Option<Vec<String>>| v.as_ref().map(|x| x.join("; ")).unwrap_or_default();
        let or = |s: String, d: &str| if s.is_empty() { d.to_string() } else { s };
        let mut target_text = target.to_string();
        if target == "assets" {
            target_text += &format!(" (metric: {metric})");
        }
        if target == "economic" {
            target_text += &format!(" (currency: {currency})");
        }
        let about: Vec<(&str, String)> = vec![
            ("Generated", chrono::Local::now().format("%Y-%m-%d %H:%M").to_string()),
            ("Region(s)", reg_id.to_string()),
            ("Analysis target", target_text),
            ("Records matching", thousands(n)),
            ("Dates", format!("{} to {}", f.date_from.as_deref().filter(|d| !d.is_empty()).unwrap_or("any"), f.date_to.as_deref().filter(|d| !d.is_empty()).unwrap_or("any"))),
            ("Hazards (with sub-hazards)", or(hazards, "all")),
            ("Geography (with sub-units)", or(joined(&f.geo_ids), "all")),
            ("Sectors", or(joined(&f.sector_ids), "all")),
            ("Assets", or(joined(&f.asset_ids), if target == "assets" { "all physical assets" } else { "all" })),
            ("Human effects", or(joined(&f.humaneff_ids), if target == "human" { "headline effects" } else { "all" })),
            ("HIPs catalogue", self.cat.to_string()),
        ];
        let (bold, wrap, num) = (book.bold.clone(), book.wrap.clone(), book.num.clone());
        let ws = book.wb.add_worksheet_with_constant_memory();
        ws.set_name("About").map_err(xerr)?;
        ws.set_column_width(0, 26).map_err(xerr)?;
        ws.set_column_width(1, 110).map_err(xerr)?;
        ws.write_string_with_format(0, 0, "DIX - matching records export", &bold).map_err(xerr)?;
        let mut i = 2u32;
        for (k, v) in &about {
            ws.write_string_with_format(i, 0, *k, &bold).map_err(xerr)?;
            ws.write_string_with_format(i, 1, v.chars().take(EXCEL_MAX_TEXT).collect::<String>(), &wrap).map_err(xerr)?;
            i += 1;
        }
        i += 1;
        ws.write_string_with_format(i, 0, "Rows per sheet", &bold).map_err(xerr)?;
        for (k, c) in counts {
            i += 1;
            ws.write_string(i, 0, *k).map_err(xerr)?;
            ws.write_number_with_format(i, 1, *c as f64, &num).map_err(xerr)?;
        }
        i += 2;
        ws.write_string_with_format(i, 0, "Notes", &bold).map_err(xerr)?;
        for note in NOTES {
            i += 1;
            ws.write_string_with_format(i, 1, *note, &wrap).map_err(xerr)?;
        }
        Ok(())
    }
}
