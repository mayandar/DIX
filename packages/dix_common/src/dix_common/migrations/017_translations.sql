-- Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
-- Description: dix migration 017 - translated names of the catalogues shown to users
-- (multilanguage platform, 2026-11-19). The stored names stay the source of truth
-- (English for the standard catalogues, the source's language for a region's own
-- fields); a translation row gives the name in another language, and the APIs take
-- ?lang=xx and fall back to the stored name when there is none. One table per owning
-- schema (one writer per schema): dmg.translation (Damages: sectors and assets) and
-- ref.translation (Reference: references). A new language is only rows, e.g.
-- db/seeds/i18n_es.sql for Spanish.

CREATE TABLE IF NOT EXISTS dmg.translation (
    entity      varchar NOT NULL CHECK (entity IN ('sector', 'asset')),
    id          varchar NOT NULL,           -- dmg.sectors.id or dmg.assets.id
    lang        varchar NOT NULL CHECK (lang ~ '^[a-z]{2,3}(-[A-Za-z0-9]+)?$'),
    name        varchar NOT NULL,
    description text,
    PRIMARY KEY (entity, lang, id)
);
GRANT ALL ON dmg.translation TO dix_dmg;
GRANT SELECT ON dmg.translation TO rpt_reader;
COMMENT ON TABLE dmg.translation IS
    'Names of sectors and assets in other languages (?lang=xx on the Damages API; the stored name is the fallback)';

CREATE TABLE IF NOT EXISTS ref.translation (
    ref_id      varchar NOT NULL,           -- ref.reference.ref_id
    lang        varchar NOT NULL CHECK (lang ~ '^[a-z]{2,3}(-[A-Za-z0-9]+)?$'),
    name        varchar NOT NULL,
    description text,
    PRIMARY KEY (lang, ref_id)
);
GRANT ALL ON ref.translation TO dix_ref;
GRANT SELECT ON ref.translation TO rpt_reader;
COMMENT ON TABLE ref.translation IS
    'Names of references in other languages (?lang=xx on the Reference API; the stored name is the fallback)';
