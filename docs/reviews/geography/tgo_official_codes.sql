-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
-- Description: Togo (TGO) geography review, 2026-12-10: the official codes for the two prefectures the
-- 2026-12-03 upgrade (DIX_5 docs/reviews/geography/tgo_upgrade.sql) numbered by guess. The country's
-- files (DIX_5 data/togo, Communes/Commune_Togo: CODE_REGIO, CODE_PREFE, CODE_COMMU) number Savanes'
-- prefectures TONE 05, CINKASSE 10, KPENDJAL OUEST 15, KPENDJAL 20, OTI SUD 25, OTI 30, TANDJOARE 35,
-- and DIX codes are region + prefecture (+ commune), as DesInventar's. So:
--   KPENDJAL-OUEST 625 -> 615 (communes 6251, 6252 -> 6151, 6152)
--   OTI-SUD        640 -> 625 (communes 6401, 6402 -> 6251, 6252)
-- in that order (625 is freed before it is reused). Units keep their guuids, so records, reference
-- values and grid cells stay attached. Every other unit already has its official code, name, parent
-- and shape (checked 2026-12-10 against the files). DELTA uses these codes as national ids: its two
-- divisions and four communes are renamed the same way (DIX_ETL), and etl.delta_ids follows.
-- Run: psql -v ON_ERROR_STOP=1 -f tgo_official_codes.sql (one transaction; stops if the starting
-- state is not the expected one).

BEGIN;

DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM geo.layer_data
   WHERE (lay_id, trim(code), name) IN (('TGO_lev2', '625', 'KPENDJAL-OUEST'), ('TGO_lev2', '640', 'OTI-SUD'),
          ('TGO_lev3', '6251', 'KPENDJAL-OUEST 1'), ('TGO_lev3', '6252', 'KPENDJAL-OUEST 2'),
          ('TGO_lev3', '6401', 'OTI-SUD 1'), ('TGO_lev3', '6402', 'OTI-SUD 2'));
  IF n <> 6 THEN RAISE EXCEPTION 'expected the 6 units with their old codes, found %', n; END IF;
  SELECT count(*) INTO n FROM geo.layer_data WHERE lay_id LIKE 'TGO%' AND trim(code) IN ('615', '6151', '6152');
  IF n <> 0 THEN RAISE EXCEPTION 'codes 615 / 6151 / 6152 already in use (%)', n; END IF;
END $$;

-- KPENDJAL-OUEST first: frees 625, 6251, 6252
UPDATE geo.layer_data SET code = '615'  WHERE lay_id = 'TGO_lev2' AND trim(code) = '625'  AND name = 'KPENDJAL-OUEST';
UPDATE geo.layer_data SET code = '6151' WHERE lay_id = 'TGO_lev3' AND trim(code) = '6251' AND name = 'KPENDJAL-OUEST 1';
UPDATE geo.layer_data SET code = '6152' WHERE lay_id = 'TGO_lev3' AND trim(code) = '6252' AND name = 'KPENDJAL-OUEST 2';
-- then OTI-SUD
UPDATE geo.layer_data SET code = '625'  WHERE lay_id = 'TGO_lev2' AND trim(code) = '640'  AND name = 'OTI-SUD';
UPDATE geo.layer_data SET code = '6251' WHERE lay_id = 'TGO_lev3' AND trim(code) = '6401' AND name = 'OTI-SUD 1';
UPDATE geo.layer_data SET code = '6252' WHERE lay_id = 'TGO_lev3' AND trim(code) = '6402' AND name = 'OTI-SUD 2';

-- checks: the six official codes, every code unique within its level, every commune code its prefecture's + n
DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM geo.layer_data
   WHERE (lay_id, trim(code), name) IN (('TGO_lev2', '615', 'KPENDJAL-OUEST'), ('TGO_lev2', '625', 'OTI-SUD'),
          ('TGO_lev3', '6151', 'KPENDJAL-OUEST 1'), ('TGO_lev3', '6152', 'KPENDJAL-OUEST 2'),
          ('TGO_lev3', '6251', 'OTI-SUD 1'), ('TGO_lev3', '6252', 'OTI-SUD 2'));
  IF n <> 6 THEN RAISE EXCEPTION 'after: expected the 6 units with their official codes, found %', n; END IF;
  SELECT count(*) INTO n FROM (SELECT lay_id, trim(code) FROM geo.layer_data WHERE lay_id LIKE 'TGO%'
                                GROUP BY 1, 2 HAVING count(*) > 1) d;
  IF n <> 0 THEN RAISE EXCEPTION 'after: % duplicated codes', n; END IF;
  SELECT count(*) INTO n FROM geo.layer_data c JOIN geo.layer_data p ON p.guuid = left(c.guuid, 15)
   WHERE c.lay_id = 'TGO_lev3' AND left(trim(c.code), length(trim(p.code))) <> trim(p.code);
  IF n <> 0 THEN RAISE EXCEPTION 'after: % communes whose code does not start with their prefecture''s', n; END IF;
END $$;

COMMIT;
