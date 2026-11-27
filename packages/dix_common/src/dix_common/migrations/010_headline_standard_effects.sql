-- Copyright OSSO Foundation 2026. Designed by Mario Yandar
-- Description: dix migration 010 - headline totals from the standard human
-- effects only. Region-defined effects ('<REG>=var', DesInventar extra fields)
-- are no longer added to dmg.record_impacts: they are breakdowns of the
-- standard totals (men, women, children...), copies of them, or other things
-- (effects review 2026-11-02: e.g. MNG livestock deaths and LKA relief payments
-- summed into deaths and injured). They stay available one by one through the
-- human-effect filter. Same rule in dix_dmg.analysis (HEADLINE_EXCLUDE_RE).

DROP MATERIALIZED VIEW IF EXISTS dmg.record_impacts;

CREATE MATERIALIZED VIEW dmg.record_impacts AS
WITH h AS (
    SELECT hm.record_id,
           sum(hm.value) FILTER (WHERE he.type = 'deaths')           AS deaths,
           sum(hm.value) FILTER (WHERE he.type = 'missing')          AS missing,
           sum(hm.value) FILTER (WHERE he.type = 'injured')          AS injured,
           sum(hm.value) FILTER (WHERE he.type = 'directaffected')   AS directaffected,
           sum(hm.value) FILTER (WHERE he.type = 'indirectaffected') AS indirectaffected,
           sum(hm.value) FILTER (WHERE he.type = 'evacuated')        AS evacuated,
           sum(hm.value) FILTER (WHERE he.type = 'relocated')        AS relocated,
           sum(hm.value) FILTER (WHERE he.type = 'displaced')        AS displaced,
           sum(hm.value) FILTER (WHERE he.type = 'otherhuman')       AS otherhuman
    FROM dmg.human hm
    JOIN dmg.humaneff he ON he.id = hm.humaneff_id
    WHERE hm.value > 0
      AND he.id !~ '_(adults|children|disabled|elder|female|male|poor)$|='
    GROUP BY hm.record_id
),
d AS (
    SELECT record_id,
           sum(destroyed) FILTER (WHERE destroyed > 0) AS assets_destroyed,
           sum(damaged)   FILTER (WHERE damaged > 0)   AS assets_damaged,
           sum(economic)  FILTER (WHERE economic > 0)  AS economic_assets
    FROM dmg.damages
    GROUP BY record_id
)
SELECT r.rec_uuid AS record_id,
       COALESCE(h.deaths, 0)           AS deaths,
       COALESCE(h.missing, 0)          AS missing,
       COALESCE(h.injured, 0)          AS injured,
       COALESCE(h.directaffected, 0)   AS directaffected,
       COALESCE(h.indirectaffected, 0) AS indirectaffected,
       COALESCE(h.evacuated, 0)        AS evacuated,
       COALESCE(h.relocated, 0)        AS relocated,
       COALESCE(h.displaced, 0)        AS displaced,
       COALESCE(h.otherhuman, 0)       AS otherhuman,
       COALESCE(d.assets_destroyed, 0) AS assets_destroyed,
       COALESCE(d.assets_damaged, 0)   AS assets_damaged,
       COALESCE(d.economic_assets, 0)  AS economic_assets,
       COALESCE(r.eff_econusd, 0)      AS economic_usd
FROM dmg.records r
LEFT JOIN h ON h.record_id = r.rec_uuid
LEFT JOIN d ON d.record_id = r.rec_uuid;

CREATE UNIQUE INDEX IF NOT EXISTS record_impacts_pk ON dmg.record_impacts (record_id);

CREATE UNIQUE INDEX IF NOT EXISTS record_impacts_pk ON dmg.record_impacts (record_id);
ALTER MATERIALIZED VIEW dmg.record_impacts OWNER TO dix_dmg;
GRANT SELECT ON dmg.record_impacts TO rpt_reader;

COMMENT ON MATERIALIZED VIEW dmg.record_impacts IS
    'Headline impacts per record (standard effects only: no Sendai disaggregations, no region-defined effects); REFRESH MATERIALIZED VIEW CONCURRENTLY after imports';
