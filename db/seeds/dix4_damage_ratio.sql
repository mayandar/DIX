-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
-- Description: DIX_4's DaLA damage ratio (DIX public.reference 'damage_ratio' and its one
-- ref_items row, copied 2026-11-17): the average share of a damaged (not destroyed) asset's
-- value that is lost, 0.2 for Colombia over 2005-2030. The $REF('damage_ratio', ...) lookup of
-- the "Economic Damage" function (db/seeds/dix4_functions.sql, fnc 1001) multiplies by it, so the
-- value stays a fraction (0.2 = 20 %), stored with metric 'rate' (DIX_4 said 'percentage', which
-- dix uses for 0-100 values). National value: applies equally to departments and municipalities.
-- Idempotent: re-running replaces the dataset's values and links the function input.
--   psql -U postgres -d my-dix -v ON_ERROR_STOP=1 -f db/seeds/dix4_damage_ratio.sql

BEGIN;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM geo.layer_data WHERE lay_id = 'COL_country') THEN
        RAISE EXCEPTION 'COL country unit not found in geo.layer_data - load Colombia''s geography first';
    END IF;
END $$;

INSERT INTO ref.reference (ref_id, name, description, reftype, citation, status, metric,
                           aggre_function, disagg_function, update_frequency, regions)
VALUES
    ('damage_ratio', 'Damage ratio',
     'Average damage ratio (DaLA): share of the replacement value lost by a damaged, not destroyed, asset, as a fraction (0.2 = 20 %). Used by the Economic Damage function: damaged loss = unit price x damage ratio x damaged count. National value for Colombia, 2005-2030, applies equally to departments and municipalities. Copied from DIX_4.',
     'economic', 'DaLa', NULL, 'rate', NULL, 'equal', NULL, 'COL')
ON CONFLICT (ref_id) DO UPDATE SET
    name = EXCLUDED.name, description = EXCLUDED.description, reftype = EXCLUDED.reftype,
    citation = EXCLUDED.citation, status = EXCLUDED.status, metric = EXCLUDED.metric,
    aggre_function = EXCLUDED.aggre_function, disagg_function = EXCLUDED.disagg_function,
    update_frequency = EXCLUDED.update_frequency, regions = EXCLUDED.regions;

INSERT INTO ref.ref_regions (ref_id, region_id) VALUES ('damage_ratio', 'COL')
ON CONFLICT DO NOTHING;

DELETE FROM ref.ref_items WHERE ref_id = 'damage_ratio';

INSERT INTO ref.ref_items (refit_id, ref_id, geogra_id, year_ini, year_end, months, value, categories)
SELECT 'b54e7e47-75da-4e66-a5cf-b12b0783aae5', 'damage_ratio', guuid, 2005, 2030, NULL, 0.2, NULL
FROM geo.layer_data WHERE lay_id = 'COL_country' LIMIT 1;

INSERT INTO rpt.rp_function_inputs (funref_id, fnc_id, ref_id)
SELECT '1001_damage_ratio', '1001', 'damage_ratio'
WHERE EXISTS (SELECT 1 FROM rpt.rp_functions WHERE fnc_id = '1001')
ON CONFLICT (funref_id) DO NOTHING;

COMMIT;
