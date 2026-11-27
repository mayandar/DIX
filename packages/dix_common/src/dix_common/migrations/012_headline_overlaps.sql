-- Copyright OSSO Foundation 2026. Designed by Mario Yandar
-- Description: dix migration 012 - headline human totals without overlaps or
-- gaps (human effects review 2026-11-02, approved H1 and H2). H1: b4 (living in
-- destroyed dwellings) + b5 (livelihoods) count only for what exceeds "victims"
-- (b4 <= victims in 97% of shared records), b3 (damaged dwellings) only for what
-- exceeds "indirectly affected". H2: deaths, missing and injured are at least the
-- sum of their breakdowns (by sex, or by age), so a record with breakdowns and no
-- total counts. Same formulas as dix_dmg.analysis.HEADLINE_HUMAN_SQL. Stored
-- values are unchanged.

DROP MATERIALIZED VIEW IF EXISTS dmg.record_impacts;

CREATE MATERIALIZED VIEW dmg.record_impacts AS
WITH h AS (
    SELECT x.rec_uuid AS record_id,
           sum(x.value) FILTER (WHERE he.type = 'deaths')           AS deaths,
           sum(x.value) FILTER (WHERE he.type = 'missing')          AS missing,
           sum(x.value) FILTER (WHERE he.type = 'injured')          AS injured,
           sum(x.value) FILTER (WHERE he.type = 'directaffected')   AS directaffected,
           sum(x.value) FILTER (WHERE he.type = 'indirectaffected') AS indirectaffected,
           sum(x.value) FILTER (WHERE he.type = 'evacuated')        AS evacuated,
           sum(x.value) FILTER (WHERE he.type = 'relocated')        AS relocated,
           sum(x.value) FILTER (WHERE he.type = 'displaced')        AS displaced,
           sum(x.value) FILTER (WHERE he.type = 'otherhuman')       AS otherhuman
    FROM (
        WITH p AS (
            SELECT s.rec_uuid, s.event_date, jsonb_object_agg(s.humaneff_id, s.value) AS j
            FROM (SELECT hm.record_id AS rec_uuid, NULL::date AS event_date, hm.humaneff_id, hm.value FROM dmg.human hm WHERE hm.value > 0 AND hm.humaneff_id NOT LIKE '%=%') s GROUP BY s.rec_uuid, s.event_date
        ), v AS (
            SELECT p.*, CASE WHEN COALESCE((p.j->>'b4_tot')::numeric, 0) + COALESCE((p.j->>'b5_tot')::numeric, 0) > 0
                             THEN GREATEST(COALESCE((p.j->>'b4_tot')::numeric, 0) + COALESCE((p.j->>'b5_tot')::numeric, 0)
                                           - COALESCE((p.j->>'victims')::numeric, 0), 0)
                                  / (COALESCE((p.j->>'b4_tot')::numeric, 0) + COALESCE((p.j->>'b5_tot')::numeric, 0))
                             ELSE 0 END AS direct_excess
            FROM p
        )
        SELECT v.rec_uuid, v.event_date, e.id AS humaneff_id,
               CASE e.id
                 WHEN 'a2a_tot' THEN GREATEST(COALESCE((v.j->>'a2a_tot')::numeric, 0), COALESCE((v.j->>'a2a_male')::numeric, 0) + COALESCE((v.j->>'a2a_female')::numeric, 0), COALESCE((v.j->>'a2a_children')::numeric, 0) + COALESCE((v.j->>'a2a_adults')::numeric, 0) + COALESCE((v.j->>'a2a_elder')::numeric, 0))
                 WHEN 'a3a_tot' THEN GREATEST(COALESCE((v.j->>'a3a_tot')::numeric, 0), COALESCE((v.j->>'a3a_male')::numeric, 0) + COALESCE((v.j->>'a3a_female')::numeric, 0), COALESCE((v.j->>'a3a_children')::numeric, 0) + COALESCE((v.j->>'a3a_adults')::numeric, 0) + COALESCE((v.j->>'a3a_elder')::numeric, 0))
                 WHEN 'b2_tot'  THEN GREATEST(COALESCE((v.j->>'b2_tot')::numeric, 0), COALESCE((v.j->>'b2_male')::numeric, 0) + COALESCE((v.j->>'b2_female')::numeric, 0), COALESCE((v.j->>'b2_children')::numeric, 0) + COALESCE((v.j->>'b2_adults')::numeric, 0) + COALESCE((v.j->>'b2_elder')::numeric, 0))
                 WHEN 'b4_tot'  THEN COALESCE((v.j->>'b4_tot')::numeric, 0) * v.direct_excess
                 WHEN 'b5_tot'  THEN COALESCE((v.j->>'b5_tot')::numeric, 0) * v.direct_excess
                 WHEN 'b3_tot'  THEN GREATEST(COALESCE((v.j->>'b3_tot')::numeric, 0) - COALESCE((v.j->>'indaffected')::numeric, 0), 0)
                 ELSE (v.j->>e.id)::numeric
               END AS value
        FROM v JOIN dmg.humaneff e ON e.id !~ '_(adults|children|disabled|elder|female|male|poor)$|='
        WHERE v.j ? e.id OR e.id IN ('a2a_tot', 'a3a_tot', 'b2_tot')
    ) x
    JOIN dmg.humaneff he ON he.id = x.humaneff_id
    WHERE x.value > 0
    GROUP BY x.rec_uuid
),
d AS (
    SELECT record_id,
           sum(destroyed) FILTER (WHERE destroyed > 0) AS assets_destroyed,
           sum(damaged)   FILTER (WHERE damaged > 0)   AS assets_damaged,
           sum(economic)  FILTER (WHERE economic > 0)  AS economic_assets
    FROM dmg.damages dm
    JOIN dmg.assets a ON a.id = dm.asset_id AND a.kind = 'asset'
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
ALTER MATERIALIZED VIEW dmg.record_impacts OWNER TO dix_dmg;
GRANT SELECT ON dmg.record_impacts TO rpt_reader;

COMMENT ON MATERIALIZED VIEW dmg.record_impacts IS
    'Headline impacts per record (standard human effects, no overlaps, totals at least their breakdowns - migration 012; physical assets only); REFRESH MATERIALIZED VIEW CONCURRENTLY after imports';
