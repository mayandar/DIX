-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
-- Description: dix migration 013 - sub-yearly reference values (Reference).
-- ref.ref_items holds one value per place and year; ref.ref_series holds a value
-- per place and period (pentad, dekad, day, month...) starting at date_ini and
-- lasting `days` days, e.g. CHIRPS v3 rainfall per municipality and pentad.
-- Also indexes ref.ref_items by reference (7 M rows, only a primary key on refit_id).

CREATE TABLE IF NOT EXISTS ref.ref_series (
    ref_id     varchar  NOT NULL REFERENCES ref.reference(ref_id) ON DELETE CASCADE,
    geogra_id  varchar  NOT NULL REFERENCES geo.layer_data(guuid),
    date_ini   date     NOT NULL,                -- first day of the period
    days       smallint NOT NULL CHECK (days > 0), -- period length (pentads: 5, or 3-6 for the month's last)
    value      real,
    PRIMARY KEY (ref_id, geogra_id, date_ini)
);
CREATE INDEX IF NOT EXISTS ref_series_date_idx ON ref.ref_series (ref_id, date_ini);
COMMENT ON TABLE ref.ref_series IS 'Reference system - values per admin unit and sub-yearly period (date_ini, days)';

CREATE INDEX IF NOT EXISTS ref_items_ref_idx ON ref.ref_items (ref_id, geogra_id);

GRANT ALL ON ref.ref_series TO dix_ref;
GRANT SELECT ON ref.ref_series TO rpt_reader;
