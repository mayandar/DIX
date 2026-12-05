-- Copyright UNDRR 2026. Delta importation middleware. Designed by Mario Yandar. Licensed GPL-3.0-or-later
-- Description: dix migration 021 - DIX_ETL geography code aliases (from DIX_5 migration 020, 2026-11-30).
-- A DesInventar place code that was merged into another DIX unit in a geography review (a duplicate
-- of a place under a second code, e.g. GMB; the shifted levels of KNA) keeps resolving: the datacards
-- import places a card with that code on the alias's unit, and the geography import does not add the
-- code back as a unit. level = DIX admin level (1 = DesInventar level 0, as in geo.layers <REG>_lev<n>).

CREATE TABLE IF NOT EXISTS etl.geo_aliases (
    region_id   varchar NOT NULL,
    level       int NOT NULL CHECK (level BETWEEN 1 AND 6),
    code        varchar NOT NULL,           -- the DesInventar code at that level
    geo_id      varchar NOT NULL,           -- geo.layer_data.guuid it resolves to (any level)
    note        text,
    PRIMARY KEY (region_id, level, code)
);
GRANT ALL ON etl.geo_aliases TO dix_etl;
COMMENT ON TABLE etl.geo_aliases IS
    'DesInventar place codes merged into another unit: datacards resolve to geo_id, geography imports skip the code';
