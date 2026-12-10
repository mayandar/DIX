-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
-- Description: dix migration 024 - dashboard users sign in with e-mail and password (dix-dash
-- /auth), not Google or Microsoft any more. sys.users keys on the e-mail (case ignored) and keeps
-- an Argon2id password hash, failed sign-ins (a lock after too many) and a session generation:
-- tokens name it ("user:<id>:<gen>"), and a password change or reset raises it, so tokens issued
-- before stop working. sys.user_tokens holds the one-use links sent by e-mail (password reset,
-- and the e-mail confirmation that enables a DIX_ADMIN_EMAILS account), SHA-256 hashed.
-- Accounts from 023 keep their e-mail, role and enabled flag, with no password until they use
-- "forgot password"; accounts without an e-mail, or repeating one, cannot sign in and are removed.

DELETE FROM sys.users WHERE email IS NULL;
DELETE FROM sys.users u WHERE EXISTS (
    SELECT 1 FROM sys.users o WHERE lower(o.email) = lower(u.email) AND o.user_id < u.user_id);
UPDATE sys.users SET email = lower(email);

ALTER TABLE sys.users DROP CONSTRAINT IF EXISTS users_provider_subject_key;
ALTER TABLE sys.users DROP COLUMN IF EXISTS provider;
ALTER TABLE sys.users DROP COLUMN IF EXISTS subject;
ALTER TABLE sys.users ALTER COLUMN email SET NOT NULL;
ALTER TABLE sys.users ADD CONSTRAINT users_email_lower CHECK (email = lower(email));
ALTER TABLE sys.users ADD CONSTRAINT users_email_key UNIQUE (email);
ALTER TABLE sys.users ADD COLUMN IF NOT EXISTS password_hash varchar;
ALTER TABLE sys.users ADD COLUMN IF NOT EXISTS failed_logins integer NOT NULL DEFAULT 0;
ALTER TABLE sys.users ADD COLUMN IF NOT EXISTS locked_until timestamptz;
ALTER TABLE sys.users ADD COLUMN IF NOT EXISTS session_gen integer NOT NULL DEFAULT 0;
COMMENT ON TABLE sys.users IS 'Dashboard users: e-mail and password (Argon2id), role, and whether an administrator enabled it';
COMMENT ON COLUMN sys.users.password_hash IS 'Argon2id PHC string; null: no password yet (set one through "forgot password")';
COMMENT ON COLUMN sys.users.session_gen IS 'Raised on a password change or reset: tokens carry it, older ones stop working';

CREATE TABLE IF NOT EXISTS sys.user_tokens (
    token_hash  varchar PRIMARY KEY,
    user_id     bigint NOT NULL REFERENCES sys.users (user_id) ON DELETE CASCADE,
    purpose     varchar NOT NULL CHECK (purpose IN ('reset', 'confirm')),
    expires_at  timestamptz NOT NULL,
    used_at     timestamptz,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS user_tokens_user_idx ON sys.user_tokens (user_id);
COMMENT ON TABLE sys.user_tokens IS 'One-use links sent by e-mail (password reset, e-mail confirmation), stored as SHA-256 of the token';

GRANT SELECT, INSERT, UPDATE, DELETE ON sys.user_tokens TO dix_dash;
