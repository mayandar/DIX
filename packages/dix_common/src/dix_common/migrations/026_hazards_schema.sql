-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
-- Description: dix migration 026 - the Hazards service (dix-haz, port 9006) owns the hazardous
-- events. Schema haz: the events (HIP of any level - type, cluster or hazard -, start year at
-- least, optional end, source, description, severity yellow / orange / red, affected countries)
-- and their links to disaster records. Schema hfp: the events' spatial footprints (one geometry
-- per event), kept apart from the attributes. Both are written only by Hazards (and its GDACS
-- importer, dix-haz-gdacs). The GDACS events of dmg.events and their footprints, until now rows
-- of Geography's <REG>_haz layers (the same geometry once per region), are moved here; dmg.events,
-- dmg.event_records and the hazevents layers are dropped. GDACS alert levels become the severity
-- (Green -> yellow, Orange -> orange, Red -> red); the GDACS magnitude is kept as intensity.

CREATE SCHEMA IF NOT EXISTS haz;
COMMENT ON SCHEMA haz IS 'dix Hazards service: hazardous events (HIP, period, source, severity, countries)';
CREATE SCHEMA IF NOT EXISTS hfp;
COMMENT ON SCHEMA hfp IS 'dix Hazards service: spatial footprints of the hazardous events';

CREATE TABLE IF NOT EXISTS haz.events (
    event_id        varchar PRIMARY KEY,           -- gdacs:<type>:<id> for GDACS, haz_<hex> for events entered by hand
    hip_id          varchar NOT NULL REFERENCES dmg.groups (id),  -- a HIP type, cluster or specific hazard
    start_year      smallint NOT NULL CHECK (start_year BETWEEN 1 AND 9999),
    start_month     smallint CHECK (start_month BETWEEN 1 AND 12),
    start_day       smallint CHECK (start_day BETWEEN 1 AND 31),
    end_year        smallint CHECK (end_year BETWEEN 1 AND 9999),
    end_month       smallint CHECK (end_month BETWEEN 1 AND 12),
    end_day         smallint CHECK (end_day BETWEEN 1 AND 31),
    -- first and last day the event may cover (an empty end: the end of the start's year, month or day)
    date_from       date GENERATED ALWAYS AS (make_date(start_year, coalesce(start_month, 1), coalesce(start_day, 1))) STORED,
    date_to         date GENERATED ALWAYS AS (CASE WHEN end_year IS NULL THEN
                        CASE WHEN start_day IS NOT NULL THEN make_date(start_year, start_month, start_day)
                             WHEN start_month IS NOT NULL THEN (make_date(start_year, start_month, 1) + interval '1 month - 1 day')::date
                             ELSE make_date(start_year, 12, 31) END
                    ELSE
                        CASE WHEN end_day IS NOT NULL THEN make_date(end_year, end_month, end_day)
                             WHEN end_month IS NOT NULL THEN (make_date(end_year, end_month, 1) + interval '1 month - 1 day')::date
                             ELSE make_date(end_year, 12, 31) END
                    END) STORED,
    source          varchar NOT NULL CHECK (btrim(source) <> ''),
    description     text,
    severity        varchar CHECK (severity IN ('yellow', 'orange', 'red')),
    countries       varchar[] NOT NULL DEFAULT '{}',  -- ISO3 of every affected country
    regions         varchar[] NOT NULL DEFAULT '{}',  -- of those, the DIX regions (geo.region)
    name            text,
    -- as the source gives them (GDACS)
    source_id       varchar,
    event_type      varchar,                       -- source type code: EQ TC FL VO DR WF
    glide           varchar,
    alert_score     real,
    intensity       double precision,              -- magnitude / wind speed / ...
    intensity_unit  varchar,
    intensity_text  text,
    iso3            varchar,                       -- main country as the source says
    lon             double precision,
    lat             double precision,
    episode         varchar,
    url             text,
    data            jsonb NOT NULL DEFAULT '{}',   -- the source record as received
    footprint_status varchar,                      -- importer: NULL not fetched, done, none, error
    created_by      varchar,                       -- who entered it (NULL: imported)
    updated_by      varchar,
    created         timestamptz NOT NULL DEFAULT now(),
    updated         timestamptz NOT NULL DEFAULT now(),
    CHECK (start_day IS NULL OR start_month IS NOT NULL),
    CHECK (end_month IS NULL OR end_year IS NOT NULL),
    CHECK (end_day IS NULL OR end_month IS NOT NULL),
    CHECK (date_to >= date_from),
    UNIQUE (source, event_type, source_id)
);
CREATE INDEX IF NOT EXISTS events_hip_idx ON haz.events (hip_id);
CREATE INDEX IF NOT EXISTS events_dates_idx ON haz.events (date_from, date_to);
CREATE INDEX IF NOT EXISTS events_regions_idx ON haz.events USING gin (regions);
CREATE INDEX IF NOT EXISTS events_countries_idx ON haz.events USING gin (countries);

CREATE TABLE IF NOT EXISTS hfp.footprints (
    event_id  varchar PRIMARY KEY REFERENCES haz.events (event_id) ON DELETE CASCADE,
    geom      geometry(Geometry, 4326) NOT NULL,
    source    varchar,                             -- where the shape came from (GDACS, drawn, file)
    updated   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS footprints_geom_idx ON hfp.footprints USING gist (geom);

-- Event <-> record links: candidates found by hazard, date window and footprint, then reviewed.
CREATE TABLE IF NOT EXISTS haz.event_records (
    event_id    varchar NOT NULL REFERENCES haz.events (event_id) ON DELETE CASCADE,
    record_id   varchar NOT NULL REFERENCES dmg.records (rec_uuid) ON DELETE CASCADE,
    method      varchar NOT NULL,
    score       real,
    status      varchar NOT NULL DEFAULT 'candidate',  -- candidate / accepted / rejected
    reviewer    varchar,
    created     timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (event_id, record_id)
);
CREATE INDEX IF NOT EXISTS event_records_record_idx ON haz.event_records (record_id);

-- Move the GDACS events, their footprints (one copy per event) and links out of Damages / Geography.
DO $$
BEGIN
    IF to_regclass('dmg.events') IS NOT NULL THEN
        INSERT INTO haz.events (event_id, hip_id, start_year, start_month, start_day, end_year, end_month, end_day,
                                source, description, severity, countries, regions, name, source_id, event_type, glide,
                                alert_score, intensity, intensity_unit, intensity_text, iso3, lon, lat, episode, url, data,
                                footprint_status, created, updated)
        SELECT e.event_id, e.hip_id,
               extract(year FROM s), extract(month FROM s), extract(day FROM s),
               extract(year FROM t), extract(month FROM t), extract(day FROM t),
               e.source, e.description,
               CASE lower(e.alert_level) WHEN 'green' THEN 'yellow' WHEN 'orange' THEN 'orange' WHEN 'red' THEN 'red' END,
               e.countries, e.regions, e.name, e.source_id, e.event_type, e.glide,
               e.alert_score, e.severity, e.severity_unit, e.severity_text, e.iso3, e.lon, e.lat, e.episode, e.url, e.data,
               e.footprint_status, e.imported, e.updated
        FROM dmg.events e
        CROSS JOIN LATERAL (SELECT (coalesce(e.date_from, e.imported) AT TIME ZONE 'UTC')::date AS s) a
        CROSS JOIN LATERAL (SELECT greatest((e.date_to AT TIME ZONE 'UTC')::date, a.s) AS t) b
        WHERE e.hip_id IS NOT NULL
        ON CONFLICT (event_id) DO NOTHING;

        INSERT INTO haz.event_records SELECT * FROM dmg.event_records ON CONFLICT DO NOTHING;

        INSERT INTO hfp.footprints (event_id, geom, source)
        SELECT DISTINCT ON (d.extid) d.extid, d.geom, coalesce(l.source, 'GDACS')
        FROM geo.layer_data d JOIN geo.layers l ON l.lay_id = d.lay_id
        WHERE l.laytype_id = 'hazevents' AND d.geom IS NOT NULL
          AND EXISTS (SELECT 1 FROM haz.events e WHERE e.event_id = d.extid)
        ORDER BY d.extid, d.guuid
        ON CONFLICT (event_id) DO NOTHING;

        DROP TABLE dmg.event_records;
        DROP TABLE dmg.events;
    END IF;
    -- ref.ref_items / ref_series reference geo.layer_data without an index on geogra_id: each deleted
    -- unit would scan them (millions of rows), so they get one for the delete only.
    IF EXISTS (SELECT 1 FROM geo.layers WHERE laytype_id = 'hazevents') THEN
        CREATE INDEX haz026_ref_items_tmp ON ref.ref_items (geogra_id);
        CREATE INDEX haz026_ref_series_tmp ON ref.ref_series (geogra_id);
        DELETE FROM geo.layer_data WHERE lay_id IN (SELECT lay_id FROM geo.layers WHERE laytype_id = 'hazevents');
        DELETE FROM geo.layers WHERE laytype_id = 'hazevents';
        DROP INDEX ref.haz026_ref_items_tmp;
        DROP INDEX ref.haz026_ref_series_tmp;
    END IF;
END $$;

-- Role dix_haz and its grants (as migration 019: skipped with a notice where not allowed).
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dix_haz') THEN
        CREATE ROLE dix_haz NOLOGIN;
    END IF;
EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'role dix_haz not created (no CREATEROLE): create it as postgres and grant it by hand';
END $$;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dix_haz') THEN
        GRANT USAGE, CREATE ON SCHEMA haz, hfp TO dix_haz;
        GRANT ALL ON ALL TABLES IN SCHEMA haz, hfp TO dix_haz;
        ALTER DEFAULT PRIVILEGES IN SCHEMA haz GRANT ALL ON TABLES TO dix_haz;
        ALTER DEFAULT PRIVILEGES IN SCHEMA hfp GRANT ALL ON TABLES TO dix_haz;
        -- HIP names and regions are plain lookups
        GRANT USAGE ON SCHEMA dmg, geo TO dix_haz;
        GRANT SELECT ON dmg.groups, dmg.translation, geo.region TO dix_haz;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rpt_reader') THEN
        GRANT USAGE ON SCHEMA haz, hfp TO rpt_reader;
        GRANT SELECT ON ALL TABLES IN SCHEMA haz, hfp TO rpt_reader;
    END IF;
EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'hazards grants skipped (not allowed): %', SQLERRM;
END $$;
