-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
-- Description: dix clean database structure (no data) - schemas geo, ref,
-- dmg, rpt, dsm, etl and sys exactly as migrations 001-022 leave them, without the
-- DIX_4 compatibility views in `public` and without region-specific views.
-- Load into an EMPTY database (PostGIS required; pgvector not needed - the
-- Reports retrieval index rpt.rp_embeddings stores real[] embeddings, migration 005):
--   createdb -U postgres my-dix
--   psql -U postgres -d my-dix -v ON_ERROR_STOP=1 -f db/dix_schema.sql
-- Generated from a migrated database with pg_dump --schema-only; migrations
-- are recorded as applied, so `dix-migrate` continues from 023 onwards.
-- Documented in docs/DATABASE.md.

-- ------------------------------------------------------ extensions, roles
CREATE EXTENSION IF NOT EXISTS postgis;

DO $$
DECLARE r text;
BEGIN
    FOREACH r IN ARRAY ARRAY['dix_service', 'dix_geo', 'dix_ref', 'dix_dmg', 'dix_rpt', 'dix_dsm', 'rpt_reader', 'dix_etl'] LOOP
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
            EXECUTE format('CREATE ROLE %I NOLOGIN', r);
        END IF;
    END LOOP;
END $$;
GRANT dix_service TO dix_geo, dix_ref, dix_dmg, dix_rpt, dix_dsm;
GRANT rpt_reader TO dix_rpt;
GRANT dix_dmg TO dix_etl;

-- ---------------------------------------------------------- structure
--
-- PostgreSQL database dump
--

-- Dumped from database version 16.4
-- Dumped by pg_dump version 16.4

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: dmg; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA dmg;


--
-- Name: SCHEMA dmg; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON SCHEMA dmg IS 'dix Damages service: records, impacts, HIPs catalogue';


--
-- Name: dsm; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA dsm;


--
-- Name: SCHEMA dsm; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON SCHEMA dsm IS 'dix Dasymetric service: H3 hexagon grids from land cover and the layers that spread values over them';


--
-- Name: etl; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA etl;


--
-- Name: SCHEMA etl; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON SCHEMA etl IS 'dix ETL state (dix-etl only): regions, DELTA ids, runs, transfer log, translation cache, place-code aliases';


--
-- Name: geo; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA geo;


--
-- Name: SCHEMA geo; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON SCHEMA geo IS 'dix Geography service: regions, layers, admin hierarchy (guuid prefix tree)';


--
-- Name: ref; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA ref;


--
-- Name: SCHEMA ref; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON SCHEMA ref IS 'dix Reference service: reference datasets and values per geography and year';


--
-- Name: rpt; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA rpt;


--
-- Name: SCHEMA rpt; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON SCHEMA rpt IS 'dix Reports service: reports, formulas, calculators, analytics, AI runs';


--
-- Name: sys; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA sys;


--
-- Name: SCHEMA sys; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON SCHEMA sys IS 'dix shared system tables: migrations, API keys';


--
-- Name: eff_type; Type: TYPE; Schema: dmg; Owner: -
--

CREATE TYPE dmg.eff_type AS ENUM (
    'deaths',
    'missing',
    'injured',
    'indirectaffected',
    'directaffected',
    'evacuated',
    'relocated',
    'otherhuman',
    'displaced'
);


--
-- Name: rec_status; Type: TYPE; Schema: dmg; Owner: -
--

CREATE TYPE dmg.rec_status AS ENUM (
    'published',
    'draft',
    'revision'
);


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: assets; Type: TABLE; Schema: dmg; Owner: -
--

CREATE TABLE dmg.assets (
    id character varying NOT NULL,
    name character varying NOT NULL,
    description text,
    sector_id character varying,
    parent_id character varying,
    codeqt_tot character varying,
    codeqt_dst character varying,
    codeqt_dmg character varying,
    codeqt_eco character varying,
    measure character varying,
    extid character varying,
    code character varying,
    kind character varying DEFAULT 'asset'::character varying NOT NULL,
    CONSTRAINT assets_kind_check CHECK (((kind)::text = ANY (ARRAY[('asset'::character varying)::text, ('metadata'::character varying)::text, ('money'::character varying)::text, ('indicator'::character varying)::text, ('people'::character varying)::text, ('relief'::character varying)::text, ('response'::character varying)::text])))
);


--
-- Name: TABLE assets; Type: COMMENT; Schema: dmg; Owner: -
--

COMMENT ON TABLE dmg.assets IS 'Master list of damages, losses and diruptions: human losses or assets';


--
-- Name: catalogue; Type: TABLE; Schema: dmg; Owner: -
--

CREATE TABLE dmg.catalogue (
    id character varying NOT NULL,
    name character varying,
    description text,
    source character varying,
    owner character varying
);


--
-- Name: TABLE catalogue; Type: COMMENT; Schema: dmg; Owner: -
--

COMMENT ON TABLE dmg.catalogue IS 'Distinct kind of catalogues: Hazards Information Profiles (HIPS) or Disaster classifications';


--
-- Name: damages; Type: TABLE; Schema: dmg; Owner: -
--

CREATE TABLE dmg.damages (
    record_id character varying NOT NULL,
    asset_id character varying NOT NULL,
    total real,
    destroyed real,
    damaged real,
    economic real,
    extid character varying
);


--
-- Name: TABLE damages; Type: COMMENT; Schema: dmg; Owner: -
--

COMMENT ON TABLE dmg.damages IS 'number of physical damage, destruction or loss (material or human) also economic value reported';


--
-- Name: disruptions; Type: TABLE; Schema: dmg; Owner: -
--

CREATE TABLE dmg.disruptions (
    record_id character varying NOT NULL,
    sector_id character varying NOT NULL,
    disruptnum integer,
    extid character varying
);


--
-- Name: TABLE disruptions; Type: COMMENT; Schema: dmg; Owner: -
--

COMMENT ON TABLE dmg.disruptions IS 'number of disruptions';


--
-- Name: event_records; Type: TABLE; Schema: dmg; Owner: -
--

CREATE TABLE dmg.event_records (
    event_id character varying NOT NULL,
    record_id character varying NOT NULL,
    method character varying NOT NULL,
    score real,
    status character varying DEFAULT 'candidate'::character varying NOT NULL,
    reviewer character varying,
    created timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: events; Type: TABLE; Schema: dmg; Owner: -
--

CREATE TABLE dmg.events (
    event_id character varying NOT NULL,
    source character varying NOT NULL,
    source_id character varying NOT NULL,
    event_type character varying NOT NULL,
    hip_id character varying,
    name text,
    description text,
    glide character varying,
    alert_level character varying,
    alert_score real,
    severity double precision,
    severity_unit character varying,
    severity_text text,
    date_from timestamp with time zone,
    date_to timestamp with time zone,
    iso3 character varying,
    countries character varying[] DEFAULT '{}'::character varying[] NOT NULL,
    regions character varying[] DEFAULT '{}'::character varying[] NOT NULL,
    lon double precision,
    lat double precision,
    episode character varying,
    url text,
    data jsonb DEFAULT '{}'::jsonb NOT NULL,
    footprint_status character varying,
    imported timestamp with time zone DEFAULT now() NOT NULL,
    updated timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: georecord; Type: TABLE; Schema: dmg; Owner: -
--

CREATE TABLE dmg.georecord (
    record_id character varying NOT NULL,
    geogra_id character varying NOT NULL,
    location text
);


--
-- Name: groups; Type: TABLE; Schema: dmg; Owner: -
--

CREATE TABLE dmg.groups (
    cat_id character varying NOT NULL,
    id character varying NOT NULL,
    code character varying,
    name character varying,
    fullname character varying,
    description text,
    parent_id character varying,
    level integer,
    join_rules character varying,
    reference character varying,
    extid character varying,
    keywords text
);


--
-- Name: TABLE groups; Type: COMMENT; Schema: dmg; Owner: -
--

COMMENT ON TABLE dmg.groups IS 'grouping items. Linked to Catalogues';


--
-- Name: groups_edges; Type: TABLE; Schema: dmg; Owner: -
--

CREATE TABLE dmg.groups_edges (
    gre_id character varying NOT NULL,
    source character varying,
    target character varying,
    weight integer
);


--
-- Name: TABLE groups_edges; Type: COMMENT; Schema: dmg; Owner: -
--

COMMENT ON TABLE dmg.groups_edges IS 'Groups graph';


--
-- Name: groupsrecord; Type: TABLE; Schema: dmg; Owner: -
--

CREATE TABLE dmg.groupsrecord (
    record_id character varying NOT NULL,
    grp_id character varying NOT NULL,
    grp_info text
);


--
-- Name: human; Type: TABLE; Schema: dmg; Owner: -
--

CREATE TABLE dmg.human (
    record_id character varying NOT NULL,
    humaneff_id character varying NOT NULL,
    value integer,
    withaffect boolean
);


--
-- Name: humaneff; Type: TABLE; Schema: dmg; Owner: -
--

CREATE TABLE dmg.humaneff (
    id character varying NOT NULL,
    description text,
    type dmg.eff_type,
    codeqt character varying,
    codeql character varying,
    name character varying
);


--
-- Name: layer_group; Type: TABLE; Schema: dmg; Owner: -
--

CREATE TABLE dmg.layer_group (
    grp_id character varying NOT NULL,
    geo_id character varying NOT NULL,
    "desc" text
);


--
-- Name: TABLE layer_group; Type: COMMENT; Schema: dmg; Owner: -
--

COMMENT ON TABLE dmg.layer_group IS 'Geography items aggrupation';


--
-- Name: records; Type: TABLE; Schema: dmg; Owner: -
--

CREATE TABLE dmg.records (
    rec_uuid character varying NOT NULL,
    reg_id character varying NOT NULL,
    serial character varying NOT NULL,
    year integer NOT NULL,
    month integer,
    day integer,
    sources text,
    card_usereff text,
    status dmg.rec_status,
    created timestamp without time zone,
    updated timestamp without time zone,
    eff_econusd real,
    eff_econlcu real,
    eff_other text,
    eff_withother boolean,
    card_version character varying NOT NULL,
    duration integer,
    extid character varying,
    card_userdate character varying,
    comments text
);


--
-- Name: TABLE records; Type: COMMENT; Schema: dmg; Owner: -
--

COMMENT ON TABLE dmg.records IS ':: Disasters Records';


--
-- Name: record_dsi; Type: MATERIALIZED VIEW; Schema: dmg; Owner: -
--

CREATE MATERIALIZED VIEW dmg.record_dsi AS
 WITH d AS (
         SELECT d_1.record_id,
            sum(d_1.damaged) FILTER (WHERE ((a.sector_id)::text = '0101'::text)) AS affected_crop_area,
            sum(d_1.destroyed) FILTER (WHERE ((a.sector_id)::text = '0101'::text)) AS crop_failure_area,
            sum(d_1.destroyed) FILTER (WHERE ((a.sector_id)::text = '0203'::text)) AS collapsed_houses,
            sum(d_1.damaged) FILTER (WHERE ((a.sector_id)::text = '0203'::text)) AS damaged_houses
           FROM (dmg.damages d_1
             JOIN dmg.assets a ON (((a.id)::text = (d_1.asset_id)::text)))
          WHERE (((a.sector_id)::text = ANY ((ARRAY['0101'::character varying, '0203'::character varying])::text[])) AND ((d_1.total > (0)::double precision) OR (d_1.damaged > (0)::double precision) OR (d_1.destroyed > (0)::double precision)))
          GROUP BY d_1.record_id
        ), h AS (
         SELECT hm.record_id,
            sum(hm.value) FILTER (WHERE ((hm.humaneff_id)::text = 'b4_tot'::text)) AS affected_population,
            sum(hm.value) FILTER (WHERE ((hm.humaneff_id)::text = ANY ((ARRAY['a2a_tot'::character varying, 'a3a_tot'::character varying])::text[]))) AS mortality_missing
           FROM dmg.human hm
          WHERE ((hm.value > 0) AND ((hm.humaneff_id)::text = ANY ((ARRAY['b4_tot'::character varying, 'a2a_tot'::character varying, 'a3a_tot'::character varying])::text[])))
          GROUP BY hm.record_id
        )
 SELECT r.rec_uuid AS record_id,
    COALESCE(h.affected_population, (0)::bigint) AS affected_population,
    COALESCE(h.mortality_missing, (0)::bigint) AS mortality_missing,
    COALESCE(d.affected_crop_area, (0)::real) AS affected_crop_area,
    COALESCE(d.crop_failure_area, (0)::real) AS crop_failure_area,
    COALESCE(d.collapsed_houses, (0)::real) AS collapsed_houses,
    COALESCE(d.damaged_houses, (0)::real) AS damaged_houses
   FROM ((dmg.records r
     LEFT JOIN d ON (((d.record_id)::text = (r.rec_uuid)::text)))
     LEFT JOIN h ON (((h.record_id)::text = (r.rec_uuid)::text)))
  WHERE ((d.record_id IS NOT NULL) OR (h.record_id IS NOT NULL))
  WITH NO DATA;


--
-- Name: MATERIALIZED VIEW record_dsi; Type: COMMENT; Schema: dmg; Owner: -
--

COMMENT ON MATERIALIZED VIEW dmg.record_dsi IS 'Disaster Severity Index indicators per record (crops 0101, housing 0203, b4_tot, a2a_tot + a3a_tot); REFRESH MATERIALIZED VIEW CONCURRENTLY after imports, with dmg.record_impacts';


--
-- Name: record_impacts; Type: MATERIALIZED VIEW; Schema: dmg; Owner: -
--

CREATE MATERIALIZED VIEW dmg.record_impacts AS
 WITH h AS (
         SELECT x.rec_uuid AS record_id,
            sum(x.value) FILTER (WHERE (he.type = 'deaths'::dmg.eff_type)) AS deaths,
            sum(x.value) FILTER (WHERE (he.type = 'missing'::dmg.eff_type)) AS missing,
            sum(x.value) FILTER (WHERE (he.type = 'injured'::dmg.eff_type)) AS injured,
            sum(x.value) FILTER (WHERE (he.type = 'directaffected'::dmg.eff_type)) AS directaffected,
            sum(x.value) FILTER (WHERE (he.type = 'indirectaffected'::dmg.eff_type)) AS indirectaffected,
            sum(x.value) FILTER (WHERE (he.type = 'evacuated'::dmg.eff_type)) AS evacuated,
            sum(x.value) FILTER (WHERE (he.type = 'relocated'::dmg.eff_type)) AS relocated,
            sum(x.value) FILTER (WHERE (he.type = 'displaced'::dmg.eff_type)) AS displaced,
            sum(x.value) FILTER (WHERE (he.type = 'otherhuman'::dmg.eff_type)) AS otherhuman
           FROM (( WITH p AS (
                         SELECT s.rec_uuid,
                            s.event_date,
                            jsonb_object_agg(s.humaneff_id, s.value) AS j
                           FROM ( SELECT hm.record_id AS rec_uuid,
                                    NULL::date AS event_date,
                                    hm.humaneff_id,
                                    hm.value
                                   FROM dmg.human hm
                                  WHERE ((hm.value > 0) AND ((hm.humaneff_id)::text !~~ '%=%'::text))) s
                          GROUP BY s.rec_uuid, s.event_date
                        ), v AS (
                         SELECT p.rec_uuid,
                            p.event_date,
                            p.j,
                                CASE
                                    WHEN ((COALESCE(((p.j ->> 'b4_tot'::text))::numeric, (0)::numeric) + COALESCE(((p.j ->> 'b5_tot'::text))::numeric, (0)::numeric)) > (0)::numeric) THEN (GREATEST(((COALESCE(((p.j ->> 'b4_tot'::text))::numeric, (0)::numeric) + COALESCE(((p.j ->> 'b5_tot'::text))::numeric, (0)::numeric)) - COALESCE(((p.j ->> 'victims'::text))::numeric, (0)::numeric)), (0)::numeric) / (COALESCE(((p.j ->> 'b4_tot'::text))::numeric, (0)::numeric) + COALESCE(((p.j ->> 'b5_tot'::text))::numeric, (0)::numeric)))
                                    ELSE (0)::numeric
                                END AS direct_excess
                           FROM p
                        )
                 SELECT v.rec_uuid,
                    v.event_date,
                    e.id AS humaneff_id,
                        CASE e.id
                            WHEN 'a2a_tot'::text THEN GREATEST(COALESCE(((v.j ->> 'a2a_tot'::text))::numeric, (0)::numeric), (COALESCE(((v.j ->> 'a2a_male'::text))::numeric, (0)::numeric) + COALESCE(((v.j ->> 'a2a_female'::text))::numeric, (0)::numeric)), ((COALESCE(((v.j ->> 'a2a_children'::text))::numeric, (0)::numeric) + COALESCE(((v.j ->> 'a2a_adults'::text))::numeric, (0)::numeric)) + COALESCE(((v.j ->> 'a2a_elder'::text))::numeric, (0)::numeric)))
                            WHEN 'a3a_tot'::text THEN GREATEST(COALESCE(((v.j ->> 'a3a_tot'::text))::numeric, (0)::numeric), (COALESCE(((v.j ->> 'a3a_male'::text))::numeric, (0)::numeric) + COALESCE(((v.j ->> 'a3a_female'::text))::numeric, (0)::numeric)), ((COALESCE(((v.j ->> 'a3a_children'::text))::numeric, (0)::numeric) + COALESCE(((v.j ->> 'a3a_adults'::text))::numeric, (0)::numeric)) + COALESCE(((v.j ->> 'a3a_elder'::text))::numeric, (0)::numeric)))
                            WHEN 'b2_tot'::text THEN GREATEST(COALESCE(((v.j ->> 'b2_tot'::text))::numeric, (0)::numeric), (COALESCE(((v.j ->> 'b2_male'::text))::numeric, (0)::numeric) + COALESCE(((v.j ->> 'b2_female'::text))::numeric, (0)::numeric)), ((COALESCE(((v.j ->> 'b2_children'::text))::numeric, (0)::numeric) + COALESCE(((v.j ->> 'b2_adults'::text))::numeric, (0)::numeric)) + COALESCE(((v.j ->> 'b2_elder'::text))::numeric, (0)::numeric)))
                            WHEN 'b4_tot'::text THEN (COALESCE(((v.j ->> 'b4_tot'::text))::numeric, (0)::numeric) * v.direct_excess)
                            WHEN 'b5_tot'::text THEN (COALESCE(((v.j ->> 'b5_tot'::text))::numeric, (0)::numeric) * v.direct_excess)
                            WHEN 'b3_tot'::text THEN GREATEST((COALESCE(((v.j ->> 'b3_tot'::text))::numeric, (0)::numeric) - COALESCE(((v.j ->> 'indaffected'::text))::numeric, (0)::numeric)), (0)::numeric)
                            ELSE ((v.j ->> (e.id)::text))::numeric
                        END AS value
                   FROM (v
                     JOIN dmg.humaneff e ON (((e.id)::text !~ '_(adults|children|disabled|elder|female|male|poor)$|='::text)))
                  WHERE ((v.j ? (e.id)::text) OR ((e.id)::text = ANY (ARRAY[('a2a_tot'::character varying)::text, ('a3a_tot'::character varying)::text, ('b2_tot'::character varying)::text])))) x
             JOIN dmg.humaneff he ON (((he.id)::text = (x.humaneff_id)::text)))
          WHERE (x.value > (0)::numeric)
          GROUP BY x.rec_uuid
        ), d AS (
         SELECT dm.record_id,
            sum(dm.destroyed) FILTER (WHERE (dm.destroyed > (0)::double precision)) AS assets_destroyed,
            sum(dm.damaged) FILTER (WHERE (dm.damaged > (0)::double precision)) AS assets_damaged,
            sum(dm.economic) FILTER (WHERE (dm.economic > (0)::double precision)) AS economic_assets
           FROM (dmg.damages dm
             JOIN dmg.assets a ON ((((a.id)::text = (dm.asset_id)::text) AND ((a.kind)::text = 'asset'::text))))
          GROUP BY dm.record_id
        )
 SELECT r.rec_uuid AS record_id,
    COALESCE(h.deaths, (0)::numeric) AS deaths,
    COALESCE(h.missing, (0)::numeric) AS missing,
    COALESCE(h.injured, (0)::numeric) AS injured,
    COALESCE(h.directaffected, (0)::numeric) AS directaffected,
    COALESCE(h.indirectaffected, (0)::numeric) AS indirectaffected,
    COALESCE(h.evacuated, (0)::numeric) AS evacuated,
    COALESCE(h.relocated, (0)::numeric) AS relocated,
    COALESCE(h.displaced, (0)::numeric) AS displaced,
    COALESCE(h.otherhuman, (0)::numeric) AS otherhuman,
    COALESCE(d.assets_destroyed, (0)::real) AS assets_destroyed,
    COALESCE(d.assets_damaged, (0)::real) AS assets_damaged,
    COALESCE(d.economic_assets, (0)::real) AS economic_assets,
    COALESCE(r.eff_econusd, (0)::real) AS economic_usd
   FROM ((dmg.records r
     LEFT JOIN h ON (((h.record_id)::text = (r.rec_uuid)::text)))
     LEFT JOIN d ON (((d.record_id)::text = (r.rec_uuid)::text)))
  WITH NO DATA;


--
-- Name: MATERIALIZED VIEW record_impacts; Type: COMMENT; Schema: dmg; Owner: -
--

COMMENT ON MATERIALIZED VIEW dmg.record_impacts IS 'Headline impacts per record (standard human effects, no overlaps, totals at least their breakdowns - migration 012; physical assets only); REFRESH MATERIALIZED VIEW CONCURRENTLY after imports';


--
-- Name: regeffects; Type: TABLE; Schema: dmg; Owner: -
--

CREATE TABLE dmg.regeffects (
    reg_id character varying NOT NULL,
    humaneff_id character varying,
    sector_id character varying,
    asset_id character varying,
    extid character varying
);


--
-- Name: sectors; Type: TABLE; Schema: dmg; Owner: -
--

CREATE TABLE dmg.sectors (
    id character varying NOT NULL,
    name character varying NOT NULL,
    description text,
    parent_id character varying,
    codeql character varying,
    extid character varying
);


--
-- Name: TABLE sectors; Type: COMMENT; Schema: dmg; Owner: -
--

COMMENT ON TABLE dmg.sectors IS 'Economic sectors';


--
-- Name: sectrecord; Type: TABLE; Schema: dmg; Owner: -
--

CREATE TABLE dmg.sectrecord (
    record_id character varying NOT NULL,
    sector_id character varying NOT NULL,
    has_damage boolean,
    has_disruption boolean,
    extid character varying
);


--
-- Name: TABLE sectrecord; Type: COMMENT; Schema: dmg; Owner: -
--

COMMENT ON TABLE dmg.sectrecord IS 'Sector and Records relation';


--
-- Name: translation; Type: TABLE; Schema: dmg; Owner: -
--

CREATE TABLE dmg.translation (
    entity character varying NOT NULL,
    id character varying NOT NULL,
    lang character varying NOT NULL,
    name character varying NOT NULL,
    description text,
    CONSTRAINT translation_entity_check CHECK (((entity)::text = ANY ((ARRAY['sector'::character varying, 'asset'::character varying, 'hazard'::character varying])::text[]))),
    CONSTRAINT translation_lang_check CHECK (((lang)::text ~ '^[a-z]{2,3}(-[A-Za-z0-9]+)?$'::text))
);


--
-- Name: TABLE translation; Type: COMMENT; Schema: dmg; Owner: -
--

COMMENT ON TABLE dmg.translation IS 'Names of sectors, assets and hazards (HIPs) in other languages (?lang=xx on the Damages API; the stored name is the fallback)';


--
-- Name: grid_cells; Type: TABLE; Schema: dsm; Owner: -
--

CREATE TABLE dsm.grid_cells (
    grid_id character varying NOT NULL,
    h3 character varying(16) NOT NULL,
    geo_id character varying NOT NULL,
    area_ha real NOT NULL,
    class_ha real[] NOT NULL
);


--
-- Name: grids; Type: TABLE; Schema: dsm; Owner: -
--

CREATE TABLE dsm.grids (
    grid_id character varying NOT NULL,
    reg_id character varying NOT NULL,
    src_id character varying NOT NULL,
    h3_res smallint NOT NULL,
    cells integer,
    pieces integer,
    units integer,
    area_ha double precision,
    seconds real,
    built_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT grids_h3_res_check CHECK (((h3_res >= 0) AND (h3_res <= 15)))
);


--
-- Name: layers; Type: TABLE; Schema: dsm; Owner: -
--

CREATE TABLE dsm.layers (
    layer_id character varying NOT NULL,
    grid_id character varying NOT NULL,
    name character varying NOT NULL,
    description text,
    preset character varying,
    weights jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: sources; Type: TABLE; Schema: dsm; Owner: -
--

CREATE TABLE dsm.sources (
    src_id character varying NOT NULL,
    name character varying NOT NULL,
    path character varying NOT NULL,
    scheme character varying DEFAULT 'io-lulc'::character varying NOT NULL,
    year smallint,
    resolution_m real,
    bounds double precision[],
    notes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    date_from date,
    date_to date
);


--
-- Name: COLUMN sources.date_from; Type: COMMENT; Schema: dsm; Owner: -
--

COMMENT ON COLUMN dsm.sources.date_from IS 'first day the data covers (NULL: the whole year)';


--
-- Name: COLUMN sources.date_to; Type: COMMENT; Schema: dsm; Owner: -
--

COMMENT ON COLUMN dsm.sources.date_to IS 'last day the data covers (NULL: the whole year)';


--
-- Name: delta_ids; Type: TABLE; Schema: etl; Owner: -
--

CREATE TABLE etl.delta_ids (
    region_id character varying NOT NULL,
    kind character varying NOT NULL,
    local_id character varying NOT NULL,
    delta_id character varying NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: geo_aliases; Type: TABLE; Schema: etl; Owner: -
--

CREATE TABLE etl.geo_aliases (
    region_id character varying NOT NULL,
    level integer NOT NULL,
    code character varying NOT NULL,
    geo_id character varying NOT NULL,
    note text,
    CONSTRAINT geo_aliases_level_check CHECK (((level >= 1) AND (level <= 6)))
);


--
-- Name: TABLE geo_aliases; Type: COMMENT; Schema: etl; Owner: -
--

COMMENT ON TABLE etl.geo_aliases IS 'DesInventar place codes merged into another unit: datacards resolve to geo_id, geography imports skip the code';


--
-- Name: regions; Type: TABLE; Schema: etl; Owner: -
--

CREATE TABLE etl.regions (
    region_id character varying NOT NULL,
    source character varying DEFAULT 'DI.net'::character varying NOT NULL,
    di_country character varying,
    delta_url character varying,
    delta_key character varying,
    enabled boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: runs; Type: TABLE; Schema: etl; Owner: -
--

CREATE TABLE etl.runs (
    run_id uuid DEFAULT gen_random_uuid() NOT NULL,
    region_id character varying NOT NULL,
    command character varying NOT NULL,
    status character varying DEFAULT 'running'::character varying NOT NULL,
    stats jsonb DEFAULT '{}'::jsonb NOT NULL,
    report text,
    error text,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone,
    CONSTRAINT runs_status_check CHECK (((status)::text = ANY (ARRAY[('running'::character varying)::text, ('done'::character varying)::text, ('failed'::character varying)::text])))
);


--
-- Name: transfer_log; Type: TABLE; Schema: etl; Owner: -
--

CREATE TABLE etl.transfer_log (
    log_id bigint NOT NULL,
    run_id uuid,
    region_id character varying NOT NULL,
    record_id character varying,
    log text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: transfer_log_log_id_seq; Type: SEQUENCE; Schema: etl; Owner: -
--

CREATE SEQUENCE etl.transfer_log_log_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: transfer_log_log_id_seq; Type: SEQUENCE OWNED BY; Schema: etl; Owner: -
--

ALTER SEQUENCE etl.transfer_log_log_id_seq OWNED BY etl.transfer_log.log_id;


--
-- Name: translations; Type: TABLE; Schema: etl; Owner: -
--

CREATE TABLE etl.translations (
    src_text text NOT NULL,
    src_lang character varying NOT NULL,
    dest_lang character varying NOT NULL,
    translated text NOT NULL,
    service character varying,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: laydata_edges; Type: TABLE; Schema: geo; Owner: -
--

CREATE TABLE geo.laydata_edges (
    lde_id character varying NOT NULL,
    gsource character varying,
    gtarget character varying,
    graphtype character varying
);


--
-- Name: TABLE laydata_edges; Type: COMMENT; Schema: geo; Owner: -
--

COMMENT ON TABLE geo.laydata_edges IS 'graph for Geography items. graphtype: rivers, power lines, routes (layer_type)';


--
-- Name: layer_data; Type: TABLE; Schema: geo; Owner: -
--

CREATE TABLE geo.layer_data (
    guuid character varying DEFAULT gen_random_uuid() NOT NULL,
    lay_id character varying NOT NULL,
    gid character varying,
    label character varying,
    code character varying,
    name character varying,
    guuid_parent character varying,
    geom public.geometry(Geometry,4326),
    iso_code character varying,
    fullname character varying,
    extid character varying
);


--
-- Name: TABLE layer_data; Type: COMMENT; Schema: geo; Owner: -
--

COMMENT ON TABLE geo.layer_data IS 'postgis table: OSM DB';


--
-- Name: COLUMN layer_data.gid; Type: COMMENT; Schema: geo; Owner: -
--

COMMENT ON COLUMN geo.layer_data.gid IS 'Original ID';


--
-- Name: layer_type; Type: TABLE; Schema: geo; Owner: -
--

CREATE TABLE geo.layer_type (
    id character varying NOT NULL,
    laytype_name character varying,
    laytype_desc character varying,
    url character varying
);


--
-- Name: layers; Type: TABLE; Schema: geo; Owner: -
--

CREATE TABLE geo.layers (
    reg_id character varying NOT NULL,
    lay_id character varying NOT NULL,
    label character varying,
    name character varying,
    description text,
    source character varying,
    year_ini integer,
    year_end integer,
    laytype_id character varying
);


--
-- Name: TABLE layers; Type: COMMENT; Schema: geo; Owner: -
--

COMMENT ON TABLE geo.layers IS 'Like levels:: 0: Country, 1: Departamento, 2: municipio, 3: ... ';


--
-- Name: region; Type: TABLE; Schema: geo; Owner: -
--

CREATE TABLE geo.region (
    region_id character varying NOT NULL,
    name character varying NOT NULL,
    description text,
    lang character varying(2),
    sources character varying,
    export_url character varying,
    export_apikey character varying,
    region_rules text,
    created timestamp without time zone,
    updated timestamp without time zone,
    tags text
);


--
-- Name: TABLE region; Type: COMMENT; Schema: geo; Owner: -
--

COMMENT ON TABLE geo.region IS 'Master List of Regions or Countries';


--
-- Name: COLUMN region.region_rules; Type: COMMENT; Schema: geo; Owner: -
--

COMMENT ON COLUMN geo.region.region_rules IS 'Native admin structure: lev0- code, lev1- code, etc';


--
-- Name: ref_items; Type: TABLE; Schema: ref; Owner: -
--

CREATE TABLE ref.ref_items (
    refit_id character varying NOT NULL,
    ref_id character varying NOT NULL,
    geogra_id character varying NOT NULL,
    year_ini integer,
    year_end integer,
    months character varying,
    value double precision,
    categories json
);


--
-- Name: TABLE ref_items; Type: COMMENT; Schema: ref; Owner: -
--

COMMENT ON TABLE ref.ref_items IS 'Reference system - Items';


--
-- Name: ref_regions; Type: TABLE; Schema: ref; Owner: -
--

CREATE TABLE ref.ref_regions (
    ref_id character varying NOT NULL,
    region_id character varying NOT NULL
);


--
-- Name: TABLE ref_regions; Type: COMMENT; Schema: ref; Owner: -
--

COMMENT ON TABLE ref.ref_regions IS 'Regions a reference applies to; no rows = available to every region (replaces reference.regions free text)';


--
-- Name: ref_series; Type: TABLE; Schema: ref; Owner: -
--

CREATE TABLE ref.ref_series (
    ref_id character varying NOT NULL,
    geogra_id character varying NOT NULL,
    date_ini date NOT NULL,
    days smallint NOT NULL,
    value real,
    CONSTRAINT ref_series_days_check CHECK ((days > 0))
);


--
-- Name: TABLE ref_series; Type: COMMENT; Schema: ref; Owner: -
--

COMMENT ON TABLE ref.ref_series IS 'Reference system - values per admin unit and sub-yearly period (date_ini, days)';


--
-- Name: reference; Type: TABLE; Schema: ref; Owner: -
--

CREATE TABLE ref.reference (
    ref_id character varying NOT NULL,
    name character varying NOT NULL,
    description text,
    reftype character varying,
    citation character varying,
    ext_reference json,
    status character varying,
    metric character varying,
    aggre_function character varying,
    disagg_function character varying,
    update_frequency character varying,
    options json,
    parent_id character varying,
    regions character varying
);


--
-- Name: TABLE reference; Type: COMMENT; Schema: ref; Owner: -
--

COMMENT ON TABLE ref.reference IS 'Reference system - Library of references';


--
-- Name: COLUMN reference.ext_reference; Type: COMMENT; Schema: ref; Owner: -
--

COMMENT ON COLUMN ref.reference.ext_reference IS 'Connection mode to external references: include users, keys, urls, etc. Useful to keep update datasets';


--
-- Name: COLUMN reference.options; Type: COMMENT; Schema: ref; Owner: -
--

COMMENT ON COLUMN ref.reference.options IS 'options to show the relations to: Sector, Assets, Human effects or economic damages.';


--
-- Name: translation; Type: TABLE; Schema: ref; Owner: -
--

CREATE TABLE ref.translation (
    ref_id character varying NOT NULL,
    lang character varying NOT NULL,
    name character varying NOT NULL,
    description text,
    CONSTRAINT translation_lang_check CHECK (((lang)::text ~ '^[a-z]{2,3}(-[A-Za-z0-9]+)?$'::text))
);


--
-- Name: TABLE translation; Type: COMMENT; Schema: ref; Owner: -
--

COMMENT ON TABLE ref.translation IS 'Names of references in other languages (?lang=xx on the Reference API; the stored name is the fallback)';


--
-- Name: reports; Type: TABLE; Schema: rpt; Owner: -
--

CREATE TABLE rpt.reports (
    rep_id character varying NOT NULL,
    title character varying NOT NULL,
    author character varying NOT NULL,
    summary text,
    status character varying,
    created time without time zone,
    updated timestamp without time zone,
    report_type character varying,
    options json,
    regions character varying
);


--
-- Name: TABLE reports; Type: COMMENT; Schema: rpt; Owner: -
--

COMMENT ON TABLE rpt.reports IS 'Reports are the core of the analytics. Reports are structured by sections associating queries, results, scenarios and citations.';


--
-- Name: COLUMN reports.report_type; Type: COMMENT; Schema: rpt; Owner: -
--

COMMENT ON COLUMN rpt.reports.report_type IS 'plain, json, infographic';


--
-- Name: COLUMN reports.options; Type: COMMENT; Schema: rpt; Owner: -
--

COMMENT ON COLUMN rpt.reports.options IS 'to share report
to run automatic generation: set periodicity
';


--
-- Name: rp_ai_runs; Type: TABLE; Schema: rpt; Owner: -
--

CREATE TABLE rpt.rp_ai_runs (
    run_id uuid DEFAULT gen_random_uuid() NOT NULL,
    task character varying NOT NULL,
    provider character varying NOT NULL,
    model character varying NOT NULL,
    prompt text,
    tools_called jsonb DEFAULT '[]'::jsonb NOT NULL,
    inputs jsonb DEFAULT '{}'::jsonb NOT NULL,
    output text,
    rep_id character varying,
    sct_id character varying,
    status character varying DEFAULT 'draft'::character varying NOT NULL,
    reviewer character varying,
    tokens_in integer,
    tokens_out integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT rp_ai_runs_provider_check CHECK (((provider)::text = ANY (ARRAY[('anthropic'::character varying)::text, ('openai'::character varying)::text, ('ollama'::character varying)::text]))),
    CONSTRAINT rp_ai_runs_status_check CHECK (((status)::text = ANY (ARRAY[('draft'::character varying)::text, ('accepted'::character varying)::text, ('rejected'::character varying)::text])))
);


--
-- Name: rp_analysis_runs; Type: TABLE; Schema: rpt; Owner: -
--

CREATE TABLE rpt.rp_analysis_runs (
    run_id uuid DEFAULT gen_random_uuid() NOT NULL,
    method character varying NOT NULL,
    params jsonb DEFAULT '{}'::jsonb NOT NULL,
    inputs jsonb DEFAULT '{}'::jsonb NOT NULL,
    code_version character varying,
    status character varying DEFAULT 'queued'::character varying NOT NULL,
    outputs jsonb,
    error text,
    requested_by character varying,
    rep_id character varying,
    started_at timestamp with time zone,
    finished_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT rp_analysis_runs_status_check CHECK (((status)::text = ANY (ARRAY[('queued'::character varying)::text, ('running'::character varying)::text, ('done'::character varying)::text, ('failed'::character varying)::text])))
);


--
-- Name: rp_calculators; Type: TABLE; Schema: rpt; Owner: -
--

CREATE TABLE rpt.rp_calculators (
    calc_id character varying NOT NULL,
    name character varying NOT NULL,
    description text,
    inputs jsonb DEFAULT '[]'::jsonb NOT NULL,
    steps jsonb DEFAULT '[]'::jsonb NOT NULL,
    outputs jsonb DEFAULT '[]'::jsonb NOT NULL,
    disclaimer text,
    author character varying,
    citation character varying,
    status character varying DEFAULT 'draft'::character varying NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT rp_calculators_status_check CHECK (((status)::text = ANY (ARRAY[('draft'::character varying)::text, ('published'::character varying)::text, ('archived'::character varying)::text])))
);


--
-- Name: TABLE rp_calculators; Type: COMMENT; Schema: rpt; Owner: -
--

COMMENT ON TABLE rpt.rp_calculators IS 'Calculators: typed inputs wrapping one or more rp_functions formulas';


--
-- Name: rp_embeddings; Type: TABLE; Schema: rpt; Owner: -
--

CREATE TABLE rpt.rp_embeddings (
    emb_id bigint NOT NULL,
    object_type character varying NOT NULL,
    object_id character varying NOT NULL,
    chunk_no integer DEFAULT 0 NOT NULL,
    content text NOT NULL,
    model character varying NOT NULL,
    embedding real[],
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    rep_id character varying,
    tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple'::regconfig, content)) STORED
);


--
-- Name: TABLE rp_embeddings; Type: COMMENT; Schema: rpt; Owner: -
--

COMMENT ON TABLE rpt.rp_embeddings IS 'Reports retrieval index: text chunks with an optional embedding (pgvector or real[]) and a full-text column';


--
-- Name: rp_embeddings_emb_id_seq; Type: SEQUENCE; Schema: rpt; Owner: -
--

CREATE SEQUENCE rpt.rp_embeddings_emb_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: rp_embeddings_emb_id_seq; Type: SEQUENCE OWNED BY; Schema: rpt; Owner: -
--

ALTER SEQUENCE rpt.rp_embeddings_emb_id_seq OWNED BY rpt.rp_embeddings.emb_id;


--
-- Name: rp_function_inputs; Type: TABLE; Schema: rpt; Owner: -
--

CREATE TABLE rpt.rp_function_inputs (
    funref_id character varying NOT NULL,
    fnc_id character varying NOT NULL,
    ref_id character varying
);


--
-- Name: TABLE rp_function_inputs; Type: COMMENT; Schema: rpt; Owner: -
--

COMMENT ON TABLE rpt.rp_function_inputs IS 'Reference system - Details of relation Refence to functions';


--
-- Name: rp_functions; Type: TABLE; Schema: rpt; Owner: -
--

CREATE TABLE rpt.rp_functions (
    fnc_id character varying NOT NULL,
    name character varying NOT NULL,
    description text,
    formula json NOT NULL,
    author character varying,
    citation character varying NOT NULL,
    disclaimer character varying
);


--
-- Name: TABLE rp_functions; Type: COMMENT; Schema: rpt; Owner: -
--

COMMENT ON TABLE rpt.rp_functions IS 'Reference system- Set of functions';


--
-- Name: rp_report_regions; Type: TABLE; Schema: rpt; Owner: -
--

CREATE TABLE rpt.rp_report_regions (
    rep_id character varying NOT NULL,
    region_id character varying NOT NULL
);


--
-- Name: TABLE rp_report_regions; Type: COMMENT; Schema: rpt; Owner: -
--

COMMENT ON TABLE rpt.rp_report_regions IS 'Regions a report applies to; no rows = every region (replaces reports.regions free text)';


--
-- Name: rp_source_cache; Type: TABLE; Schema: rpt; Owner: -
--

CREATE TABLE rpt.rp_source_cache (
    cache_id uuid DEFAULT gen_random_uuid() NOT NULL,
    src_id character varying NOT NULL,
    request_key text NOT NULL,
    content_type character varying,
    content jsonb,
    content_hash character varying NOT NULL,
    fetched_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone
);


--
-- Name: rp_sources; Type: TABLE; Schema: rpt; Owner: -
--

CREATE TABLE rpt.rp_sources (
    src_id character varying NOT NULL,
    name character varying NOT NULL,
    kind character varying NOT NULL,
    url character varying,
    auth_ref character varying,
    refresh interval,
    license text,
    citation text,
    status character varying DEFAULT 'active'::character varying NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT rp_sources_kind_check CHECK (((kind)::text = ANY (ARRAY[('rest'::character varying)::text, ('mcp'::character varying)::text, ('file'::character varying)::text, ('ogc'::character varying)::text]))),
    CONSTRAINT rp_sources_status_check CHECK (((status)::text = ANY (ARRAY[('active'::character varying)::text, ('disabled'::character varying)::text])))
);


--
-- Name: rpcitations; Type: TABLE; Schema: rpt; Owner: -
--

CREATE TABLE rpt.rpcitations (
    cit_id character varying NOT NULL,
    rep_id character varying,
    citation character varying NOT NULL,
    url character varying
);


--
-- Name: TABLE rpcitations; Type: COMMENT; Schema: rpt; Owner: -
--

COMMENT ON TABLE rpt.rpcitations IS 'Reports - List of citations';


--
-- Name: rpqueries; Type: TABLE; Schema: rpt; Owner: -
--

CREATE TABLE rpt.rpqueries (
    qry_id character varying NOT NULL,
    sct_id character varying NOT NULL,
    name character varying NOT NULL,
    description text,
    query json NOT NULL
);


--
-- Name: TABLE rpqueries; Type: COMMENT; Schema: rpt; Owner: -
--

COMMENT ON TABLE rpt.rpqueries IS 'Reports - Queries';


--
-- Name: COLUMN rpqueries.sct_id; Type: COMMENT; Schema: rpt; Owner: -
--

COMMENT ON COLUMN rpt.rpqueries.sct_id IS 'Section Id';


--
-- Name: rpresults; Type: TABLE; Schema: rpt; Owner: -
--

CREATE TABLE rpt.rpresults (
    res_id character varying NOT NULL,
    qry_id character varying NOT NULL,
    name character varying NOT NULL,
    description text,
    style json NOT NULL
);


--
-- Name: TABLE rpresults; Type: COMMENT; Schema: rpt; Owner: -
--

COMMENT ON TABLE rpt.rpresults IS 'Reports - Results of Queries';


--
-- Name: rpscen_details; Type: TABLE; Schema: rpt; Owner: -
--

CREATE TABLE rpt.rpscen_details (
    scd_id character varying NOT NULL,
    sce_id character varying NOT NULL,
    ref_id character varying,
    fnc_id character varying,
    links json
);


--
-- Name: TABLE rpscen_details; Type: COMMENT; Schema: rpt; Owner: -
--

COMMENT ON TABLE rpt.rpscen_details IS 'Reports - Scenarios details';


--
-- Name: COLUMN rpscen_details.scd_id; Type: COMMENT; Schema: rpt; Owner: -
--

COMMENT ON COLUMN rpt.rpscen_details.scd_id IS 'Scenario Details Id';


--
-- Name: COLUMN rpscen_details.sce_id; Type: COMMENT; Schema: rpt; Owner: -
--

COMMENT ON COLUMN rpt.rpscen_details.sce_id IS 'Scenario ID';


--
-- Name: COLUMN rpscen_details.ref_id; Type: COMMENT; Schema: rpt; Owner: -
--

COMMENT ON COLUMN rpt.rpscen_details.ref_id IS 'Reference ID';


--
-- Name: COLUMN rpscen_details.fnc_id; Type: COMMENT; Schema: rpt; Owner: -
--

COMMENT ON COLUMN rpt.rpscen_details.fnc_id IS 'Function ID';


--
-- Name: rpscenarios; Type: TABLE; Schema: rpt; Owner: -
--

CREATE TABLE rpt.rpscenarios (
    sce_id character varying NOT NULL,
    sct_id character varying NOT NULL,
    name character varying NOT NULL,
    description text
);


--
-- Name: TABLE rpscenarios; Type: COMMENT; Schema: rpt; Owner: -
--

COMMENT ON TABLE rpt.rpscenarios IS 'Reports - Scenarios of analysis';


--
-- Name: rpsections; Type: TABLE; Schema: rpt; Owner: -
--

CREATE TABLE rpt.rpsections (
    sct_id character varying NOT NULL,
    rep_id character varying NOT NULL,
    subtitle character varying,
    observation text,
    layout json,
    "order" integer
);


--
-- Name: TABLE rpsections; Type: COMMENT; Schema: rpt; Owner: -
--

COMMENT ON TABLE rpt.rpsections IS 'Sections of the Report.';


--
-- Name: api_keys; Type: TABLE; Schema: sys; Owner: -
--

CREATE TABLE sys.api_keys (
    key_id character varying NOT NULL,
    name character varying NOT NULL,
    secret_hash character varying NOT NULL,
    scopes text[] DEFAULT '{}'::text[] NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone,
    revoked_at timestamp with time zone,
    last_used_at timestamp with time zone
);


--
-- Name: TABLE api_keys; Type: COMMENT; Schema: sys; Owner: -
--

COMMENT ON TABLE sys.api_keys IS 'Built-in API keys (dix_<key_id>_<secret>); only a SHA-256 of the secret is stored';


--
-- Name: schema_migrations; Type: TABLE; Schema: sys; Owner: -
--

CREATE TABLE sys.schema_migrations (
    version character varying NOT NULL,
    checksum character varying NOT NULL,
    applied_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: unvalidated_constraints; Type: VIEW; Schema: sys; Owner: -
--

CREATE VIEW sys.unvalidated_constraints AS
 SELECT n.nspname AS schema_name,
    t.relname AS table_name,
    k.conname AS constraint_name,
    pg_get_constraintdef(k.oid) AS definition
   FROM ((pg_constraint k
     JOIN pg_class t ON ((t.oid = k.conrelid)))
     JOIN pg_namespace n ON ((n.oid = t.relnamespace)))
  WHERE ((NOT k.convalidated) AND (n.nspname = ANY (ARRAY['geo'::name, 'ref'::name, 'dmg'::name, 'rpt'::name])));


--
-- Name: transfer_log log_id; Type: DEFAULT; Schema: etl; Owner: -
--

ALTER TABLE ONLY etl.transfer_log ALTER COLUMN log_id SET DEFAULT nextval('etl.transfer_log_log_id_seq'::regclass);


--
-- Name: rp_embeddings emb_id; Type: DEFAULT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rp_embeddings ALTER COLUMN emb_id SET DEFAULT nextval('rpt.rp_embeddings_emb_id_seq'::regclass);


--
-- Name: assets assets_pkey; Type: CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.assets
    ADD CONSTRAINT assets_pkey PRIMARY KEY (id);


--
-- Name: catalogue catalogue_pkey; Type: CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.catalogue
    ADD CONSTRAINT catalogue_pkey PRIMARY KEY (id);


--
-- Name: damages damages_pkey; Type: CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.damages
    ADD CONSTRAINT damages_pkey PRIMARY KEY (record_id, asset_id);


--
-- Name: disruptions disruptions_pkey; Type: CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.disruptions
    ADD CONSTRAINT disruptions_pkey PRIMARY KEY (record_id, sector_id);


--
-- Name: event_records event_records_pkey; Type: CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.event_records
    ADD CONSTRAINT event_records_pkey PRIMARY KEY (event_id, record_id);


--
-- Name: events events_pkey; Type: CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.events
    ADD CONSTRAINT events_pkey PRIMARY KEY (event_id);


--
-- Name: events events_source_event_type_source_id_key; Type: CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.events
    ADD CONSTRAINT events_source_event_type_source_id_key UNIQUE (source, event_type, source_id);


--
-- Name: georecord georecord_pkey; Type: CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.georecord
    ADD CONSTRAINT georecord_pkey PRIMARY KEY (record_id, geogra_id);


--
-- Name: groups_edges groups_edges_pkey; Type: CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.groups_edges
    ADD CONSTRAINT groups_edges_pkey PRIMARY KEY (gre_id);


--
-- Name: groups groups_pkey; Type: CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.groups
    ADD CONSTRAINT groups_pkey PRIMARY KEY (id);


--
-- Name: groupsrecord groupsrecord_pkey; Type: CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.groupsrecord
    ADD CONSTRAINT groupsrecord_pkey PRIMARY KEY (record_id, grp_id);


--
-- Name: human human_pkey; Type: CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.human
    ADD CONSTRAINT human_pkey PRIMARY KEY (record_id, humaneff_id);


--
-- Name: humaneff humaneff_pkey; Type: CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.humaneff
    ADD CONSTRAINT humaneff_pkey PRIMARY KEY (id);


--
-- Name: layer_group layer_group_pkey; Type: CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.layer_group
    ADD CONSTRAINT layer_group_pkey PRIMARY KEY (grp_id, geo_id);


--
-- Name: records records_pkey; Type: CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.records
    ADD CONSTRAINT records_pkey PRIMARY KEY (rec_uuid);


--
-- Name: sectors sectors_pkey; Type: CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.sectors
    ADD CONSTRAINT sectors_pkey PRIMARY KEY (id);


--
-- Name: sectrecord sectrecord_pkey; Type: CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.sectrecord
    ADD CONSTRAINT sectrecord_pkey PRIMARY KEY (record_id, sector_id);


--
-- Name: translation translation_pkey; Type: CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.translation
    ADD CONSTRAINT translation_pkey PRIMARY KEY (entity, lang, id);


--
-- Name: grid_cells grid_cells_pkey; Type: CONSTRAINT; Schema: dsm; Owner: -
--

ALTER TABLE ONLY dsm.grid_cells
    ADD CONSTRAINT grid_cells_pkey PRIMARY KEY (grid_id, h3, geo_id);


--
-- Name: grids grids_pkey; Type: CONSTRAINT; Schema: dsm; Owner: -
--

ALTER TABLE ONLY dsm.grids
    ADD CONSTRAINT grids_pkey PRIMARY KEY (grid_id);


--
-- Name: grids grids_reg_id_src_id_h3_res_key; Type: CONSTRAINT; Schema: dsm; Owner: -
--

ALTER TABLE ONLY dsm.grids
    ADD CONSTRAINT grids_reg_id_src_id_h3_res_key UNIQUE (reg_id, src_id, h3_res);


--
-- Name: layers layers_pkey; Type: CONSTRAINT; Schema: dsm; Owner: -
--

ALTER TABLE ONLY dsm.layers
    ADD CONSTRAINT layers_pkey PRIMARY KEY (layer_id);


--
-- Name: sources sources_pkey; Type: CONSTRAINT; Schema: dsm; Owner: -
--

ALTER TABLE ONLY dsm.sources
    ADD CONSTRAINT sources_pkey PRIMARY KEY (src_id);


--
-- Name: delta_ids delta_ids_pkey; Type: CONSTRAINT; Schema: etl; Owner: -
--

ALTER TABLE ONLY etl.delta_ids
    ADD CONSTRAINT delta_ids_pkey PRIMARY KEY (region_id, kind, local_id);


--
-- Name: geo_aliases geo_aliases_pkey; Type: CONSTRAINT; Schema: etl; Owner: -
--

ALTER TABLE ONLY etl.geo_aliases
    ADD CONSTRAINT geo_aliases_pkey PRIMARY KEY (region_id, level, code);


--
-- Name: regions regions_pkey; Type: CONSTRAINT; Schema: etl; Owner: -
--

ALTER TABLE ONLY etl.regions
    ADD CONSTRAINT regions_pkey PRIMARY KEY (region_id);


--
-- Name: runs runs_pkey; Type: CONSTRAINT; Schema: etl; Owner: -
--

ALTER TABLE ONLY etl.runs
    ADD CONSTRAINT runs_pkey PRIMARY KEY (run_id);


--
-- Name: transfer_log transfer_log_pkey; Type: CONSTRAINT; Schema: etl; Owner: -
--

ALTER TABLE ONLY etl.transfer_log
    ADD CONSTRAINT transfer_log_pkey PRIMARY KEY (log_id);


--
-- Name: translations translations_pkey; Type: CONSTRAINT; Schema: etl; Owner: -
--

ALTER TABLE ONLY etl.translations
    ADD CONSTRAINT translations_pkey PRIMARY KEY (src_text, src_lang, dest_lang);


--
-- Name: laydata_edges laydata_edges_pkey; Type: CONSTRAINT; Schema: geo; Owner: -
--

ALTER TABLE ONLY geo.laydata_edges
    ADD CONSTRAINT laydata_edges_pkey PRIMARY KEY (lde_id);


--
-- Name: layer_data layer_data_pkey; Type: CONSTRAINT; Schema: geo; Owner: -
--

ALTER TABLE ONLY geo.layer_data
    ADD CONSTRAINT layer_data_pkey PRIMARY KEY (guuid);


--
-- Name: layer_type layer_type_pkey; Type: CONSTRAINT; Schema: geo; Owner: -
--

ALTER TABLE ONLY geo.layer_type
    ADD CONSTRAINT layer_type_pkey PRIMARY KEY (id);


--
-- Name: layers layers_pkey; Type: CONSTRAINT; Schema: geo; Owner: -
--

ALTER TABLE ONLY geo.layers
    ADD CONSTRAINT layers_pkey PRIMARY KEY (lay_id);


--
-- Name: region region_pkey; Type: CONSTRAINT; Schema: geo; Owner: -
--

ALTER TABLE ONLY geo.region
    ADD CONSTRAINT region_pkey PRIMARY KEY (region_id);


--
-- Name: ref_items ref_items_pkey; Type: CONSTRAINT; Schema: ref; Owner: -
--

ALTER TABLE ONLY ref.ref_items
    ADD CONSTRAINT ref_items_pkey PRIMARY KEY (refit_id);


--
-- Name: ref_regions ref_regions_pkey; Type: CONSTRAINT; Schema: ref; Owner: -
--

ALTER TABLE ONLY ref.ref_regions
    ADD CONSTRAINT ref_regions_pkey PRIMARY KEY (ref_id, region_id);


--
-- Name: ref_series ref_series_pkey; Type: CONSTRAINT; Schema: ref; Owner: -
--

ALTER TABLE ONLY ref.ref_series
    ADD CONSTRAINT ref_series_pkey PRIMARY KEY (ref_id, geogra_id, date_ini);


--
-- Name: reference reference_pkey; Type: CONSTRAINT; Schema: ref; Owner: -
--

ALTER TABLE ONLY ref.reference
    ADD CONSTRAINT reference_pkey PRIMARY KEY (ref_id);


--
-- Name: translation translation_pkey; Type: CONSTRAINT; Schema: ref; Owner: -
--

ALTER TABLE ONLY ref.translation
    ADD CONSTRAINT translation_pkey PRIMARY KEY (lang, ref_id);


--
-- Name: rp_function_inputs ref_func_details_pkey; Type: CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rp_function_inputs
    ADD CONSTRAINT ref_func_details_pkey PRIMARY KEY (funref_id);


--
-- Name: rp_functions ref_functions_pkey; Type: CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rp_functions
    ADD CONSTRAINT ref_functions_pkey PRIMARY KEY (fnc_id);


--
-- Name: reports reports_pkey; Type: CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.reports
    ADD CONSTRAINT reports_pkey PRIMARY KEY (rep_id);


--
-- Name: rp_ai_runs rp_ai_runs_pkey; Type: CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rp_ai_runs
    ADD CONSTRAINT rp_ai_runs_pkey PRIMARY KEY (run_id);


--
-- Name: rp_analysis_runs rp_analysis_runs_pkey; Type: CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rp_analysis_runs
    ADD CONSTRAINT rp_analysis_runs_pkey PRIMARY KEY (run_id);


--
-- Name: rp_calculators rp_calculators_pkey; Type: CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rp_calculators
    ADD CONSTRAINT rp_calculators_pkey PRIMARY KEY (calc_id);


--
-- Name: rp_embeddings rp_embeddings_object_type_object_id_chunk_no_model_key; Type: CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rp_embeddings
    ADD CONSTRAINT rp_embeddings_object_type_object_id_chunk_no_model_key UNIQUE (object_type, object_id, chunk_no, model);


--
-- Name: rp_embeddings rp_embeddings_pkey; Type: CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rp_embeddings
    ADD CONSTRAINT rp_embeddings_pkey PRIMARY KEY (emb_id);


--
-- Name: rp_report_regions rp_report_regions_pkey; Type: CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rp_report_regions
    ADD CONSTRAINT rp_report_regions_pkey PRIMARY KEY (rep_id, region_id);


--
-- Name: rp_source_cache rp_source_cache_pkey; Type: CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rp_source_cache
    ADD CONSTRAINT rp_source_cache_pkey PRIMARY KEY (cache_id);


--
-- Name: rp_source_cache rp_source_cache_src_id_request_key_content_hash_key; Type: CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rp_source_cache
    ADD CONSTRAINT rp_source_cache_src_id_request_key_content_hash_key UNIQUE (src_id, request_key, content_hash);


--
-- Name: rp_sources rp_sources_pkey; Type: CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rp_sources
    ADD CONSTRAINT rp_sources_pkey PRIMARY KEY (src_id);


--
-- Name: rpcitations rpcitations_pkey; Type: CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rpcitations
    ADD CONSTRAINT rpcitations_pkey PRIMARY KEY (cit_id);


--
-- Name: rpqueries rpqueries_pkey; Type: CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rpqueries
    ADD CONSTRAINT rpqueries_pkey PRIMARY KEY (qry_id);


--
-- Name: rpresults rpresults_pkey; Type: CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rpresults
    ADD CONSTRAINT rpresults_pkey PRIMARY KEY (res_id);


--
-- Name: rpscen_details rpscen_details_pkey; Type: CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rpscen_details
    ADD CONSTRAINT rpscen_details_pkey PRIMARY KEY (scd_id);


--
-- Name: rpscenarios rpscenarios_pkey; Type: CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rpscenarios
    ADD CONSTRAINT rpscenarios_pkey PRIMARY KEY (sce_id);


--
-- Name: rpsections rsections_pkey; Type: CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rpsections
    ADD CONSTRAINT rsections_pkey PRIMARY KEY (sct_id);


--
-- Name: api_keys api_keys_pkey; Type: CONSTRAINT; Schema: sys; Owner: -
--

ALTER TABLE ONLY sys.api_keys
    ADD CONSTRAINT api_keys_pkey PRIMARY KEY (key_id);


--
-- Name: schema_migrations schema_migrations_pkey; Type: CONSTRAINT; Schema: sys; Owner: -
--

ALTER TABLE ONLY sys.schema_migrations
    ADD CONSTRAINT schema_migrations_pkey PRIMARY KEY (version);


--
-- Name: event_records_record_idx; Type: INDEX; Schema: dmg; Owner: -
--

CREATE INDEX event_records_record_idx ON dmg.event_records USING btree (record_id);


--
-- Name: events_date_idx; Type: INDEX; Schema: dmg; Owner: -
--

CREATE INDEX events_date_idx ON dmg.events USING btree (date_from);


--
-- Name: events_hip_idx; Type: INDEX; Schema: dmg; Owner: -
--

CREATE INDEX events_hip_idx ON dmg.events USING btree (hip_id);


--
-- Name: events_regions_idx; Type: INDEX; Schema: dmg; Owner: -
--

CREATE INDEX events_regions_idx ON dmg.events USING gin (regions);


--
-- Name: idx_damages_asset; Type: INDEX; Schema: dmg; Owner: -
--

CREATE INDEX idx_damages_asset ON dmg.damages USING btree (asset_id);


--
-- Name: idx_georecord_geo; Type: INDEX; Schema: dmg; Owner: -
--

CREATE INDEX idx_georecord_geo ON dmg.georecord USING btree (geogra_id);


--
-- Name: idx_groups_cat; Type: INDEX; Schema: dmg; Owner: -
--

CREATE INDEX idx_groups_cat ON dmg.groups USING btree (cat_id);


--
-- Name: idx_groupsrecord_grp; Type: INDEX; Schema: dmg; Owner: -
--

CREATE INDEX idx_groupsrecord_grp ON dmg.groupsrecord USING btree (grp_id);


--
-- Name: idx_records_reg_status; Type: INDEX; Schema: dmg; Owner: -
--

CREATE INDEX idx_records_reg_status ON dmg.records USING btree (reg_id, status);


--
-- Name: record_dsi_pk; Type: INDEX; Schema: dmg; Owner: -
--

CREATE UNIQUE INDEX record_dsi_pk ON dmg.record_dsi USING btree (record_id);


--
-- Name: record_impacts_pk; Type: INDEX; Schema: dmg; Owner: -
--

CREATE UNIQUE INDEX record_impacts_pk ON dmg.record_impacts USING btree (record_id);


--
-- Name: grid_cells_geo_idx; Type: INDEX; Schema: dsm; Owner: -
--

CREATE INDEX grid_cells_geo_idx ON dsm.grid_cells USING btree (grid_id, geo_id varchar_pattern_ops);


--
-- Name: layers_grid_idx; Type: INDEX; Schema: dsm; Owner: -
--

CREATE INDEX layers_grid_idx ON dsm.layers USING btree (grid_id);


--
-- Name: delta_ids_delta; Type: INDEX; Schema: etl; Owner: -
--

CREATE INDEX delta_ids_delta ON etl.delta_ids USING btree (region_id, kind, delta_id);


--
-- Name: layer_data_idx; Type: INDEX; Schema: geo; Owner: -
--

CREATE INDEX layer_data_idx ON geo.layer_data USING gist (geom);


--
-- Name: layer_data_lay_idx; Type: INDEX; Schema: geo; Owner: -
--

CREATE INDEX layer_data_lay_idx ON geo.layer_data USING btree (lay_id);


--
-- Name: layer_data_parent_idx; Type: INDEX; Schema: geo; Owner: -
--

CREATE INDEX layer_data_parent_idx ON geo.layer_data USING btree (guuid_parent);


--
-- Name: ref_items_ref_idx; Type: INDEX; Schema: ref; Owner: -
--

CREATE INDEX ref_items_ref_idx ON ref.ref_items USING btree (ref_id, geogra_id);


--
-- Name: ref_series_date_idx; Type: INDEX; Schema: ref; Owner: -
--

CREATE INDEX ref_series_date_idx ON ref.ref_series USING btree (ref_id, date_ini);


--
-- Name: rp_analysis_runs_method_idx; Type: INDEX; Schema: rpt; Owner: -
--

CREATE INDEX rp_analysis_runs_method_idx ON rpt.rp_analysis_runs USING btree (method, created_at DESC);


--
-- Name: rp_embeddings_object; Type: INDEX; Schema: rpt; Owner: -
--

CREATE INDEX rp_embeddings_object ON rpt.rp_embeddings USING btree (object_type, object_id);


--
-- Name: rp_embeddings_tsv; Type: INDEX; Schema: rpt; Owner: -
--

CREATE INDEX rp_embeddings_tsv ON rpt.rp_embeddings USING gin (tsv);


--
-- Name: records_event_date; Type: STATISTICS; Schema: dmg; Owner: -
--

CREATE STATISTICS dmg.records_event_date ON ((make_date(CASE WHEN year >= 1 AND year <= 9999 THEN year ELSE 1900 END, CASE WHEN month >= 1 AND month <= 12 THEN month ELSE 6 END, 1) + (LEAST(CASE WHEN day >= 1 AND day <= 31 THEN day ELSE 15 END, EXTRACT(day FROM make_date(CASE WHEN year >= 1 AND year <= 9999 THEN year ELSE 1900 END, CASE WHEN month >= 1 AND month <= 12 THEN month ELSE 6 END, 1) + '1 mon -1 days'::interval)::integer) - 1)::double precision * '1 day'::interval)::date) FROM dmg.records;


--
-- Name: assets assets_parent_id_fkey; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.assets
    ADD CONSTRAINT assets_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES dmg.assets(id);


--
-- Name: assets assets_sector_id_fkey; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.assets
    ADD CONSTRAINT assets_sector_id_fkey FOREIGN KEY (sector_id) REFERENCES dmg.sectors(id);


--
-- Name: damages damages_assets_id_fkey; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.damages
    ADD CONSTRAINT damages_assets_id_fkey FOREIGN KEY (asset_id) REFERENCES dmg.assets(id);


--
-- Name: damages damages_record_id_fkey; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.damages
    ADD CONSTRAINT damages_record_id_fkey FOREIGN KEY (record_id) REFERENCES dmg.records(rec_uuid);


--
-- Name: disruptions disruptions_record_id_fkey; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.disruptions
    ADD CONSTRAINT disruptions_record_id_fkey FOREIGN KEY (record_id) REFERENCES dmg.records(rec_uuid);


--
-- Name: disruptions disruptions_sectors_id_fkey; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.disruptions
    ADD CONSTRAINT disruptions_sectors_id_fkey FOREIGN KEY (sector_id) REFERENCES dmg.sectors(id);


--
-- Name: event_records event_records_event_id_fkey; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.event_records
    ADD CONSTRAINT event_records_event_id_fkey FOREIGN KEY (event_id) REFERENCES dmg.events(event_id) ON DELETE CASCADE;


--
-- Name: event_records event_records_record_id_fkey; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.event_records
    ADD CONSTRAINT event_records_record_id_fkey FOREIGN KEY (record_id) REFERENCES dmg.records(rec_uuid) ON DELETE CASCADE;


--
-- Name: events events_hip_id_fkey; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.events
    ADD CONSTRAINT events_hip_id_fkey FOREIGN KEY (hip_id) REFERENCES dmg.groups(id);


--
-- Name: layer_group geo_id_fk; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.layer_group
    ADD CONSTRAINT geo_id_fk FOREIGN KEY (geo_id) REFERENCES geo.layer_data(guuid);


--
-- Name: georecord georecord_geogra_id_fkey; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.georecord
    ADD CONSTRAINT georecord_geogra_id_fkey FOREIGN KEY (geogra_id) REFERENCES geo.layer_data(guuid);


--
-- Name: georecord georecord_record_id_fkey; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.georecord
    ADD CONSTRAINT georecord_record_id_fkey FOREIGN KEY (record_id) REFERENCES dmg.records(rec_uuid);


--
-- Name: groups groups_cat_id_fkey; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.groups
    ADD CONSTRAINT groups_cat_id_fkey FOREIGN KEY (cat_id) REFERENCES dmg.catalogue(id);


--
-- Name: groups groups_parent_id_fkey; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.groups
    ADD CONSTRAINT groups_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES dmg.groups(id);


--
-- Name: groupsrecord groupsrecord_grp_id_fkey; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.groupsrecord
    ADD CONSTRAINT groupsrecord_grp_id_fkey FOREIGN KEY (grp_id) REFERENCES dmg.groups(id);


--
-- Name: groupsrecord groupsrecord_record_id_fkey; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.groupsrecord
    ADD CONSTRAINT groupsrecord_record_id_fkey FOREIGN KEY (record_id) REFERENCES dmg.records(rec_uuid);


--
-- Name: layer_group grp_id_fk; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.layer_group
    ADD CONSTRAINT grp_id_fk FOREIGN KEY (grp_id) REFERENCES dmg.groups(id);


--
-- Name: human human_humaneff_id_fkey; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.human
    ADD CONSTRAINT human_humaneff_id_fkey FOREIGN KEY (humaneff_id) REFERENCES dmg.humaneff(id);


--
-- Name: human human_record_id_fkey; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.human
    ADD CONSTRAINT human_record_id_fkey FOREIGN KEY (record_id) REFERENCES dmg.records(rec_uuid);


--
-- Name: groups_edges pdest_fk; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.groups_edges
    ADD CONSTRAINT pdest_fk FOREIGN KEY (target) REFERENCES dmg.groups(id);


--
-- Name: groups_edges psource_fk; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.groups_edges
    ADD CONSTRAINT psource_fk FOREIGN KEY (source) REFERENCES dmg.groups(id);


--
-- Name: records records_reg_id_fkey; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.records
    ADD CONSTRAINT records_reg_id_fkey FOREIGN KEY (reg_id) REFERENCES geo.region(region_id);


--
-- Name: regeffects regeffects_asset_id_fkey; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.regeffects
    ADD CONSTRAINT regeffects_asset_id_fkey FOREIGN KEY (asset_id) REFERENCES dmg.assets(id);


--
-- Name: regeffects regeffects_humaneff_id_fkey; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.regeffects
    ADD CONSTRAINT regeffects_humaneff_id_fkey FOREIGN KEY (humaneff_id) REFERENCES dmg.humaneff(id);


--
-- Name: regeffects regeffects_reg_id_fkey; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.regeffects
    ADD CONSTRAINT regeffects_reg_id_fkey FOREIGN KEY (reg_id) REFERENCES geo.region(region_id);


--
-- Name: regeffects regeffects_sector_id_fkey; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.regeffects
    ADD CONSTRAINT regeffects_sector_id_fkey FOREIGN KEY (sector_id) REFERENCES dmg.sectors(id);


--
-- Name: sectors sector_parent_id_fkey; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.sectors
    ADD CONSTRAINT sector_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES dmg.sectors(id);


--
-- Name: sectrecord sectrecord_record_id_fkey; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.sectrecord
    ADD CONSTRAINT sectrecord_record_id_fkey FOREIGN KEY (record_id) REFERENCES dmg.records(rec_uuid);


--
-- Name: sectrecord sectrecord_sector_id_fkey; Type: FK CONSTRAINT; Schema: dmg; Owner: -
--

ALTER TABLE ONLY dmg.sectrecord
    ADD CONSTRAINT sectrecord_sector_id_fkey FOREIGN KEY (sector_id) REFERENCES dmg.sectors(id);


--
-- Name: grid_cells grid_cells_grid_id_fkey; Type: FK CONSTRAINT; Schema: dsm; Owner: -
--

ALTER TABLE ONLY dsm.grid_cells
    ADD CONSTRAINT grid_cells_grid_id_fkey FOREIGN KEY (grid_id) REFERENCES dsm.grids(grid_id) ON DELETE CASCADE;


--
-- Name: grids grids_reg_id_fkey; Type: FK CONSTRAINT; Schema: dsm; Owner: -
--

ALTER TABLE ONLY dsm.grids
    ADD CONSTRAINT grids_reg_id_fkey FOREIGN KEY (reg_id) REFERENCES geo.region(region_id);


--
-- Name: grids grids_src_id_fkey; Type: FK CONSTRAINT; Schema: dsm; Owner: -
--

ALTER TABLE ONLY dsm.grids
    ADD CONSTRAINT grids_src_id_fkey FOREIGN KEY (src_id) REFERENCES dsm.sources(src_id);


--
-- Name: layers layers_grid_id_fkey; Type: FK CONSTRAINT; Schema: dsm; Owner: -
--

ALTER TABLE ONLY dsm.layers
    ADD CONSTRAINT layers_grid_id_fkey FOREIGN KEY (grid_id) REFERENCES dsm.grids(grid_id) ON DELETE CASCADE;


--
-- Name: regions regions_region_id_fkey; Type: FK CONSTRAINT; Schema: etl; Owner: -
--

ALTER TABLE ONLY etl.regions
    ADD CONSTRAINT regions_region_id_fkey FOREIGN KEY (region_id) REFERENCES geo.region(region_id);


--
-- Name: transfer_log transfer_log_run_id_fkey; Type: FK CONSTRAINT; Schema: etl; Owner: -
--

ALTER TABLE ONLY etl.transfer_log
    ADD CONSTRAINT transfer_log_run_id_fkey FOREIGN KEY (run_id) REFERENCES etl.runs(run_id) ON DELETE SET NULL;


--
-- Name: laydata_edges gdest_fk; Type: FK CONSTRAINT; Schema: geo; Owner: -
--

ALTER TABLE ONLY geo.laydata_edges
    ADD CONSTRAINT gdest_fk FOREIGN KEY (gtarget) REFERENCES geo.layer_data(guuid);


--
-- Name: laydata_edges gsour_fk; Type: FK CONSTRAINT; Schema: geo; Owner: -
--

ALTER TABLE ONLY geo.laydata_edges
    ADD CONSTRAINT gsour_fk FOREIGN KEY (gsource) REFERENCES geo.layer_data(guuid);


--
-- Name: layer_data layer_data_guuid_parent_fkey; Type: FK CONSTRAINT; Schema: geo; Owner: -
--

ALTER TABLE ONLY geo.layer_data
    ADD CONSTRAINT layer_data_guuid_parent_fkey FOREIGN KEY (guuid_parent) REFERENCES geo.layer_data(guuid);


--
-- Name: layer_data layer_data_lay_id_fkey; Type: FK CONSTRAINT; Schema: geo; Owner: -
--

ALTER TABLE ONLY geo.layer_data
    ADD CONSTRAINT layer_data_lay_id_fkey FOREIGN KEY (lay_id) REFERENCES geo.layers(lay_id);


--
-- Name: layers layers_laytype_id_fkey; Type: FK CONSTRAINT; Schema: geo; Owner: -
--

ALTER TABLE ONLY geo.layers
    ADD CONSTRAINT layers_laytype_id_fkey FOREIGN KEY (laytype_id) REFERENCES geo.layer_type(id);


--
-- Name: layers layers_reg_id_fkey; Type: FK CONSTRAINT; Schema: geo; Owner: -
--

ALTER TABLE ONLY geo.layers
    ADD CONSTRAINT layers_reg_id_fkey FOREIGN KEY (reg_id) REFERENCES geo.region(region_id);


--
-- Name: ref_items fk_geoid; Type: FK CONSTRAINT; Schema: ref; Owner: -
--

ALTER TABLE ONLY ref.ref_items
    ADD CONSTRAINT fk_geoid FOREIGN KEY (geogra_id) REFERENCES geo.layer_data(guuid);


--
-- Name: ref_items fk_ref_items; Type: FK CONSTRAINT; Schema: ref; Owner: -
--

ALTER TABLE ONLY ref.ref_items
    ADD CONSTRAINT fk_ref_items FOREIGN KEY (ref_id) REFERENCES ref.reference(ref_id);


--
-- Name: reference fk_refid; Type: FK CONSTRAINT; Schema: ref; Owner: -
--

ALTER TABLE ONLY ref.reference
    ADD CONSTRAINT fk_refid FOREIGN KEY (parent_id) REFERENCES ref.reference(ref_id);


--
-- Name: ref_regions ref_regions_ref_id_fkey; Type: FK CONSTRAINT; Schema: ref; Owner: -
--

ALTER TABLE ONLY ref.ref_regions
    ADD CONSTRAINT ref_regions_ref_id_fkey FOREIGN KEY (ref_id) REFERENCES ref.reference(ref_id) ON DELETE CASCADE;


--
-- Name: ref_regions ref_regions_region_id_fkey; Type: FK CONSTRAINT; Schema: ref; Owner: -
--

ALTER TABLE ONLY ref.ref_regions
    ADD CONSTRAINT ref_regions_region_id_fkey FOREIGN KEY (region_id) REFERENCES geo.region(region_id);


--
-- Name: ref_series ref_series_geogra_id_fkey; Type: FK CONSTRAINT; Schema: ref; Owner: -
--

ALTER TABLE ONLY ref.ref_series
    ADD CONSTRAINT ref_series_geogra_id_fkey FOREIGN KEY (geogra_id) REFERENCES geo.layer_data(guuid);


--
-- Name: ref_series ref_series_ref_id_fkey; Type: FK CONSTRAINT; Schema: ref; Owner: -
--

ALTER TABLE ONLY ref.ref_series
    ADD CONSTRAINT ref_series_ref_id_fkey FOREIGN KEY (ref_id) REFERENCES ref.reference(ref_id) ON DELETE CASCADE;


--
-- Name: rpcitations fk_citation; Type: FK CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rpcitations
    ADD CONSTRAINT fk_citation FOREIGN KEY (rep_id) REFERENCES rpt.reports(rep_id) ON DELETE CASCADE;


--
-- Name: rp_function_inputs fk_func_ref; Type: FK CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rp_function_inputs
    ADD CONSTRAINT fk_func_ref FOREIGN KEY (fnc_id) REFERENCES rpt.rp_functions(fnc_id);


--
-- Name: rpqueries fk_qry_section; Type: FK CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rpqueries
    ADD CONSTRAINT fk_qry_section FOREIGN KEY (sct_id) REFERENCES rpt.rpsections(sct_id) ON DELETE CASCADE;


--
-- Name: rp_function_inputs fk_references; Type: FK CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rp_function_inputs
    ADD CONSTRAINT fk_references FOREIGN KEY (ref_id) REFERENCES ref.reference(ref_id);


--
-- Name: rpresults fk_res_queries; Type: FK CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rpresults
    ADD CONSTRAINT fk_res_queries FOREIGN KEY (qry_id) REFERENCES rpt.rpqueries(qry_id) ON DELETE CASCADE;


--
-- Name: rpscen_details fk_scd_scenario; Type: FK CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rpscen_details
    ADD CONSTRAINT fk_scd_scenario FOREIGN KEY (sce_id) REFERENCES rpt.rpscenarios(sce_id) ON DELETE CASCADE;


--
-- Name: rpscen_details fk_sce_funct; Type: FK CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rpscen_details
    ADD CONSTRAINT fk_sce_funct FOREIGN KEY (fnc_id) REFERENCES rpt.rp_functions(fnc_id);


--
-- Name: rpscen_details fk_sce_refer; Type: FK CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rpscen_details
    ADD CONSTRAINT fk_sce_refer FOREIGN KEY (ref_id) REFERENCES ref.reference(ref_id);


--
-- Name: rpscenarios fk_sce_section; Type: FK CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rpscenarios
    ADD CONSTRAINT fk_sce_section FOREIGN KEY (sct_id) REFERENCES rpt.rpsections(sct_id) ON DELETE CASCADE;


--
-- Name: rp_ai_runs rp_ai_runs_rep_id_fkey; Type: FK CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rp_ai_runs
    ADD CONSTRAINT rp_ai_runs_rep_id_fkey FOREIGN KEY (rep_id) REFERENCES rpt.reports(rep_id) ON DELETE SET NULL;


--
-- Name: rp_ai_runs rp_ai_runs_sct_id_fkey; Type: FK CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rp_ai_runs
    ADD CONSTRAINT rp_ai_runs_sct_id_fkey FOREIGN KEY (sct_id) REFERENCES rpt.rpsections(sct_id) ON DELETE SET NULL;


--
-- Name: rp_analysis_runs rp_analysis_runs_rep_id_fkey; Type: FK CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rp_analysis_runs
    ADD CONSTRAINT rp_analysis_runs_rep_id_fkey FOREIGN KEY (rep_id) REFERENCES rpt.reports(rep_id) ON DELETE SET NULL;


--
-- Name: rp_report_regions rp_report_regions_region_id_fkey; Type: FK CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rp_report_regions
    ADD CONSTRAINT rp_report_regions_region_id_fkey FOREIGN KEY (region_id) REFERENCES geo.region(region_id);


--
-- Name: rp_report_regions rp_report_regions_rep_id_fkey; Type: FK CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rp_report_regions
    ADD CONSTRAINT rp_report_regions_rep_id_fkey FOREIGN KEY (rep_id) REFERENCES rpt.reports(rep_id) ON DELETE CASCADE;


--
-- Name: rp_source_cache rp_source_cache_src_id_fkey; Type: FK CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rp_source_cache
    ADD CONSTRAINT rp_source_cache_src_id_fkey FOREIGN KEY (src_id) REFERENCES rpt.rp_sources(src_id) ON DELETE CASCADE;


--
-- Name: rpsections sct_rep; Type: FK CONSTRAINT; Schema: rpt; Owner: -
--

ALTER TABLE ONLY rpt.rpsections
    ADD CONSTRAINT sct_rep FOREIGN KEY (rep_id) REFERENCES rpt.reports(rep_id) ON DELETE CASCADE;


--
-- Name: SCHEMA dmg; Type: ACL; Schema: -; Owner: -
--

GRANT ALL ON SCHEMA dmg TO dix_dmg;
GRANT USAGE ON SCHEMA dmg TO rpt_reader;


--
-- Name: SCHEMA dsm; Type: ACL; Schema: -; Owner: -
--

GRANT ALL ON SCHEMA dsm TO dix_dsm;
GRANT USAGE ON SCHEMA dsm TO rpt_reader;


--
-- Name: SCHEMA etl; Type: ACL; Schema: -; Owner: -
--

GRANT ALL ON SCHEMA etl TO dix_etl;


--
-- Name: SCHEMA geo; Type: ACL; Schema: -; Owner: -
--

GRANT ALL ON SCHEMA geo TO dix_geo;
GRANT USAGE ON SCHEMA geo TO dix_ref;
GRANT USAGE ON SCHEMA geo TO dix_dmg;
GRANT USAGE ON SCHEMA geo TO rpt_reader;
GRANT USAGE ON SCHEMA geo TO dix_etl;
GRANT USAGE ON SCHEMA geo TO dix_dsm;


--
-- Name: SCHEMA ref; Type: ACL; Schema: -; Owner: -
--

GRANT ALL ON SCHEMA ref TO dix_ref;
GRANT USAGE ON SCHEMA ref TO rpt_reader;


--
-- Name: SCHEMA rpt; Type: ACL; Schema: -; Owner: -
--

GRANT ALL ON SCHEMA rpt TO dix_rpt;


--
-- Name: SCHEMA sys; Type: ACL; Schema: -; Owner: -
--

GRANT USAGE ON SCHEMA sys TO dix_service;


--
-- Name: TABLE assets; Type: ACL; Schema: dmg; Owner: -
--

GRANT ALL ON TABLE dmg.assets TO dix_dmg;
GRANT SELECT ON TABLE dmg.assets TO rpt_reader;


--
-- Name: TABLE catalogue; Type: ACL; Schema: dmg; Owner: -
--

GRANT ALL ON TABLE dmg.catalogue TO dix_dmg;
GRANT SELECT ON TABLE dmg.catalogue TO rpt_reader;


--
-- Name: TABLE damages; Type: ACL; Schema: dmg; Owner: -
--

GRANT ALL ON TABLE dmg.damages TO dix_dmg;
GRANT SELECT ON TABLE dmg.damages TO rpt_reader;


--
-- Name: TABLE disruptions; Type: ACL; Schema: dmg; Owner: -
--

GRANT ALL ON TABLE dmg.disruptions TO dix_dmg;
GRANT SELECT ON TABLE dmg.disruptions TO rpt_reader;


--
-- Name: TABLE event_records; Type: ACL; Schema: dmg; Owner: -
--

GRANT ALL ON TABLE dmg.event_records TO dix_dmg;
GRANT SELECT ON TABLE dmg.event_records TO rpt_reader;


--
-- Name: TABLE events; Type: ACL; Schema: dmg; Owner: -
--

GRANT ALL ON TABLE dmg.events TO dix_dmg;
GRANT SELECT ON TABLE dmg.events TO rpt_reader;


--
-- Name: TABLE georecord; Type: ACL; Schema: dmg; Owner: -
--

GRANT ALL ON TABLE dmg.georecord TO dix_dmg;
GRANT SELECT ON TABLE dmg.georecord TO rpt_reader;


--
-- Name: TABLE groups; Type: ACL; Schema: dmg; Owner: -
--

GRANT ALL ON TABLE dmg.groups TO dix_dmg;
GRANT SELECT ON TABLE dmg.groups TO rpt_reader;


--
-- Name: TABLE groups_edges; Type: ACL; Schema: dmg; Owner: -
--

GRANT ALL ON TABLE dmg.groups_edges TO dix_dmg;
GRANT SELECT ON TABLE dmg.groups_edges TO rpt_reader;


--
-- Name: TABLE groupsrecord; Type: ACL; Schema: dmg; Owner: -
--

GRANT ALL ON TABLE dmg.groupsrecord TO dix_dmg;
GRANT SELECT ON TABLE dmg.groupsrecord TO rpt_reader;


--
-- Name: TABLE human; Type: ACL; Schema: dmg; Owner: -
--

GRANT ALL ON TABLE dmg.human TO dix_dmg;
GRANT SELECT ON TABLE dmg.human TO rpt_reader;


--
-- Name: TABLE humaneff; Type: ACL; Schema: dmg; Owner: -
--

GRANT ALL ON TABLE dmg.humaneff TO dix_dmg;
GRANT SELECT ON TABLE dmg.humaneff TO rpt_reader;


--
-- Name: TABLE layer_group; Type: ACL; Schema: dmg; Owner: -
--

GRANT ALL ON TABLE dmg.layer_group TO dix_dmg;
GRANT SELECT ON TABLE dmg.layer_group TO rpt_reader;


--
-- Name: TABLE records; Type: ACL; Schema: dmg; Owner: -
--

GRANT ALL ON TABLE dmg.records TO dix_dmg;
GRANT SELECT ON TABLE dmg.records TO rpt_reader;


--
-- Name: TABLE record_dsi; Type: ACL; Schema: dmg; Owner: -
--

GRANT SELECT ON TABLE dmg.record_dsi TO rpt_reader;


--
-- Name: TABLE record_impacts; Type: ACL; Schema: dmg; Owner: -
--

GRANT SELECT ON TABLE dmg.record_impacts TO rpt_reader;


--
-- Name: TABLE regeffects; Type: ACL; Schema: dmg; Owner: -
--

GRANT ALL ON TABLE dmg.regeffects TO dix_dmg;
GRANT SELECT ON TABLE dmg.regeffects TO rpt_reader;


--
-- Name: TABLE sectors; Type: ACL; Schema: dmg; Owner: -
--

GRANT ALL ON TABLE dmg.sectors TO dix_dmg;
GRANT SELECT ON TABLE dmg.sectors TO rpt_reader;


--
-- Name: TABLE sectrecord; Type: ACL; Schema: dmg; Owner: -
--

GRANT ALL ON TABLE dmg.sectrecord TO dix_dmg;
GRANT SELECT ON TABLE dmg.sectrecord TO rpt_reader;


--
-- Name: TABLE translation; Type: ACL; Schema: dmg; Owner: -
--

GRANT ALL ON TABLE dmg.translation TO dix_dmg;
GRANT SELECT ON TABLE dmg.translation TO rpt_reader;


--
-- Name: TABLE grid_cells; Type: ACL; Schema: dsm; Owner: -
--

GRANT SELECT ON TABLE dsm.grid_cells TO rpt_reader;
GRANT ALL ON TABLE dsm.grid_cells TO dix_dsm;


--
-- Name: TABLE grids; Type: ACL; Schema: dsm; Owner: -
--

GRANT SELECT ON TABLE dsm.grids TO rpt_reader;
GRANT ALL ON TABLE dsm.grids TO dix_dsm;


--
-- Name: TABLE layers; Type: ACL; Schema: dsm; Owner: -
--

GRANT SELECT ON TABLE dsm.layers TO rpt_reader;
GRANT ALL ON TABLE dsm.layers TO dix_dsm;


--
-- Name: TABLE sources; Type: ACL; Schema: dsm; Owner: -
--

GRANT SELECT ON TABLE dsm.sources TO rpt_reader;
GRANT ALL ON TABLE dsm.sources TO dix_dsm;


--
-- Name: TABLE delta_ids; Type: ACL; Schema: etl; Owner: -
--

GRANT ALL ON TABLE etl.delta_ids TO dix_etl;


--
-- Name: TABLE geo_aliases; Type: ACL; Schema: etl; Owner: -
--

GRANT ALL ON TABLE etl.geo_aliases TO dix_etl;


--
-- Name: TABLE regions; Type: ACL; Schema: etl; Owner: -
--

GRANT ALL ON TABLE etl.regions TO dix_etl;


--
-- Name: TABLE runs; Type: ACL; Schema: etl; Owner: -
--

GRANT ALL ON TABLE etl.runs TO dix_etl;


--
-- Name: TABLE transfer_log; Type: ACL; Schema: etl; Owner: -
--

GRANT ALL ON TABLE etl.transfer_log TO dix_etl;


--
-- Name: SEQUENCE transfer_log_log_id_seq; Type: ACL; Schema: etl; Owner: -
--

GRANT ALL ON SEQUENCE etl.transfer_log_log_id_seq TO dix_etl;


--
-- Name: TABLE translations; Type: ACL; Schema: etl; Owner: -
--

GRANT ALL ON TABLE etl.translations TO dix_etl;


--
-- Name: TABLE laydata_edges; Type: ACL; Schema: geo; Owner: -
--

GRANT ALL ON TABLE geo.laydata_edges TO dix_geo;
GRANT SELECT ON TABLE geo.laydata_edges TO dix_ref;
GRANT SELECT ON TABLE geo.laydata_edges TO dix_dmg;
GRANT SELECT ON TABLE geo.laydata_edges TO rpt_reader;
GRANT SELECT ON TABLE geo.laydata_edges TO dix_dsm;


--
-- Name: TABLE layer_data; Type: ACL; Schema: geo; Owner: -
--

GRANT ALL ON TABLE geo.layer_data TO dix_geo;
GRANT SELECT ON TABLE geo.layer_data TO dix_ref;
GRANT SELECT ON TABLE geo.layer_data TO dix_dmg;
GRANT SELECT ON TABLE geo.layer_data TO rpt_reader;
GRANT SELECT,INSERT,UPDATE ON TABLE geo.layer_data TO dix_etl;
GRANT SELECT ON TABLE geo.layer_data TO dix_dsm;


--
-- Name: TABLE layer_type; Type: ACL; Schema: geo; Owner: -
--

GRANT ALL ON TABLE geo.layer_type TO dix_geo;
GRANT SELECT ON TABLE geo.layer_type TO dix_ref;
GRANT SELECT ON TABLE geo.layer_type TO dix_dmg;
GRANT SELECT ON TABLE geo.layer_type TO rpt_reader;
GRANT SELECT ON TABLE geo.layer_type TO dix_dsm;


--
-- Name: TABLE layers; Type: ACL; Schema: geo; Owner: -
--

GRANT ALL ON TABLE geo.layers TO dix_geo;
GRANT SELECT ON TABLE geo.layers TO dix_ref;
GRANT SELECT ON TABLE geo.layers TO dix_dmg;
GRANT SELECT ON TABLE geo.layers TO rpt_reader;
GRANT SELECT,INSERT,UPDATE ON TABLE geo.layers TO dix_etl;
GRANT SELECT ON TABLE geo.layers TO dix_dsm;


--
-- Name: TABLE region; Type: ACL; Schema: geo; Owner: -
--

GRANT ALL ON TABLE geo.region TO dix_geo;
GRANT SELECT ON TABLE geo.region TO dix_ref;
GRANT SELECT ON TABLE geo.region TO dix_dmg;
GRANT SELECT ON TABLE geo.region TO rpt_reader;
GRANT SELECT,INSERT,UPDATE ON TABLE geo.region TO dix_etl;
GRANT SELECT ON TABLE geo.region TO dix_dsm;


--
-- Name: TABLE ref_items; Type: ACL; Schema: ref; Owner: -
--

GRANT ALL ON TABLE ref.ref_items TO dix_ref;
GRANT SELECT ON TABLE ref.ref_items TO rpt_reader;


--
-- Name: TABLE ref_regions; Type: ACL; Schema: ref; Owner: -
--

GRANT ALL ON TABLE ref.ref_regions TO dix_ref;
GRANT SELECT ON TABLE ref.ref_regions TO rpt_reader;


--
-- Name: TABLE ref_series; Type: ACL; Schema: ref; Owner: -
--

GRANT ALL ON TABLE ref.ref_series TO dix_ref;
GRANT SELECT ON TABLE ref.ref_series TO rpt_reader;


--
-- Name: TABLE reference; Type: ACL; Schema: ref; Owner: -
--

GRANT ALL ON TABLE ref.reference TO dix_ref;
GRANT SELECT ON TABLE ref.reference TO rpt_reader;


--
-- Name: TABLE translation; Type: ACL; Schema: ref; Owner: -
--

GRANT ALL ON TABLE ref.translation TO dix_ref;
GRANT SELECT ON TABLE ref.translation TO rpt_reader;


--
-- Name: TABLE reports; Type: ACL; Schema: rpt; Owner: -
--

GRANT ALL ON TABLE rpt.reports TO dix_rpt;


--
-- Name: TABLE rp_ai_runs; Type: ACL; Schema: rpt; Owner: -
--

GRANT ALL ON TABLE rpt.rp_ai_runs TO dix_rpt;


--
-- Name: TABLE rp_analysis_runs; Type: ACL; Schema: rpt; Owner: -
--

GRANT ALL ON TABLE rpt.rp_analysis_runs TO dix_rpt;


--
-- Name: TABLE rp_calculators; Type: ACL; Schema: rpt; Owner: -
--

GRANT ALL ON TABLE rpt.rp_calculators TO dix_rpt;


--
-- Name: TABLE rp_embeddings; Type: ACL; Schema: rpt; Owner: -
--

GRANT ALL ON TABLE rpt.rp_embeddings TO dix_rpt;


--
-- Name: SEQUENCE rp_embeddings_emb_id_seq; Type: ACL; Schema: rpt; Owner: -
--

GRANT USAGE ON SEQUENCE rpt.rp_embeddings_emb_id_seq TO dix_rpt;


--
-- Name: TABLE rp_function_inputs; Type: ACL; Schema: rpt; Owner: -
--

GRANT ALL ON TABLE rpt.rp_function_inputs TO dix_rpt;


--
-- Name: TABLE rp_functions; Type: ACL; Schema: rpt; Owner: -
--

GRANT ALL ON TABLE rpt.rp_functions TO dix_rpt;


--
-- Name: TABLE rp_report_regions; Type: ACL; Schema: rpt; Owner: -
--

GRANT ALL ON TABLE rpt.rp_report_regions TO dix_rpt;


--
-- Name: TABLE rp_source_cache; Type: ACL; Schema: rpt; Owner: -
--

GRANT ALL ON TABLE rpt.rp_source_cache TO dix_rpt;


--
-- Name: TABLE rp_sources; Type: ACL; Schema: rpt; Owner: -
--

GRANT ALL ON TABLE rpt.rp_sources TO dix_rpt;


--
-- Name: TABLE rpcitations; Type: ACL; Schema: rpt; Owner: -
--

GRANT ALL ON TABLE rpt.rpcitations TO dix_rpt;


--
-- Name: TABLE rpqueries; Type: ACL; Schema: rpt; Owner: -
--

GRANT ALL ON TABLE rpt.rpqueries TO dix_rpt;


--
-- Name: TABLE rpresults; Type: ACL; Schema: rpt; Owner: -
--

GRANT ALL ON TABLE rpt.rpresults TO dix_rpt;


--
-- Name: TABLE rpscen_details; Type: ACL; Schema: rpt; Owner: -
--

GRANT ALL ON TABLE rpt.rpscen_details TO dix_rpt;


--
-- Name: TABLE rpscenarios; Type: ACL; Schema: rpt; Owner: -
--

GRANT ALL ON TABLE rpt.rpscenarios TO dix_rpt;


--
-- Name: TABLE rpsections; Type: ACL; Schema: rpt; Owner: -
--

GRANT ALL ON TABLE rpt.rpsections TO dix_rpt;


--
-- Name: TABLE api_keys; Type: ACL; Schema: sys; Owner: -
--

GRANT SELECT ON TABLE sys.api_keys TO dix_service;


--
-- Name: COLUMN api_keys.last_used_at; Type: ACL; Schema: sys; Owner: -
--

GRANT UPDATE(last_used_at) ON TABLE sys.api_keys TO dix_service;


--
-- Name: DEFAULT PRIVILEGES FOR SEQUENCES; Type: DEFAULT ACL; Schema: dmg; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA dmg GRANT ALL ON SEQUENCES TO dix_dmg;


--
-- Name: DEFAULT PRIVILEGES FOR TABLES; Type: DEFAULT ACL; Schema: dmg; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA dmg GRANT ALL ON TABLES TO dix_dmg;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA dmg GRANT SELECT ON TABLES TO rpt_reader;


--
-- Name: DEFAULT PRIVILEGES FOR TABLES; Type: DEFAULT ACL; Schema: dsm; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA dsm GRANT SELECT ON TABLES TO rpt_reader;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA dsm GRANT ALL ON TABLES TO dix_dsm;


--
-- Name: DEFAULT PRIVILEGES FOR SEQUENCES; Type: DEFAULT ACL; Schema: etl; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA etl GRANT ALL ON SEQUENCES TO dix_etl;


--
-- Name: DEFAULT PRIVILEGES FOR TABLES; Type: DEFAULT ACL; Schema: etl; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA etl GRANT ALL ON TABLES TO dix_etl;


--
-- Name: DEFAULT PRIVILEGES FOR TABLES; Type: DEFAULT ACL; Schema: geo; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA geo GRANT ALL ON TABLES TO dix_geo;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA geo GRANT SELECT ON TABLES TO dix_ref;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA geo GRANT SELECT ON TABLES TO dix_dmg;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA geo GRANT SELECT ON TABLES TO rpt_reader;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA geo GRANT SELECT ON TABLES TO dix_dsm;


--
-- Name: DEFAULT PRIVILEGES FOR TABLES; Type: DEFAULT ACL; Schema: ref; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA ref GRANT ALL ON TABLES TO dix_ref;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA ref GRANT SELECT ON TABLES TO rpt_reader;


--
-- Name: DEFAULT PRIVILEGES FOR TABLES; Type: DEFAULT ACL; Schema: rpt; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA rpt GRANT ALL ON TABLES TO dix_rpt;


--
-- PostgreSQL database dump complete
--


-- ------------------------------------------------------------ finishing
SET search_path = public;
ALTER MATERIALIZED VIEW dmg.record_impacts OWNER TO dix_dmg;
ALTER MATERIALIZED VIEW dmg.record_dsi OWNER TO dix_dmg;
REFRESH MATERIALIZED VIEW dmg.record_impacts;
REFRESH MATERIALIZED VIEW dmg.record_dsi;

INSERT INTO sys.schema_migrations (version, checksum) VALUES
    ('001_service_schemas', '71c0f1ee3e56b9e5'),
    ('002_new_tables', 'c896c6b9229cbb7c'),
    ('003_embeddings', 'cc591b66a2e0fd9b'),
    ('004_damages_impacts', '548558837afbeea0'),
    ('005_reports_authoring', '2661e91565f67399'),
    ('006_records_date_statistics', '162c5e8e37d9a34a'),
    ('007_records_comments', 'e6a40dd9bfa07805'),
    ('008_etl_schema', '64ff90dd46befdfe'),
    ('009_hazard_events', 'e83c1619f4481c00'),
    ('010_headline_standard_effects', '5bff6544a5525133'),
    ('011_asset_kind', '0f9b9b69302d85db'),
    ('012_headline_overlaps', 'd30571fb76b11f4b'),
    ('013_reference_series', '875e0b84dd3fa1f3'),
    ('014_geography_indexes', 'e37ac100f69f4a53'),
    ('015_etl_direct_access', 'be0b21d0c9184adc'),
    ('016_record_dsi', '24ea4b5be06ea651'),
    ('017_translations', 'fb6f96c1b8d0c945'),
    ('018_translation_hazards', '40a5e9ff48c7d632'),
    ('019_dasymetric_schema', '6e3cc052473f24d2'),
    ('020_dsm_source_dates', '2c761edad6a53403'),
    ('021_etl_geo_aliases', 'c5dde345c3beb006'),
    ('022_housekeeping', 'ba372322f944a66d')
ON CONFLICT (version) DO NOTHING;
