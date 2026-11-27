-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
-- Description: DIX_4's formula functions (DIX public.ref_functions, 6 rows, copied 2026-11-17)
-- for Reports scenarios: Future value, Economic Damage (DaLa), Economic Loss - Workdays (empty
-- formula in DIX_4), Area and Volume units conversors, SFM Target A. Formulas are verbatim; their
-- $REF lookups name DIX_4 references (inflation, dwelling_prices, damage_ratio, population) that
-- my-dix does not have yet, so those functions need the references, or an edit of the $REF ids,
-- before they can run. Function inputs (rpt.rp_function_inputs) are linked only where the
-- reference exists. Idempotent: re-running updates the rows by fnc_id.
--   psql -U postgres -d my-dix -v ON_ERROR_STOP=1 -f db/seeds/dix4_functions.sql

BEGIN;

INSERT INTO rpt.rp_functions (fnc_id, name, description, formula, author, citation, disclaimer)
VALUES
    ('1000', 'Future value',
     'Is the value of a current sum of money or stream of cash flows at a specified date in the future, given an assumed rate of return or interest rate. It reflects the time value of money, which holds that a sum of money has different value at different points in time because it can earn a return if invested.',
     '{"inputs": {"presentValue": "@($ARG(''economic''))", "spatialId": "@($ARG(''geoid''))", "startYear": "@($ARG(''year''))", "currentYear": "@(system.currentYear)"}, "lookups": {"regionalInflationSeries": "@($REF(''inflation'', inputs.spatialId,[inputs.startYear..inputs.currentYear]))"}, "intermediateMetrics": {"timeHorizonYears": "@(inputs.currentYear - inputs.startYear)", "averageInflationRate": "@(avg(lookups.regionalInflationSeries))"}, "finalCalculations": {"futureValue": "@(inputs.presentValue * pow(1 + intermediateMetrics.averageInflationRate, intermediateMetrics.timeHorizonYears))", "growthFactor": "@(pow(1 + intermediateMetrics.averageInflationRate, intermediateMetrics.timeHorizonYears))"}}'::json,
     'undrr', 'https://en.wikipedia.org/wiki/Future_value', NULL),
    ('1001', 'Economic Damage',
     'Economic assessment of Damages using DaLa methodology',
     '{"inputs": {"temporalId": "@($ARG(''year''))", "spatialId": "@($ARG(''geoid''))", "destroyedCount": "@($ARG(''destroyed''))", "damagedCount": "@($ARG(''damaged''))"}, "lookups": {"unitPrice": "@($REF(''dwelling_prices'', inputs.spatialId, inputs.temporalId))", "damageRatio": "@($REF(''damage_ratio'', inputs.spatialId, inputs.temporalId))"}, "intermediateMetrics": {"destroyedLoss": "@(lookups.unitPrice * inputs.destroyedCount)", "damagedLoss": "@(lookups.unitPrice * lookups.damageRatio * inputs.damagedCount)"}, "finalCalculations": {"totalLoss": "@(intermediateMetrics.destroyedLoss + intermediateMetrics.damagedLoss)"}}'::json,
     'undrr', 'DaLa', NULL),
    ('1002', 'Economic Loss - Workdays',
     'Economic assessment of Losses',
     '{}'::json,
     'undrr', 'PDNA', NULL),
    ('1003', 'Area units conversor',
     'Conversion of Area Units: Square Meters (m²)
Square Kilometers (km²)
Hectares
Square Miles (mi²)
Acres
Square Feet (ft²)
Square Yards (yd²)
',
     '{"inputs": {"sourceValue": "@($ARG(''areaValue''))", "sourceUnit": "@($ARG(''sourceUnit''))"}, "lookups": {"conversionFactors": {"sq_m": {"toM2": 1, "fromM2": 1}, "sq_km": {"toM2": 1000000, "fromM2": 1e-06}, "hectare": {"toM2": 10000, "fromM2": 0.0001}, "sq_mi": {"toM2": 2589988.110336, "fromM2": 3.8610215854245e-07}, "acre": {"toM2": 4046.8564224, "fromM2": 0.00024710538146717}, "sq_ft": {"toM2": 0.09290304, "fromM2": 10.76391041671}, "sq_yd": {"toM2": 0.83612736, "fromM2": 1.1959900463011}}}, "intermediateMetrics": {"baseSquareMeters": "@(inputs.sourceValue * lookups.conversionFactors[inputs.sourceUnit].toM2)"}, "finalCalculations": {"squareMeters": "@(intermediateMetrics.baseSquareMeters * lookups.conversionFactors[''sq_m''].fromM2)", "squareKilometers": "@(intermediateMetrics.baseSquareMeters * lookups.conversionFactors[''sq_km''].fromM2)", "hectares": "@(intermediateMetrics.baseSquareMeters * lookups.conversionFactors[''hectare''].fromM2)", "squareMiles": "@(intermediateMetrics.baseSquareMeters * lookups.conversionFactors[''sq_mi''].fromM2)", "acres": "@(intermediateMetrics.baseSquareMeters * lookups.conversionFactors[''acre''].fromM2)", "squareFeet": "@(intermediateMetrics.baseSquareMeters * lookups.conversionFactors[''sq_ft''].fromM2)", "squareYards": "@(intermediateMetrics.baseSquareMeters * lookups.conversionFactors[''sq_yd''].fromM2)"}}'::json,
     'undrr', 'Areas units conversion', NULL),
    ('1004', 'Volume units conversor',
     'Volume units conversor: Liters (L)
Cubic Meters (m³)
Cubic Feet (ft³)
Cubic Yards (yd³)
Gallons (gal)
Barrels (bbl)
',
     '{"inputs": {"sourceValue": "@($ARG(''volumeValue''))", "sourceUnit": "@($ARG(''sourceUnit''))"}, "lookups": {"conversionFactors": {"liter": {"toLiters": 1, "fromLiters": 1}, "cubic_meter": {"toLiters": 1000, "fromLiters": 0.001}, "cubic_feet": {"toLiters": 28.316846592, "fromLiters": 0.0353146667214886}, "cubic_yard": {"toLiters": 764.554857984, "fromLiters": 0.0013079506193144}, "gallon": {"toLiters": 3.785411784, "fromLiters": 0.26417205235815}, "barrel": {"toLiters": 158.987294928, "fromLiters": 0.0062898107704321}}}, "intermediateMetrics": {"baseLiters": "@(inputs.sourceValue * lookups.conversionFactors[inputs.sourceUnit].toLiters)"}, "finalCalculations": {"liters": "@(intermediateMetrics.baseLiters * lookups.conversionFactors[''liter''].fromLiters)", "cubicMeters": "@(intermediateMetrics.baseLiters * lookups.conversionFactors[''cubic_meter''].fromLiters)", "cubicFeet": "@(intermediateMetrics.baseLiters * lookups.conversionFactors[''cubic_feet''].fromLiters)", "cubicYards": "@(intermediateMetrics.baseLiters * lookups.conversionFactors[''cubic_yard''].fromLiters)", "gallons": "@(intermediateMetrics.baseLiters * lookups.conversionFactors[''gallon''].fromLiters)", "barrels": "@(intermediateMetrics.baseLiters * lookups.conversionFactors[''barrel''].fromLiters)"}}'::json,
     'undrr', 'Volume units conversion', NULL),
    ('fnc_7ad7f3269a', 'SFM Target A',
     NULL,
     '{"inputs": {"year": "@($ARG(''year''))", "geoid": "@($ARG(''geoid''))", "deaths": "@($ARG(''deaths''))", "missings": "@($ARG(''missings''))"}, "lookups": {"population": "@($REF(''population'', inputs.geoid, inputs.year))"}, "intermediateMetrics": {"metric": "@((inputs.deaths + inputs.missings) * 100000 / lookups.population)"}, "finalCalculations": {"result": "@(intermediateMetrics.metric)"}}'::json,
     'undrr', 'sfm', NULL)
ON CONFLICT (fnc_id) DO UPDATE SET
    name = EXCLUDED.name, description = EXCLUDED.description, formula = EXCLUDED.formula,
    author = EXCLUDED.author, citation = EXCLUDED.citation, disclaimer = EXCLUDED.disclaimer;

INSERT INTO rpt.rp_function_inputs (funref_id, fnc_id, ref_id)
SELECT '1000_inflation', '1000', 'inflation'
WHERE EXISTS (SELECT 1 FROM ref.reference WHERE ref_id = 'inflation')
ON CONFLICT (funref_id) DO NOTHING;

COMMIT;
