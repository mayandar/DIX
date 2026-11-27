-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
-- Description: my-dix only. Removes duplicate records imported from DesInventar: the same card
-- entered more than once in DesInventar, each time with a new uu_id (same card_version = MD5 of
-- the whole card without its id, in the same region). One record per group is kept: the first
-- created, then the lowest rec_uuid. Stops if a duplicate was sent to DELTA or edited in DIX.
--   psql -U postgres -d my-dix -v ON_ERROR_STOP=1 -f db/fixes/2026-10-31_dix_duplicate_records.sql

BEGIN;

CREATE TEMP TABLE dup_records ON COMMIT DROP AS
SELECT rec_uuid FROM (
    SELECT rec_uuid, row_number() OVER (PARTITION BY reg_id, card_version ORDER BY created, rec_uuid) AS rn
      FROM dmg.records) r
 WHERE rn > 1;

DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM dup_records d
   WHERE EXISTS (SELECT 1 FROM etl.delta_ids i WHERE split_part(i.local_id, '|', 1) = d.rec_uuid)
      OR EXISTS (SELECT 1 FROM etl.transfer_log t WHERE t.record_id = d.rec_uuid)
      OR EXISTS (SELECT 1 FROM dmg.records r WHERE r.rec_uuid = d.rec_uuid AND r.updated > r.created + interval '1 day');
  IF n > 0 THEN
    RAISE EXCEPTION '% duplicate records were sent to DELTA or edited in DIX - nothing deleted', n;
  END IF;
END $$;

DELETE FROM dmg.damages      WHERE record_id IN (SELECT rec_uuid FROM dup_records);
DELETE FROM dmg.disruptions  WHERE record_id IN (SELECT rec_uuid FROM dup_records);
DELETE FROM dmg.sectrecord   WHERE record_id IN (SELECT rec_uuid FROM dup_records);
DELETE FROM dmg.human        WHERE record_id IN (SELECT rec_uuid FROM dup_records);
DELETE FROM dmg.georecord    WHERE record_id IN (SELECT rec_uuid FROM dup_records);
DELETE FROM dmg.groupsrecord WHERE record_id IN (SELECT rec_uuid FROM dup_records);
DELETE FROM dmg.records      WHERE rec_uuid  IN (SELECT rec_uuid FROM dup_records);

COMMIT;

REFRESH MATERIALIZED VIEW dmg.record_impacts;
