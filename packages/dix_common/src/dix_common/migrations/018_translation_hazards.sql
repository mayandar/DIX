-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
-- Description: dix migration 018 - hazards in the multilanguage support: dmg.translation
-- (migration 017) also holds the HIPs names (entity 'hazard', id = dmg.groups.id). Only the
-- short name is stored; the full path ("Type/Cluster/Hazard") is rebuilt from the translated
-- names of the hazard and its ancestors.

ALTER TABLE dmg.translation DROP CONSTRAINT IF EXISTS translation_entity_check;
ALTER TABLE dmg.translation ADD CONSTRAINT translation_entity_check
    CHECK (entity IN ('sector', 'asset', 'hazard'));
COMMENT ON TABLE dmg.translation IS
    'Names of sectors, assets and hazards (HIPs) in other languages (?lang=xx on the Damages API; the stored name is the fallback)';
