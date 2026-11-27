-- Copyright OSSO Foundation 2026. Designed by Mario Yandar
-- Description: dix migration 011 - what an asset row really is (assets review
-- 2026-11-02). dmg.assets.kind: 'asset' (a physical asset) or, for region fields
-- DesInventar stored as effects, metadata (ids, UTM coordinates, years...), money,
-- indicator, people, relief (items distributed) or response (resources deployed).
-- Only kind 'asset' counts in dmg.record_impacts and in the assets analysis without
-- asset_ids (rule A: an id field once made the asset total 1.25e20).

ALTER TABLE dmg.assets ADD COLUMN IF NOT EXISTS kind varchar NOT NULL DEFAULT 'asset'
    CHECK (kind IN ('asset', 'metadata', 'money', 'indicator', 'people', 'relief', 'response'));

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
    'Headline impacts per record (standard human effects only; physical assets only - dmg.assets.kind = asset); REFRESH MATERIALIZED VIEW CONCURRENTLY after imports';
