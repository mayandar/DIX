-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
-- Description: dix migration 032 - a region's accessibility: public (anyone who may read the services)
-- or private (administrators only). Every service refuses a request naming a private region unless
-- the caller is an administrator (sys:admin), and Geography leaves private regions out of its list
-- for the others. Administrators change it in the dashboard (Settings > Users > Regions), through
-- Geography's PUT /geo/v1/regions/{reg_id}/access.

ALTER TABLE geo.region ADD COLUMN IF NOT EXISTS access text NOT NULL DEFAULT 'public';

DO $$
BEGIN
    ALTER TABLE geo.region ADD CONSTRAINT region_access_check CHECK (access IN ('public', 'private'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
