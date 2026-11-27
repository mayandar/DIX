-- Copyright OSSO Foundation 2026. Designed by Mario Yandar
-- Description: dix migration 002 - tables that did not exist in DIX_4:
-- built-in API keys (sys), region junctions replacing the free-text
-- `regions` columns (ref, rpt), and the new Reports tables for
-- calculators, analytics runs, external sources and AI runs.

-- --------------------------------------------------------------- sys
CREATE TABLE IF NOT EXISTS sys.api_keys (
    key_id        varchar PRIMARY KEY,
    name          varchar NOT NULL,
    secret_hash   varchar NOT NULL,
    scopes        text[]  NOT NULL DEFAULT '{}',
    created_at    timestamptz NOT NULL DEFAULT now(),
    expires_at    timestamptz,
    revoked_at    timestamptz,
    last_used_at  timestamptz
);
COMMENT ON TABLE sys.api_keys IS 'Built-in API keys (dix_<key_id>_<secret>); only a SHA-256 of the secret is stored';
GRANT SELECT, UPDATE (last_used_at) ON sys.api_keys TO dix_service;

-- ------------------------------------------------- ref: region junction
CREATE TABLE IF NOT EXISTS ref.ref_regions (
    ref_id     varchar NOT NULL REFERENCES ref.reference(ref_id) ON DELETE CASCADE,
    region_id  varchar NOT NULL REFERENCES geo.region(region_id),
    PRIMARY KEY (ref_id, region_id)
);
COMMENT ON TABLE ref.ref_regions IS 'Regions a reference applies to; no rows = available to every region (replaces reference.regions free text)';

INSERT INTO ref.ref_regions (ref_id, region_id)
SELECT DISTINCT r.ref_id, trim(x)
FROM ref.reference r, unnest(string_to_array(r.regions, ',')) AS x
WHERE r.regions IS NOT NULL AND trim(x) IN (SELECT region_id FROM geo.region)
ON CONFLICT DO NOTHING;

-- ------------------------------------------------- rpt: region junction
CREATE TABLE IF NOT EXISTS rpt.rp_report_regions (
    rep_id     varchar NOT NULL REFERENCES rpt.reports(rep_id) ON DELETE CASCADE,
    region_id  varchar NOT NULL REFERENCES geo.region(region_id),
    PRIMARY KEY (rep_id, region_id)
);
COMMENT ON TABLE rpt.rp_report_regions IS 'Regions a report applies to; no rows = every region (replaces reports.regions free text)';

INSERT INTO rpt.rp_report_regions (rep_id, region_id)
SELECT DISTINCT r.rep_id, trim(x)
FROM rpt.reports r, unnest(string_to_array(r.regions, ',')) AS x
WHERE r.regions IS NOT NULL AND trim(x) IN (SELECT region_id FROM geo.region)
ON CONFLICT DO NOTHING;

-- ------------------------------------------------------ rpt: calculators
CREATE TABLE IF NOT EXISTS rpt.rp_calculators (
    calc_id      varchar PRIMARY KEY,
    name         varchar NOT NULL,
    description  text,
    inputs       jsonb NOT NULL DEFAULT '[]',   -- [{name, type, unit, default, description}]
    steps        jsonb NOT NULL DEFAULT '[]',   -- [{fnc_id, bind: {arg: input or step output}}]
    outputs      jsonb NOT NULL DEFAULT '[]',   -- [{name, from, unit}]
    disclaimer   text,
    author       varchar,
    citation     varchar,
    status       varchar NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE rpt.rp_calculators IS 'Calculators: typed inputs wrapping one or more rp_functions formulas';

-- ---------------------------------------------------- rpt: analytics runs
CREATE TABLE IF NOT EXISTS rpt.rp_analysis_runs (
    run_id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    method        varchar NOT NULL,
    params        jsonb NOT NULL DEFAULT '{}',
    inputs        jsonb NOT NULL DEFAULT '{}',   -- views and filters read
    code_version  varchar,
    status        varchar NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
    outputs       jsonb,
    error         text,
    requested_by  varchar,
    rep_id        varchar REFERENCES rpt.reports(rep_id) ON DELETE SET NULL,
    started_at    timestamptz,
    finished_at   timestamptz,
    created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rp_analysis_runs_method_idx ON rpt.rp_analysis_runs (method, created_at DESC);

-- -------------------------------------------------- rpt: external sources
CREATE TABLE IF NOT EXISTS rpt.rp_sources (
    src_id         varchar PRIMARY KEY,
    name           varchar NOT NULL,
    kind           varchar NOT NULL CHECK (kind IN ('rest', 'mcp', 'file', 'ogc')),
    url            varchar,
    auth_ref       varchar,      -- name of a secret in the environment, never the secret itself
    refresh        interval,
    license        text,
    citation       text,
    status         varchar NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS rpt.rp_source_cache (
    cache_id      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    src_id        varchar NOT NULL REFERENCES rpt.rp_sources(src_id) ON DELETE CASCADE,
    request_key   text NOT NULL,
    content_type  varchar,
    content       jsonb,
    content_hash  varchar NOT NULL,
    fetched_at    timestamptz NOT NULL DEFAULT now(),
    expires_at    timestamptz,
    UNIQUE (src_id, request_key, content_hash)
);

-- ------------------------------------------------------------ rpt: AI runs
CREATE TABLE IF NOT EXISTS rpt.rp_ai_runs (
    run_id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    task          varchar NOT NULL,
    provider      varchar NOT NULL CHECK (provider IN ('anthropic', 'openai', 'ollama')),
    model         varchar NOT NULL,
    prompt        text,
    tools_called  jsonb NOT NULL DEFAULT '[]',
    inputs        jsonb NOT NULL DEFAULT '{}',
    output        text,
    rep_id        varchar REFERENCES rpt.reports(rep_id) ON DELETE SET NULL,
    sct_id        varchar REFERENCES rpt.rpsections(sct_id) ON DELETE SET NULL,
    status        varchar NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'accepted', 'rejected')),
    reviewer      varchar,
    tokens_in     integer,
    tokens_out    integer,
    created_at    timestamptz NOT NULL DEFAULT now()
);

GRANT ALL ON ALL TABLES IN SCHEMA rpt TO dix_rpt;
GRANT ALL ON ALL TABLES IN SCHEMA ref TO dix_ref;
GRANT SELECT ON ALL TABLES IN SCHEMA ref TO rpt_reader;
