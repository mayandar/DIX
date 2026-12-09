-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
-- Description: dix migration 023 - dashboard users. A user signs in with a Google or Microsoft
-- account (dix-dash /auth): the account is stored here, disabled until an administrator enables it
-- (DIX_ADMIN_EMAILS sign in enabled, as administrators). Roles: administrator (users and API keys,
-- everything else too) and analyst (reports, functions, references). The services read the role
-- and enabled flag on every request (dix-common auth). dix-dash writes sys.users and creates /
-- revokes sys.api_keys (role dix_dash); the dix-token command still works beside it.

CREATE TABLE IF NOT EXISTS sys.users (
    user_id        bigserial PRIMARY KEY,
    provider       varchar NOT NULL CHECK (provider IN ('google', 'microsoft')),
    subject        varchar NOT NULL,
    email          varchar,
    name           varchar,
    role           varchar NOT NULL DEFAULT 'analyst' CHECK (role IN ('administrator', 'analyst')),
    enabled        boolean NOT NULL DEFAULT false,
    created_at     timestamptz NOT NULL DEFAULT now(),
    last_login_at  timestamptz,
    UNIQUE (provider, subject)
);
COMMENT ON TABLE sys.users IS 'Dashboard users: a Google or Microsoft account (provider, subject), its role and whether an administrator enabled it';

ALTER TABLE sys.api_keys ADD COLUMN IF NOT EXISTS created_by varchar;
COMMENT ON COLUMN sys.api_keys.created_by IS 'The administrator who created the key in the dashboard (null: dix-token)';

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dix_dash') THEN
        CREATE ROLE dix_dash NOLOGIN;
    END IF;
END $$;
GRANT dix_service TO dix_dash;
GRANT SELECT ON sys.users TO dix_service;
GRANT SELECT, INSERT, UPDATE ON sys.users TO dix_dash;
GRANT USAGE ON SEQUENCE sys.users_user_id_seq TO dix_dash;
GRANT INSERT, UPDATE (revoked_at) ON sys.api_keys TO dix_dash;

COMMENT ON SCHEMA sys IS 'dix shared system tables: migrations, API keys, dashboard users';
