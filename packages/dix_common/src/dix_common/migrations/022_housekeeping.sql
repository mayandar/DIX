-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
-- Description: dix migration 022 - housekeeping after the database documentation (docs/DATABASE.md,
-- 2026-12-03). (1) geo.layer_data had two identical GiST indexes on geom (idx_layerdata from DIX_4,
-- layer_data_idx): idx_layerdata is dropped when the other one exists. (2) The schema comments said
-- "DIX_5" on databases copied from DIX_5: set to "dix" again. (3) dmg.transfer_log, DIX_4's DELTA
-- transfer log, superseded by etl.transfer_log (migration 008 copied its rows) and read by no code, is
-- dropped with its sequence when it is empty; a database that still has rows in it keeps it (notice).
-- ------------------------------------------------- (1) duplicate geometry index
DO $$
BEGIN
    IF to_regclass('geo.idx_layerdata') IS NOT NULL AND to_regclass('geo.layer_data_idx') IS NOT NULL
       AND regexp_replace(pg_get_indexdef('geo.idx_layerdata'::regclass), '^.* USING ', '')
         = regexp_replace(pg_get_indexdef('geo.layer_data_idx'::regclass), '^.* USING ', '') THEN
        DROP INDEX geo.idx_layerdata;
    END IF;
END $$;
-- ------------------------------------------------------------ (2) schema comments
COMMENT ON SCHEMA geo IS 'dix Geography service: regions, layers, admin hierarchy (guuid prefix tree)';
COMMENT ON SCHEMA ref IS 'dix Reference service: reference datasets and values per geography and year';
COMMENT ON SCHEMA dmg IS 'dix Damages service: records, impacts, HIPs catalogue';
COMMENT ON SCHEMA rpt IS 'dix Reports service: reports, formulas, calculators, analytics, AI runs';
COMMENT ON SCHEMA sys IS 'dix shared system tables: migrations, API keys';
COMMENT ON SCHEMA etl IS 'dix ETL state (dix-etl only): regions, DELTA ids, runs, transfer log, translation cache, place-code aliases';
DO $$
BEGIN
    IF to_regnamespace('dsm') IS NOT NULL THEN
        COMMENT ON SCHEMA dsm IS 'dix Dasymetric service: H3 hexagon grids from land cover and the layers that spread values over them';
    END IF;
END $$;
-- ----------------------------------------------------- (3) DIX_4 transfer log
DO $$
BEGIN
    IF to_regclass('dmg.transfer_log') IS NOT NULL THEN
        IF NOT EXISTS (SELECT 1 FROM dmg.transfer_log) THEN
            DROP TABLE dmg.transfer_log;
            DROP SEQUENCE IF EXISTS dmg.dts_log_id_seq;
        ELSE
            RAISE NOTICE 'dmg.transfer_log has rows - kept (copy them to etl.transfer_log, then drop it)';
        END IF;
    END IF;
EXCEPTION WHEN dependent_objects_still_exist THEN
    RAISE NOTICE 'dmg.transfer_log kept: a view still uses it (DIX_4 compatibility view?)';
END $$;
