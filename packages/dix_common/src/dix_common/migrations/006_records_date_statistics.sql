-- Copyright OSSO Foundation 2026. Designed by Mario Yandar
-- Description: dix migration 006 - planner statistics on the cleaned
-- event date of dmg.records (dix_common.sql.EVENT_DATE_EXPR without the r.
-- alias; keep both in step). Without them Postgres guesses ~1% of records
-- match any date filter and picks nested loops over the filtered records:
-- a Damages analysis of 29,000 COL records took 21 s instead of 0.07 s.

CREATE STATISTICS IF NOT EXISTS dmg.records_event_date ON ((
    make_date(CASE WHEN year BETWEEN 1 AND 9999 THEN year ELSE 1900 END, CASE WHEN month BETWEEN 1 AND 12 THEN month ELSE 6 END, 1)
    + (LEAST(
         CASE WHEN day BETWEEN 1 AND 31 THEN day ELSE 15 END,
         EXTRACT(DAY FROM (make_date(CASE WHEN year BETWEEN 1 AND 9999 THEN year ELSE 1900 END, CASE WHEN month BETWEEN 1 AND 12 THEN month ELSE 6 END, 1) + INTERVAL '1 month - 1 day'))::int
       ) - 1) * INTERVAL '1 day'
)::date) FROM dmg.records;

ANALYZE dmg.records;
