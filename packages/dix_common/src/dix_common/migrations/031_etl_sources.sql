-- Copyright UNDRR 2026. Delta importation middleware. Designed by Mario Yandar. Licensed GPL-3.0-or-later
-- Description: dix migration 031 - extra DesInventar databases of a region (DIX_ETL): a subnational
-- database (a state of India, a city of Nigeria) is imported into its country's region, under the
-- country's admin structure. base_level is the DIX admin level of the source's first level; code_map
-- turns source unit codes into the codes of existing DIX units (a state, an LGA) - those units are
-- not created again, their children hang from them and the cards that name them are placed there.

CREATE TABLE IF NOT EXISTS etl.sources (
    region_id   varchar NOT NULL REFERENCES etl.regions(region_id) ON DELETE CASCADE,
    di_country  varchar NOT NULL,              -- DesInventar database code (e.g. 033, ng_oy)
    base_level  integer NOT NULL DEFAULT 1 CHECK (base_level BETWEEN 1 AND 5),
    code_map    jsonb   NOT NULL DEFAULT '{}', -- {"<source code>": "<DIX unit code>"}
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (region_id, di_country)
);
COMMENT ON TABLE etl.sources IS 'Extra DesInventar databases imported into a region (subnational databases)';
GRANT ALL ON etl.sources TO dix_etl;
