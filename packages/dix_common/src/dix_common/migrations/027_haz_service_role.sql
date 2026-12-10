-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
-- Description: dix migration 027 - the Hazards role dix_haz joins dix_service, as every service role
-- (001, 019, 023): it reads sys.users and sys.api_keys to check the callers' tokens. Skipped with a
-- notice where not allowed (create the role as postgres first: deploy/README.md).

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dix_service')
       AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dix_haz') THEN
        GRANT dix_service TO dix_haz;
    END IF;
EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'dix_haz not added to dix_service (not allowed)';
END $$;
