-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
-- Description: dix migration 015 - DIX_ETL (dix-etl) works on the database
-- directly, with no DIX service running: it writes regions, admin layers and
-- units in geo, and effects, HIPs join rules, records and their children in
-- dmg (it used to go through the Geography and Damages APIs). Role dix_etl
-- gets those rights: explicit grants on the three geo tables it writes, and
-- membership of dix_dmg, which it needs to refresh dmg.record_impacts (a
-- materialized view can only be refreshed by its owner, dix_dmg).

GRANT USAGE ON SCHEMA geo TO dix_etl;
GRANT SELECT, INSERT, UPDATE ON geo.region, geo.layers, geo.layer_data TO dix_etl;
GRANT dix_dmg TO dix_etl;
