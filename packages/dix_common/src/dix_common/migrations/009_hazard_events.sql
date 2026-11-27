-- Copyright OSSO Foundation 2026. Designed by Mario Yandar
-- Description: dix migration 009 - hazardous events (Damages). One row per
-- event from an external source (GDACS first: earthquakes, tropical
-- cyclones, floods, volcanoes, droughts, wildfires) with its HIP, dates,
-- alert, severity and the DIX regions it touched; events are not a
-- taxonomy, so they are kept out of dmg.groups. dmg.event_records links
-- events to disaster records (candidate links, reviewed) - filled later.
-- Footprints live in Geography (<REG>_haz layers, laytype hazevents).

CREATE TABLE IF NOT EXISTS dmg.events (
    event_id          varchar PRIMARY KEY,          -- '<source>:<type>:<source id>', e.g. gdacs:EQ:1358924
    source            varchar NOT NULL,             -- GDACS
    source_id         varchar NOT NULL,             -- the source's event id
    event_type        varchar NOT NULL,             -- source type code: EQ TC FL VO DR WF
    hip_id            varchar REFERENCES dmg.groups(id),
    name              text,
    description       text,
    glide             varchar,                      -- GLIDE number when the source gives one
    alert_level       varchar,                      -- Green / Orange / Red
    alert_score       real,
    severity          double precision,
    severity_unit     varchar,
    severity_text     text,
    date_from         timestamptz,
    date_to           timestamptz,
    iso3              varchar,                      -- main country of the event (as the source says)
    countries         varchar[] NOT NULL DEFAULT '{}',  -- ISO3 of every affected country
    regions           varchar[] NOT NULL DEFAULT '{}',  -- of those, the DIX regions (geo.region)
    lon               double precision,
    lat               double precision,
    episode           varchar,                      -- the source's latest episode
    url               text,                         -- the event's report page
    data              jsonb NOT NULL DEFAULT '{}',  -- the source record as received
    footprint_status  varchar,                      -- NULL (not fetched), done, none (no geometry), error
    imported          timestamptz NOT NULL DEFAULT now(),
    updated           timestamptz NOT NULL DEFAULT now(),
    UNIQUE (source, event_type, source_id)
);
CREATE INDEX IF NOT EXISTS events_hip_idx ON dmg.events (hip_id);
CREATE INDEX IF NOT EXISTS events_date_idx ON dmg.events (date_from);
CREATE INDEX IF NOT EXISTS events_regions_idx ON dmg.events USING gin (regions);

-- Event <-> record links: candidates found by hazard, date window and footprint, then reviewed.
CREATE TABLE IF NOT EXISTS dmg.event_records (
    event_id    varchar NOT NULL REFERENCES dmg.events(event_id) ON DELETE CASCADE,
    record_id   varchar NOT NULL REFERENCES dmg.records(rec_uuid) ON DELETE CASCADE,
    method      varchar NOT NULL,                  -- how the link was found (e.g. type+date+footprint)
    score       real,
    status      varchar NOT NULL DEFAULT 'candidate',  -- candidate / accepted / rejected
    reviewer    varchar,
    created     timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (event_id, record_id)
);
CREATE INDEX IF NOT EXISTS event_records_record_idx ON dmg.event_records (record_id);

GRANT ALL ON dmg.events, dmg.event_records TO dix_dmg;
GRANT SELECT ON dmg.events, dmg.event_records TO rpt_reader;
