-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
-- Description: my-dix only. Removes the level-1 units DIX_ETL geography created for 16 Pacific
-- regions: DesInventar serves them all the shared Pacific database (PIC_geography.shp), so each
-- got the 23 Pacific countries as its level 1. The country unit of each region is kept.
--   psql -U postgres -d my-dix -v ON_ERROR_STOP=1 -f db/fixes/2026-10-30_dix_pacific_units.sql

BEGIN;

CREATE TEMP TABLE pacific_layers ON COMMIT DROP AS
SELECT lay_id FROM geo.layers
 WHERE lay_id IN ('GUM_lev1','MHL_lev1','MNP_lev1','NCL_lev1','NIU_lev1','NRU_lev1','PLW_lev1','PNG_lev1',
                  'PYF_lev1','SLB_lev1','TKL_lev1','TON_lev1','TUV_lev1','VUT_lev1','WLF_lev1','WSM_lev1');

DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM geo.layer_data d
   WHERE d.lay_id IN (SELECT lay_id FROM pacific_layers)
     AND (EXISTS (SELECT 1 FROM geo.layer_data c WHERE c.guuid_parent = d.guuid)
       OR EXISTS (SELECT 1 FROM dmg.georecord g WHERE g.geogra_id = d.guuid)
       OR EXISTS (SELECT 1 FROM dmg.layer_group g WHERE g.geo_id = d.guuid)
       OR EXISTS (SELECT 1 FROM ref.ref_items g WHERE g.geogra_id = d.guuid)
       OR EXISTS (SELECT 1 FROM geo.laydata_edges e WHERE d.guuid IN (e.gsource, e.gtarget)));
  IF n > 0 THEN
    RAISE EXCEPTION '% Pacific level-1 units are referenced (children, records, groups, references, edges) - nothing deleted', n;
  END IF;
END $$;

DELETE FROM geo.layer_data WHERE lay_id IN (SELECT lay_id FROM pacific_layers);
DELETE FROM geo.layers WHERE lay_id IN (SELECT lay_id FROM pacific_layers);

COMMIT;
