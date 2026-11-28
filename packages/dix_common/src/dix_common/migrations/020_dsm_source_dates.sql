-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
-- Description: dix migration 020 - the dates a dasymetric source's data covers (dsm.sources), shown
-- with the layer that disaggregates the map's values: a land cover map has its year (year), an
-- observation product such as OPERA DIST-ALERT the first and last day of its observations (for an
-- event window, the event date and the last day).

ALTER TABLE dsm.sources ADD COLUMN IF NOT EXISTS date_from date;
ALTER TABLE dsm.sources ADD COLUMN IF NOT EXISTS date_to date;
COMMENT ON COLUMN dsm.sources.date_from IS 'first day the data covers (NULL: the whole year)';
COMMENT ON COLUMN dsm.sources.date_to IS 'last day the data covers (NULL: the whole year)';
