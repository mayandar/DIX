-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
-- Description: Reference datasets for Colombia - legal minimum wage per year
-- 1978-2026 (daily and monthly, COP), one value per year at country level,
-- with the government decree stored in ref_items.categories. Monthly values
-- and decrees from Estrategias Tributarias (https://www.estrategiastributarias.com/content/salario-minimo-legal,
-- retrieved 2026-11-03); daily = monthly / 30, rounded to the cent. Idempotent:
-- re-running replaces both datasets' values. Requires the dix schema and
-- the COL country unit in geo.layer_data (lay_id COL_country).
--   psql -U postgres -d my-dix -v ON_ERROR_STOP=1 -f db/seeds/col_minimum_wage.sql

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
    ('col_min_wage_daily', 'Colombia: salario mínimo diario',
     'Salario mínimo legal diario en pesos colombianos (COP) corrientes, fijado por decreto del Gobierno Nacional para cada año (diario = mensual / 30). Valor nacional: aplica igual a todos los departamentos y municipios.',
     'economic', 'Decretos del Gobierno Nacional de Colombia sobre el salario mínimo legal (ver categories.decree por año); valores mensuales tomados de Estrategias Tributarias, https://www.estrategiastributarias.com/content/salario-minimo-legal (consultado el 3 de noviembre de 2026)',
     'official', 'monetary', NULL, 'equal', 'annual', 'COL'),
    ('col_min_wage_monthly', 'Colombia: salario mínimo mensual',
     'Salario mínimo legal mensual en pesos colombianos (COP) corrientes, fijado por decreto del Gobierno Nacional para cada año. Valor nacional: aplica igual a todos los departamentos y municipios.',
     'economic', 'Decretos del Gobierno Nacional de Colombia sobre el salario mínimo legal (ver categories.decree por año); valores mensuales tomados de Estrategias Tributarias, https://www.estrategiastributarias.com/content/salario-minimo-legal (consultado el 3 de noviembre de 2026)',
     'official', 'monetary', NULL, 'equal', 'annual', 'COL')
ON CONFLICT (ref_id) DO UPDATE SET
    name = EXCLUDED.name, description = EXCLUDED.description, reftype = EXCLUDED.reftype,
    citation = EXCLUDED.citation, status = EXCLUDED.status, metric = EXCLUDED.metric,
    aggre_function = EXCLUDED.aggre_function, disagg_function = EXCLUDED.disagg_function,
    update_frequency = EXCLUDED.update_frequency, regions = EXCLUDED.regions;

INSERT INTO ref.ref_regions (ref_id, region_id) VALUES
    ('col_min_wage_daily', 'COL'), ('col_min_wage_monthly', 'COL')
ON CONFLICT DO NOTHING;

DELETE FROM ref.ref_items WHERE ref_id IN ('col_min_wage_daily', 'col_min_wage_monthly');

WITH country AS (
    SELECT guuid FROM geo.layer_data WHERE lay_id = 'COL_country' LIMIT 1
),
wage (year, daily_cop, monthly_cop, decree) AS (VALUES
    (1978, 86.00, 2580.00, 'Decreto 02371 de 1977'),
    (1979, 115.00, 3450.00, 'Decreto 02831 de 1978'),
    (1980, 150.00, 4500.00, 'Decreto 03189 de 1979'),
    (1981, 190.00, 5700.00, 'Decreto 03463 de 1980'),
    (1982, 247.00, 7410.00, 'Decreto 03687 de 1981'),
    (1983, 308.70, 9261.00, 'Decreto 03713 de 1982'),
    (1984, 376.60, 11298.00, 'Decreto 03506 de 1983'),
    (1985, 451.93, 13558.00, 'Decreto 00001 de 1985'),
    (1986, 560.37, 16811.00, 'Decreto 03754 de 1985'),
    (1987, 683.67, 20510.00, 'Decreto 03732 de 1986'),
    (1988, 854.57, 25637.00, 'Decreto 02545 de 1987'),
    (1989, 1085.33, 32560.00, 'Decreto 02662 de 1988'),
    (1990, 1367.50, 41025.00, 'Decreto 03000 de 1989'),
    (1991, 1724.00, 51720.00, 'Decreto 03074 de 1990'),
    (1992, 2173.00, 65190.00, 'Decreto 02867 de 1991'),
    (1993, 2717.00, 81510.00, 'Decreto 02061 de 1992'),
    (1994, 3290.00, 98700.00, 'Decreto 02548 de 1993'),
    (1995, 3964.47, 118934.00, 'Decreto 02872 de 1994'),
    (1996, 4737.50, 142125.00, 'Decreto 02310 de 1995'),
    (1997, 5733.50, 172005.00, 'Decreto 02334 de 1996'),
    (1998, 6794.20, 203826.00, 'Decreto 03106 de 1997'),
    (1999, 7882.00, 236460.00, 'Decreto 02560 de 1998'),
    (2000, 8670.00, 260100.00, 'Decreto 02647 de 1999'),
    (2001, 9533.33, 286000.00, 'Decreto 02579 de 2000'),
    (2002, 10300.00, 309000.00, 'Decreto 02910 de 2001'),
    (2003, 11066.67, 332000.00, 'Decreto 03232 de 2002'),
    (2004, 11933.33, 358000.00, 'Decreto 03770 de 2003'),
    (2005, 12716.67, 381500.00, 'Decreto 04360 de 2004'),
    (2006, 13600.00, 408000.00, 'Decreto 04686 de 2005'),
    (2007, 14456.67, 433700.00, 'Decreto 04580 de 2006'),
    (2008, 15383.33, 461500.00, 'Decreto 04965 de 2007'),
    (2009, 16563.33, 496900.00, 'Decreto 04868 de 2008'),
    (2010, 17166.67, 515000.00, 'Decreto 05053 de 2009'),
    (2011, 17853.33, 535600.00, 'Decreto 00033 de 2010'),
    (2012, 18890.00, 566700.00, 'Decreto 04919 de 2011'),
    (2013, 19650.00, 589500.00, 'Decreto 02738 de 2012'),
    (2014, 20533.33, 616000.00, 'Decreto 03068 de 2013'),
    (2015, 21478.33, 644350.00, 'Decreto 02731 de 2014'),
    (2016, 22981.83, 689455.00, 'Decreto 02552 de 2015'),
    (2017, 24590.57, 737717.00, 'Decreto 02209 de 2016'),
    (2018, 26041.40, 781242.00, 'Decreto 02269 de 2017'),
    (2019, 27603.87, 828116.00, 'Decreto 02451 de 2018'),
    (2020, 29260.10, 877803.00, 'Decreto 02360 de 2019'),
    (2021, 30284.20, 908526.00, 'Decreto 01785 de 2020'),
    (2022, 33333.33, 1000000.00, 'Decreto 01724 de 2021'),
    (2023, 38666.67, 1160000.00, 'Decreto 02613 de 2022'),
    (2024, 43333.33, 1300000.00, 'Decreto 02292 de 2023'),
    (2025, 47500.00, 1425000.00, 'Decreto 01572 de 2024'),
    (2026, 58363.50, 1750905.00, 'Decreto 01469 de 2025; Decreto 00159 19-02-25 (Fija Transitoriamente el Salario Mínimo)')
)
INSERT INTO ref.ref_items (refit_id, ref_id, geogra_id, year_ini, year_end, value, categories)
SELECT gen_random_uuid()::text, d.ref_id, c.guuid, w.year, w.year, d.value, json_build_object('decree', w.decree, 'currency', 'COP')
FROM wage w
CROSS JOIN country c
CROSS JOIN LATERAL (VALUES ('col_min_wage_daily', w.daily_cop), ('col_min_wage_monthly', w.monthly_cop)) AS d(ref_id, value);

COMMIT;
