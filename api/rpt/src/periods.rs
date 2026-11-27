// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Automatic report periods (DIX_4 sync rules). A period section is one whose subtitle
// is "YYYY" (yearly) or "YYYY-MM" (monthly); the next period's section is cloned from the newest one
// with queries, and every date_from/date_to in the cloned queries is recomputed from the new period
// label (never shifted, so a wrong range is not propagated).

use chrono::NaiveDate;
use serde_json::Value;

pub fn is_period(label: Option<&str>, periodicity: &str) -> bool {
    let Some(l) = label else { return false };
    let b = l.as_bytes();
    let digits = |r: std::ops::Range<usize>| b.get(r).is_some_and(|x| x.iter().all(u8::is_ascii_digit));
    match periodicity {
        "yearly" => b.len() == 4 && digits(0..4),
        _ => b.len() == 7 && digits(0..4) && b[4] == b'-' && matches!(&l[5..7], "01" | "02" | "03" | "04" | "05" | "06" | "07" | "08" | "09" | "10" | "11" | "12"),
    }
}

pub fn next_label(label: &str, periodicity: &str) -> String {
    if periodicity == "yearly" {
        return (label.parse::<i64>().unwrap_or(0) + 1).to_string();
    }
    let (y, m) = label.split_once('-').unwrap_or((label, "1"));
    let (y, m): (i64, i64) = (y.parse().unwrap_or(0), m.parse().unwrap_or(1));
    if m == 12 { format!("{}-01", y + 1) } else { format!("{y}-{:02}", m + 1) }
}

/// (first day, last day) of the period, ISO dates.
pub fn date_range(label: &str, periodicity: &str) -> (String, String) {
    if periodicity == "yearly" {
        return (format!("{label}-01-01"), format!("{label}-12-31"));
    }
    let (y, m) = label.split_once('-').unwrap_or((label, "1"));
    let (y, m): (i32, u32) = (y.parse().unwrap_or(1970), m.parse().unwrap_or(1));
    let next = if m == 12 { NaiveDate::from_ymd_opt(y + 1, 1, 1) } else { NaiveDate::from_ymd_opt(y, m + 1, 1) }.unwrap();
    let end = next.pred_opt().unwrap();
    (format!("{y}-{m:02}-01"), end.format("%Y-%m-%d").to_string())
}

/// Copy of `query` with every date_from/date_to (flat or filter.conditions[] shape, any depth) set.
pub fn set_dates(query: &Value, start: &str, end: &str) -> Value {
    fn walk(node: &mut Value, start: &str, end: &str) {
        match node {
            Value::Object(m) => {
                let field = m.get("field").and_then(Value::as_str).map(str::to_string);
                if field.as_deref() == Some("date_from") && m.contains_key("value") {
                    m.insert("value".into(), Value::String(start.into()));
                } else if field.as_deref() == Some("date_to") && m.contains_key("value") {
                    m.insert("value".into(), Value::String(end.into()));
                }
                if m.contains_key("date_from") {
                    m.insert("date_from".into(), Value::String(start.into()));
                }
                if m.contains_key("date_to") {
                    m.insert("date_to".into(), Value::String(end.into()));
                }
                for v in m.values_mut() {
                    walk(v, start, end);
                }
            }
            Value::Array(a) => {
                for v in a {
                    walk(v, start, end);
                }
            }
            _ => {}
        }
    }
    let mut q = query.clone();
    walk(&mut q, start, end);
    q
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn periods() {
        assert!(is_period(Some("2024"), "yearly") && is_period(Some("2024-12"), "monthly") && !is_period(Some("2024-13"), "monthly"));
        assert_eq!(next_label("2024-12", "monthly"), "2025-01");
        assert_eq!(date_range("2024-02", "monthly"), ("2024-02-01".to_string(), "2024-02-29".to_string()));
    }
}
