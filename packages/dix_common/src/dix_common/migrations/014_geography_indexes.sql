-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
-- Description: dix migration 014 - indexes on geo.layer_data (Geography).
-- The table only had its primary key (guuid) and the geometry index, so listing a
-- layer's units (admin level, counts per level) and a unit's children read all of it.

CREATE INDEX IF NOT EXISTS layer_data_lay_idx ON geo.layer_data (lay_id);
CREATE INDEX IF NOT EXISTS layer_data_parent_idx ON geo.layer_data (guuid_parent);
