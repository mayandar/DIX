-- Copyright OSSO Foundation 2026. Designed by Mario Yandar
-- Description: dix migration 007 - dmg.records.comments, the datacard
-- comments the DiX ETL stores in DIX (missing from databases built from the
-- clean schema; kept when DIX already has it). Written by the ETL through
-- PUT /dmg/v1/records/{id}.

ALTER TABLE dmg.records ADD COLUMN IF NOT EXISTS comments text;
