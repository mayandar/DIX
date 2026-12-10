-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
-- Description: dix migration 025 - published reports as web pages. Publishing a report (status
-- Published) stores the document as its readers see it, a standalone HTML page with its graphs and
-- maps as images, made by the dashboard at that moment; anyone reads it without signing in (Reports
-- GET /rpt/v1/public/reports/{rep_id}). Publishing again replaces it; back to Draft removes it.

CREATE TABLE IF NOT EXISTS rpt.rp_published (
    rep_id        varchar PRIMARY KEY REFERENCES rpt.reports (rep_id) ON DELETE CASCADE,
    html          text NOT NULL,
    published_at  timestamptz NOT NULL DEFAULT now(),
    published_by  varchar
);
COMMENT ON TABLE rpt.rp_published IS 'Published reports: the standalone web page (graphs and maps as images) shown to anyone';

GRANT ALL ON rpt.rp_published TO dix_rpt;
