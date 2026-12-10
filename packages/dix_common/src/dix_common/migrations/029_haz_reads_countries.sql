-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
-- Description: dix migration 029 - Hazards reads geo.layer_data: a repository search is narrowed to a
-- region's bounding box, and an imported record without countries (USGS, NASA EONET) gets the DIX
-- regions its footprint touches (their <REG>_country geometry). A plain lookup, like geo.region.

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dix_haz') THEN
        GRANT SELECT ON geo.layer_data TO dix_haz;
    END IF;
EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'geo.layer_data not granted to dix_haz (not allowed)';
END $$;
