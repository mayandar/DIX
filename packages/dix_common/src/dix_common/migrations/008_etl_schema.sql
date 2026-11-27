-- Copyright OSSO Foundation 2026. Designed by Mario Yandar
-- Description: dix migration 008 - schema etl, written only by the ETL
-- (dix-etl). It holds the ETL's own state: which regions it imports and
-- their DTS/DELTA endpoint, the DELTA ids of what it uploaded, run reports,
-- the transfer log and the translation cache. Everything it imports into
-- dix goes through the Geography and Damages APIs, never into geo / dmg.
-- On a database migrated from DIX, the state the DIX_4 ETL kept (extid
-- columns, translations, transfer_log) is copied in.

CREATE SCHEMA IF NOT EXISTS etl;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dix_etl') THEN
        CREATE ROLE dix_etl NOLOGIN;
    END IF;
END $$;
GRANT USAGE, CREATE ON SCHEMA etl TO dix_etl;
GRANT USAGE ON SCHEMA geo TO dix_etl;
GRANT SELECT ON geo.region TO dix_etl;

-- Regions the ETL imports from DesInventar, with their DTS/DELTA endpoint (DIX_4: region.export_url/apikey).
CREATE TABLE IF NOT EXISTS etl.regions (
    region_id   varchar PRIMARY KEY REFERENCES geo.region(region_id),
    source      varchar NOT NULL DEFAULT 'DI.net',
    di_country  varchar,                 -- DesInventar country code when it is not the region id
    delta_url   varchar,
    delta_key   varchar,
    enabled     boolean NOT NULL DEFAULT true,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
);

-- DELTA ids of uploaded objects. kind: record | division | asset | sector_record | damage | disruption;
-- local_id: rec_uuid, geography code, asset id, or "<rec_uuid>|<sector or asset id>".
CREATE TABLE IF NOT EXISTS etl.delta_ids (
    region_id   varchar NOT NULL,
    kind        varchar NOT NULL,
    local_id    varchar NOT NULL,
    delta_id    varchar NOT NULL,
    updated_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (region_id, kind, local_id)
);
CREATE INDEX IF NOT EXISTS delta_ids_delta ON etl.delta_ids (region_id, kind, delta_id);

-- One row per CLI run, with its counts and (for uploads) the Markdown report.
CREATE TABLE IF NOT EXISTS etl.runs (
    run_id      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    region_id   varchar NOT NULL,
    command     varchar NOT NULL,
    status      varchar NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed')),
    stats       jsonb NOT NULL DEFAULT '{}'::jsonb,
    report      text,
    error       text,
    started_at  timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz
);

-- Per record log of DELTA uploads (DIX_4 transfer_log).
CREATE TABLE IF NOT EXISTS etl.transfer_log (
    log_id      bigserial PRIMARY KEY,
    run_id      uuid REFERENCES etl.runs(run_id) ON DELETE SET NULL,
    region_id   varchar NOT NULL,
    record_id   varchar,
    log         text,
    created_at  timestamptz NOT NULL DEFAULT now()
);

-- Each text is translated once, ever (DIX_4 translations).
CREATE TABLE IF NOT EXISTS etl.translations (
    src_text    text NOT NULL,
    src_lang    varchar NOT NULL,
    dest_lang   varchar NOT NULL,
    translated  text NOT NULL,
    service     varchar,
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (src_text, src_lang, dest_lang)
);

GRANT ALL ON ALL TABLES IN SCHEMA etl TO dix_etl;
GRANT ALL ON ALL SEQUENCES IN SCHEMA etl TO dix_etl;
ALTER DEFAULT PRIVILEGES IN SCHEMA etl GRANT ALL ON TABLES TO dix_etl;
ALTER DEFAULT PRIVILEGES IN SCHEMA etl GRANT ALL ON SEQUENCES TO dix_etl;

-- Regions DIX_4 imported from DesInventar, with their DELTA endpoint.
INSERT INTO etl.regions (region_id, delta_url, delta_key)
SELECT region_id, export_url, export_apikey FROM geo.region WHERE sources = 'DI.net'
ON CONFLICT (region_id) DO NOTHING;

-- State the DIX_4 ETL kept in DIX (present only on a database migrated from DIX).
DO $$
BEGIN
    INSERT INTO etl.delta_ids (region_id, kind, local_id, delta_id)
    SELECT reg_id, 'record', rec_uuid, extid FROM dmg.records WHERE extid IS NOT NULL AND extid <> ''
    ON CONFLICT DO NOTHING;
    INSERT INTO etl.delta_ids (region_id, kind, local_id, delta_id)
    SELECT l.reg_id, 'division', d.code, d.extid FROM geo.layer_data d JOIN geo.layers l ON l.lay_id = d.lay_id
    WHERE d.extid IS NOT NULL AND d.extid <> '' AND d.code IS NOT NULL
    ON CONFLICT DO NOTHING;
    INSERT INTO etl.delta_ids (region_id, kind, local_id, delta_id)
    SELECT reg_id, 'asset', asset_id, extid FROM dmg.regeffects
    WHERE asset_id IS NOT NULL AND extid IS NOT NULL AND extid <> ''
    ON CONFLICT DO NOTHING;
    INSERT INTO etl.delta_ids (region_id, kind, local_id, delta_id)
    SELECT r.reg_id, 'damage', d.record_id || '|' || d.asset_id, d.extid FROM dmg.damages d
    JOIN dmg.records r ON r.rec_uuid = d.record_id WHERE d.extid IS NOT NULL AND d.extid <> ''
    ON CONFLICT DO NOTHING;
    INSERT INTO etl.delta_ids (region_id, kind, local_id, delta_id)
    SELECT r.reg_id, 'disruption', d.record_id || '|' || d.sector_id, d.extid FROM dmg.disruptions d
    JOIN dmg.records r ON r.rec_uuid = d.record_id WHERE d.extid IS NOT NULL AND d.extid <> ''
    ON CONFLICT DO NOTHING;
    IF to_regclass('dmg.sectrecord') IS NOT NULL THEN
        INSERT INTO etl.delta_ids (region_id, kind, local_id, delta_id)
        SELECT r.reg_id, 'sector_record', s.record_id || '|' || s.sector_id, s.extid FROM dmg.sectrecord s
        JOIN dmg.records r ON r.rec_uuid = s.record_id WHERE s.extid IS NOT NULL AND s.extid <> ''
        ON CONFLICT DO NOTHING;
    END IF;
    IF to_regclass('public.translations') IS NOT NULL THEN
        INSERT INTO etl.translations (src_text, src_lang, dest_lang, translated, service)
        SELECT src_text, src_lang, dest_lang, translated, service FROM public.translations
        ON CONFLICT DO NOTHING;
    END IF;
    IF to_regclass('public.transfer_log') IS NOT NULL THEN
        INSERT INTO etl.transfer_log (region_id, record_id, log, created_at)
        SELECT reg_id, recordid, log, COALESCE(lastupdate::timestamptz, now()) FROM public.transfer_log;
    END IF;
END $$;

COMMENT ON SCHEMA etl IS 'dix ETL state (dix-etl only): regions, DELTA ids, runs, transfer log, translation cache';
