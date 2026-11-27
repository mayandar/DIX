-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
-- Description: Inflation fix for DIX (DIX_4 database). The `inflation`
-- reference had every Colombia year twice, in percent (25.9) and as a
-- fraction (0.259); Laos is in percent only, like the cited IMF source
-- (PCPIPCH). Function 1000 (Future value) averaged that mixed series and
-- compounded it as a fraction: (1 + avg)^years gave values like 4.6e42.
-- Fix: keep percent everywhere (drop the 52 fraction twins) and divide the
-- average by 100 in the formula. Undo: 2026-10-29_inflation_restore.sql.
-- Run with: psql -U postgres -d DIX -v ON_ERROR_STOP=1 -f db/fixes/2026-10-29_inflation_fix.sql

BEGIN;

-- a fraction row goes only when the same place and year also has its percent twin
DELETE FROM ref_items f
WHERE f.ref_id = 'inflation' AND f.value < 1
  AND EXISTS (SELECT 1 FROM ref_items p
              WHERE p.ref_id = 'inflation' AND p.geogra_id = f.geogra_id AND p.year_ini = f.year_ini
                AND abs(p.value - f.value * 100) < 0.001);

UPDATE ref_functions
SET formula = replace(formula::text, '"@(avg(lookups.regionalInflationSeries))"',
                      '"@(avg(lookups.regionalInflationSeries) / 100)"')::json
WHERE fnc_id = '1000' AND formula::text LIKE '%"@(avg(lookups.regionalInflationSeries))"%';

-- one inflation value per place and year, and the formula changed: else roll back
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM ref_items WHERE ref_id = 'inflation' GROUP BY geogra_id, year_ini HAVING count(*) > 1) THEN
        RAISE EXCEPTION 'inflation still has duplicate years';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM ref_functions WHERE fnc_id = '1000' AND formula::text LIKE '%regionalInflationSeries) / 100)%') THEN
        RAISE EXCEPTION 'function 1000 formula not updated';
    END IF;
END $$;

COMMIT;
