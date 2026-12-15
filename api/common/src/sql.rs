// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: SQL fragments shared by several services - the admin geography prefix rule
// (guuid = parent guuid + one 5-character segment) and DIX_4's defensive event-date expression
// for dirty record dates.

pub const GUUID_SEGMENT: usize = 5;

/// Every ancestor of an admin guuid, country first (not including itself).
pub fn ancestor_ids(guuid: &str) -> Vec<String> {
    let len = guuid.chars().count();
    if len % GUUID_SEGMENT != 0 {
        return vec![];
    }
    let chars: Vec<char> = guuid.chars().collect();
    (1..len / GUUID_SEGMENT).map(|i| chars[..i * GUUID_SEGMENT].iter().collect()).collect()
}

/// One region id or a comma separated list ('ETH, ken,ETH') -> ['ETH', 'KEN'], in order, no repeats.
pub fn regions_of(reg_id: &str) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    for r in reg_id.split(',').map(|r| r.trim().to_uppercase()).filter(|r| !r.is_empty()) {
        if !out.contains(&r) {
            out.push(r);
        }
    }
    out
}

/// 0 = country, 1 = first admin level, ... (from the guuid length).
pub fn admin_level(guuid: &str) -> i64 {
    (guuid.chars().count() / GUUID_SEGMENT) as i64 - 1
}

// records.year/month/day can be 0 or out of range; never read them directly.
// Same clamping as DIX_4: year 1-9999 (else 1900), month 1-12 (else 6),
// day clamped to the month's length (else 15). Expects the alias `r`.
const SAFE_YEAR: &str = "CASE WHEN r.year BETWEEN 1 AND 9999 THEN r.year ELSE 1900 END";
const SAFE_MONTH: &str = "CASE WHEN r.month BETWEEN 1 AND 12 THEN r.month ELSE 6 END";
const SAFE_DAY_RAW: &str = "CASE WHEN r.day BETWEEN 1 AND 31 THEN r.day ELSE 15 END";

pub fn event_date_expr() -> String {
    format!(
        "(
    make_date({SAFE_YEAR}, {SAFE_MONTH}, 1)
    + (LEAST(
         {SAFE_DAY_RAW},
         EXTRACT(DAY FROM (make_date({SAFE_YEAR}, {SAFE_MONTH}, 1) + INTERVAL '1 month - 1 day'))::int
       ) - 1) * INTERVAL '1 day'
)::date"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefix_rule() {
        assert_eq!(ancestor_ids("000460000100011"), vec!["00046", "0004600001"]);
        assert!(ancestor_ids("0004").is_empty());
        assert_eq!(admin_level("0004600001"), 1);
    }

    #[test]
    fn region_lists() {
        assert_eq!(regions_of(" col, ECU ,COL,,"), vec!["COL", "ECU"]);
        assert!(regions_of("").is_empty());
    }
}
