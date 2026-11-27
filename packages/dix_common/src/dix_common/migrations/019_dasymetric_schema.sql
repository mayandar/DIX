-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
-- Description: dix migration 019 - schema dsm, written only by the Dasymetric
-- service (dix-dsm, port 9005). A land use / land cover raster (dsm.sources) is
-- summarised once on an H3 grid (dsm.grids): for every hexagon and every admin
-- unit it overlaps (the finest unit painted on each pixel), the hectares of each
-- land cover class (dsm.grid_cells). A layer (dsm.layers) is a grid plus a
-- weight per class (population -> built area, crops...): a value known per
-- admin unit is spread over the unit's hexagon pieces in proportion to their
-- weight. Weights are applied in SQL, so layers are cheap and need no raster.
-- Dasymetric reads geo (admin units and geometries); Reports may read dsm.

CREATE SCHEMA IF NOT EXISTS dsm;
COMMENT ON SCHEMA dsm IS 'dix Dasymetric service: H3 hexagon grids from land cover and the layers that spread values over them';

-- Role dix_dsm and its grants. On a server whose migrations run as a database owner without
-- CREATEROLE (deploy/README.md), create the role first as postgres; each step that is not allowed
-- is skipped with a notice, so the tables below are always created.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dix_dsm') THEN
        CREATE ROLE dix_dsm NOLOGIN;
    END IF;
EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'role dix_dsm not created (no CREATEROLE): create it as postgres and grant it by hand';
END $$;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dix_dsm') THEN
        GRANT USAGE, CREATE ON SCHEMA dsm TO dix_dsm;
        ALTER DEFAULT PRIVILEGES IN SCHEMA dsm GRANT ALL ON TABLES TO dix_dsm;
        GRANT USAGE ON SCHEMA geo TO dix_dsm;
        GRANT SELECT ON ALL TABLES IN SCHEMA geo TO dix_dsm;
        ALTER DEFAULT PRIVILEGES IN SCHEMA geo GRANT SELECT ON TABLES TO dix_dsm;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rpt_reader') THEN
        GRANT USAGE ON SCHEMA dsm TO rpt_reader;
        ALTER DEFAULT PRIVILEGES IN SCHEMA dsm GRANT SELECT ON TABLES TO rpt_reader;
    END IF;
EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'dasymetric grants skipped (not allowed): %', SQLERRM;
END $$;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dix_service')
       AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dix_dsm') THEN
        GRANT dix_service TO dix_dsm;
    END IF;
EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'dix_dsm not added to dix_service (not allowed)';
END $$;

-- Land cover rasters a grid was built from (a GeoTIFF / VRT on the service's disk).
CREATE TABLE IF NOT EXISTS dsm.sources (
    src_id        varchar PRIMARY KEY,
    name          varchar NOT NULL,
    path          varchar NOT NULL,
    scheme        varchar NOT NULL DEFAULT 'io-lulc',   -- raster codes -> classes (lulc.SCHEMES)
    year          smallint,
    resolution_m  real,
    bounds        double precision[],                   -- west, south, east, north (WGS84)
    notes         text,
    created_at    timestamptz NOT NULL DEFAULT now()
);

-- One H3 resolution over a region from one source.
CREATE TABLE IF NOT EXISTS dsm.grids (
    grid_id     varchar PRIMARY KEY,
    reg_id      varchar NOT NULL REFERENCES geo.region(region_id),
    src_id      varchar NOT NULL REFERENCES dsm.sources(src_id),
    h3_res      smallint NOT NULL CHECK (h3_res BETWEEN 0 AND 15),
    cells       integer,                               -- distinct hexagons
    pieces      integer,                               -- hexagon x admin unit rows
    units       integer,                               -- admin units with land cover
    area_ha     double precision,
    seconds     real,
    built_at    timestamptz NOT NULL DEFAULT now(),
    UNIQUE (reg_id, src_id, h3_res)
);

-- Hectares of each land cover class (lulc.CLASSES order: water, trees, flooded_vegetation, crops,
-- built_area, bare_ground, snow_ice, clouds, rangeland) in one hexagon x admin unit piece.
-- geo_id is the finest admin unit painted on those pixels: its ancestors are its prefixes.
CREATE TABLE IF NOT EXISTS dsm.grid_cells (
    grid_id   varchar NOT NULL REFERENCES dsm.grids(grid_id) ON DELETE CASCADE,
    h3        varchar(16) NOT NULL,
    geo_id    varchar NOT NULL,
    area_ha   real NOT NULL,                           -- hectares with land cover data (no data excluded)
    class_ha  real[] NOT NULL,
    PRIMARY KEY (grid_id, h3, geo_id)
);
CREATE INDEX IF NOT EXISTS grid_cells_geo_idx ON dsm.grid_cells (grid_id, geo_id varchar_pattern_ops);

-- A grid with a weight per class: what the dashboard's thematic map lists as a dasymetric layer.
CREATE TABLE IF NOT EXISTS dsm.layers (
    layer_id     varchar PRIMARY KEY,
    grid_id      varchar NOT NULL REFERENCES dsm.grids(grid_id) ON DELETE CASCADE,
    name         varchar NOT NULL,
    description  text,
    preset       varchar,                              -- lulc.PRESETS key, NULL for custom weights
    weights      jsonb NOT NULL,                       -- {class: weight}
    created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS layers_grid_idx ON dsm.layers (grid_id);

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dix_dsm') THEN
        GRANT ALL ON ALL TABLES IN SCHEMA dsm TO dix_dsm;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rpt_reader') THEN
        GRANT SELECT ON ALL TABLES IN SCHEMA dsm TO rpt_reader;
    END IF;
EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'dasymetric table grants skipped (not allowed): %', SQLERRM;
END $$;
