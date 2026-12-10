-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
-- Description: dix migration 028 - the hazardous events' footprints join the events in schema haz:
-- hfp.footprints becomes haz.footprints (rows, index, grants and the foreign key move with it) and
-- schema hfp (created by 026) is dropped. The Hazards service owns one schema, haz.

DO $$
BEGIN
    IF to_regclass('hfp.footprints') IS NOT NULL AND to_regclass('haz.footprints') IS NULL THEN
        ALTER TABLE hfp.footprints SET SCHEMA haz;
    END IF;
END $$;

DROP SCHEMA IF EXISTS hfp;

COMMENT ON TABLE haz.footprints IS 'Spatial footprint of a hazardous event (one geometry per event)';
