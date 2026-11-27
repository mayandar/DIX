-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
-- Description: dix migration 016 - the Disaster Severity Index indicators per record,
-- precomputed (performance review 2026-11-19). The DSI analysis used to aggregate
-- dmg.damages and dmg.human for every matching record on every request: 15-25 s per
-- panel for COL (292k records), five panels per dashboard refresh. Same formulas as
-- the former live query (analysis._dsi_facts): crops are sector 0101, housing 0203,
-- affected population b4_tot, mortality a2a_tot + a3a_tot, stored values > 0 only.
-- Direct economic loss stays live (dmg.records.eff_econusd). Only records with at
-- least one indicator have a row; refreshed with dmg.record_impacts (refresh_views).

CREATE MATERIALIZED VIEW IF NOT EXISTS dmg.record_dsi AS
WITH d AS (
    SELECT d.record_id,
           SUM(d.damaged)   FILTER (WHERE a.sector_id = '0101') AS affected_crop_area,
           SUM(d.destroyed) FILTER (WHERE a.sector_id = '0101') AS crop_failure_area,
           SUM(d.destroyed) FILTER (WHERE a.sector_id = '0203') AS collapsed_houses,
           SUM(d.damaged)   FILTER (WHERE a.sector_id = '0203') AS damaged_houses
    FROM dmg.damages d JOIN dmg.assets a ON a.id = d.asset_id
    WHERE a.sector_id IN ('0101', '0203')
      AND (d.total > 0 OR d.damaged > 0 OR d.destroyed > 0)
    GROUP BY d.record_id
), h AS (
    SELECT hm.record_id,
           SUM(hm.value) FILTER (WHERE hm.humaneff_id = 'b4_tot') AS affected_population,
           SUM(hm.value) FILTER (WHERE hm.humaneff_id IN ('a2a_tot', 'a3a_tot')) AS mortality_missing
    FROM dmg.human hm
    WHERE hm.value > 0 AND hm.humaneff_id IN ('b4_tot', 'a2a_tot', 'a3a_tot')
    GROUP BY hm.record_id
)
SELECT r.rec_uuid AS record_id,
       COALESCE(h.affected_population, 0) AS affected_population,
       COALESCE(h.mortality_missing, 0)   AS mortality_missing,
       COALESCE(d.affected_crop_area, 0)  AS affected_crop_area,
       COALESCE(d.crop_failure_area, 0)   AS crop_failure_area,
       COALESCE(d.collapsed_houses, 0)    AS collapsed_houses,
       COALESCE(d.damaged_houses, 0)      AS damaged_houses
FROM dmg.records r
LEFT JOIN d ON d.record_id = r.rec_uuid
LEFT JOIN h ON h.record_id = r.rec_uuid
WHERE d.record_id IS NOT NULL OR h.record_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS record_dsi_pk ON dmg.record_dsi (record_id);
ALTER MATERIALIZED VIEW dmg.record_dsi OWNER TO dix_dmg;
GRANT SELECT ON dmg.record_dsi TO rpt_reader;

COMMENT ON MATERIALIZED VIEW dmg.record_dsi IS
    'Disaster Severity Index indicators per record (crops 0101, housing 0203, b4_tot, a2a_tot + a3a_tot); REFRESH MATERIALIZED VIEW CONCURRENTLY after imports, with dmg.record_impacts';
