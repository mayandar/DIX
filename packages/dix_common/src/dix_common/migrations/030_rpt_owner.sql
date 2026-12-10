-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
-- Description: dix migration 030 - every report has an owner, the user (or API key) that created it:
-- the subject of the caller (a signed-in user's e-mail). Only its owner changes a report; an
-- administrator (scope rpt:admin, which "*" includes) changes or deletes any. Reports made before
-- this have no owner: only administrators change them.

ALTER TABLE rpt.reports ADD COLUMN IF NOT EXISTS owner varchar;
COMMENT ON COLUMN rpt.reports.owner IS 'Who created the report (caller subject); NULL = made before owners, administrators only';
CREATE INDEX IF NOT EXISTS reports_owner_idx ON rpt.reports (owner);
