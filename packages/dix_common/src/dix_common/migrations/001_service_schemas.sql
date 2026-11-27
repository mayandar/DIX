-- Copyright OSSO Foundation 2026. Designed by Mario Yandar
-- Description: dix migration 001 - moves every DIX_4 table out of
-- `public` into one schema per owning service (geo, ref, dmg, rpt),
-- renames the formula tables for Reports, leaves updatable compatibility
-- views in `public` under the old names (so DIX_4 and the DiX ETL keep
-- working unchanged), and creates the service roles and grants:
-- each service writes only its own schema; Reference and Damages read
-- `geo`; Reports reads everything through `rpt_reader`.

-- ------------------------------------------------------------- schemas
CREATE SCHEMA IF NOT EXISTS geo;
CREATE SCHEMA IF NOT EXISTS ref;
CREATE SCHEMA IF NOT EXISTS dmg;
CREATE SCHEMA IF NOT EXISTS rpt;
CREATE SCHEMA IF NOT EXISTS sys;

COMMENT ON SCHEMA geo IS 'dix Geography service: regions, layers, admin hierarchy (guuid prefix tree)';
COMMENT ON SCHEMA ref IS 'dix Reference service: reference datasets and values per geography and year';
COMMENT ON SCHEMA dmg IS 'dix Damages service: records, impacts, HIPs catalogue';
COMMENT ON SCHEMA rpt IS 'dix Reports service: reports, formulas, calculators, analytics, AI runs';
COMMENT ON SCHEMA sys IS 'dix shared system tables: migrations, API keys';

-- -------------------------------------------------- move tables (+ old -> new name)
DO $$
DECLARE
    m record;
BEGIN
    FOR m IN
        SELECT * FROM (VALUES
            ('region',           'geo', 'region'),
            ('layer_type',       'geo', 'layer_type'),
            ('layers',           'geo', 'layers'),
            ('layer_data',       'geo', 'layer_data'),
            ('laydata_edges',    'geo', 'laydata_edges'),
            ('reference',        'ref', 'reference'),
            ('ref_items',        'ref', 'ref_items'),
            ('catalogue',        'dmg', 'catalogue'),
            ('groups',           'dmg', 'groups'),
            ('groups_edges',     'dmg', 'groups_edges'),
            ('layer_group',      'dmg', 'layer_group'),
            ('sectors',          'dmg', 'sectors'),
            ('assets',           'dmg', 'assets'),
            ('humaneff',         'dmg', 'humaneff'),
            ('regeffects',       'dmg', 'regeffects'),
            ('records',          'dmg', 'records'),
            ('georecord',        'dmg', 'georecord'),
            ('groupsrecord',     'dmg', 'groupsrecord'),
            ('sectrecord',       'dmg', 'sectrecord'),
            ('damages',          'dmg', 'damages'),
            ('human',            'dmg', 'human'),
            ('disruptions',      'dmg', 'disruptions'),
            ('transfer_log',     'dmg', 'transfer_log'),
            ('reports',          'rpt', 'reports'),
            ('rpsections',       'rpt', 'rpsections'),
            ('rpqueries',        'rpt', 'rpqueries'),
            ('rpresults',        'rpt', 'rpresults'),
            ('rpscenarios',      'rpt', 'rpscenarios'),
            ('rpscen_details',   'rpt', 'rpscen_details'),
            ('rpcitations',      'rpt', 'rpcitations'),
            ('ref_functions',    'rpt', 'rp_functions'),
            ('ref_func_details', 'rpt', 'rp_function_inputs')
        ) AS t(old_name, target_schema, new_name)
    LOOP
        IF to_regclass(format('public.%I', m.old_name)) IS NOT NULL
           AND (SELECT relkind FROM pg_class WHERE oid = to_regclass(format('public.%I', m.old_name))) = 'r' THEN
            EXECUTE format('ALTER TABLE public.%I SET SCHEMA %I', m.old_name, m.target_schema);
            IF m.new_name <> m.old_name THEN
                EXECUTE format('ALTER TABLE %I.%I RENAME TO %I', m.target_schema, m.old_name, m.new_name);
            END IF;
            EXECUTE format('CREATE VIEW public.%I AS SELECT * FROM %I.%I', m.old_name, m.target_schema, m.new_name);
            EXECUTE format('COMMENT ON VIEW public.%I IS %L', m.old_name,
                           'DIX_4 compatibility view over ' || m.target_schema || '.' || m.new_name || ' - drop when DIX_4 is retired');
        ELSE
            RAISE NOTICE 'table public.% not found - skipped', m.old_name;
        END IF;
    END LOOP;
END $$;

-- Enum types and the free-standing transfer_log sequence belong to Damages.
DO $$
BEGIN
    IF to_regtype('public.rec_status') IS NOT NULL THEN ALTER TYPE public.rec_status SET SCHEMA dmg; END IF;
    IF to_regtype('public.eff_type') IS NOT NULL THEN ALTER TYPE public.eff_type SET SCHEMA dmg; END IF;
    IF to_regclass('public.dts_log_id_seq') IS NOT NULL THEN ALTER SEQUENCE public.dts_log_id_seq SET SCHEMA dmg; END IF;
    -- Region export views (e.g. dix_colombia) read Damages tables; move them too, keep a public alias.
    IF to_regclass('public.dix_colombia') IS NOT NULL THEN
        ALTER VIEW public.dix_colombia SET SCHEMA dmg;
        CREATE VIEW public.dix_colombia AS SELECT * FROM dmg.dix_colombia;
    END IF;
END $$;

-- ------------------------------------------------- report chain integrity
-- DIX_4 had no FK for rpscenarios.sct_id / rpscen_details.sce_id and no
-- cascades (it deleted children by hand). Add them; validation of old rows
-- is attempted at the end of this file.
ALTER TABLE rpt.rpsections   DROP CONSTRAINT IF EXISTS sct_rep,
    ADD CONSTRAINT sct_rep FOREIGN KEY (rep_id) REFERENCES rpt.reports(rep_id) ON DELETE CASCADE;
ALTER TABLE rpt.rpcitations  DROP CONSTRAINT IF EXISTS fk_citation,
    ADD CONSTRAINT fk_citation FOREIGN KEY (rep_id) REFERENCES rpt.reports(rep_id) ON DELETE CASCADE;
ALTER TABLE rpt.rpqueries    DROP CONSTRAINT IF EXISTS fk_qry_section,
    ADD CONSTRAINT fk_qry_section FOREIGN KEY (sct_id) REFERENCES rpt.rpsections(sct_id) ON DELETE CASCADE NOT VALID;
ALTER TABLE rpt.rpresults    DROP CONSTRAINT IF EXISTS fk_res_queries,
    ADD CONSTRAINT fk_res_queries FOREIGN KEY (qry_id) REFERENCES rpt.rpqueries(qry_id) ON DELETE CASCADE NOT VALID;
ALTER TABLE rpt.rpscenarios  DROP CONSTRAINT IF EXISTS fk_sce_section,
    ADD CONSTRAINT fk_sce_section FOREIGN KEY (sct_id) REFERENCES rpt.rpsections(sct_id) ON DELETE CASCADE NOT VALID;
ALTER TABLE rpt.rpscen_details DROP CONSTRAINT IF EXISTS fk_scd_scenario,
    ADD CONSTRAINT fk_scd_scenario FOREIGN KEY (sce_id) REFERENCES rpt.rpscenarios(sce_id) ON DELETE CASCADE NOT VALID;

-- ------------------------------------------------------------------ roles
-- NOLOGIN group roles; create login users per deployment, e.g.
--   CREATE ROLE dix_geo_app LOGIN PASSWORD '...' IN ROLE dix_geo;
DO $$
DECLARE
    r text;
BEGIN
    FOREACH r IN ARRAY ARRAY['dix_service', 'dix_geo', 'dix_ref', 'dix_dmg', 'dix_rpt', 'rpt_reader'] LOOP
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
            EXECUTE format('CREATE ROLE %I NOLOGIN', r);
        END IF;
    END LOOP;
END $$;

GRANT dix_service TO dix_geo, dix_ref, dix_dmg, dix_rpt;
GRANT rpt_reader TO dix_rpt;

-- Owner service: full rights on its own schema.
GRANT USAGE, CREATE ON SCHEMA geo TO dix_geo;
GRANT USAGE, CREATE ON SCHEMA ref TO dix_ref;
GRANT USAGE, CREATE ON SCHEMA dmg TO dix_dmg;
GRANT USAGE, CREATE ON SCHEMA rpt TO dix_rpt;
GRANT ALL ON ALL TABLES IN SCHEMA geo TO dix_geo;
GRANT ALL ON ALL TABLES IN SCHEMA ref TO dix_ref;
GRANT ALL ON ALL TABLES IN SCHEMA dmg TO dix_dmg;
GRANT ALL ON ALL TABLES IN SCHEMA rpt TO dix_rpt;
GRANT ALL ON ALL SEQUENCES IN SCHEMA dmg TO dix_dmg;
ALTER DEFAULT PRIVILEGES IN SCHEMA geo GRANT ALL ON TABLES TO dix_geo;
ALTER DEFAULT PRIVILEGES IN SCHEMA ref GRANT ALL ON TABLES TO dix_ref;
ALTER DEFAULT PRIVILEGES IN SCHEMA dmg GRANT ALL ON TABLES TO dix_dmg;
ALTER DEFAULT PRIVILEGES IN SCHEMA rpt GRANT ALL ON TABLES TO dix_rpt;
ALTER DEFAULT PRIVILEGES IN SCHEMA dmg GRANT ALL ON SEQUENCES TO dix_dmg;

-- Geography is required by Reference and Damages: read-only.
GRANT USAGE ON SCHEMA geo TO dix_ref, dix_dmg, rpt_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA geo TO dix_ref, dix_dmg, rpt_reader;
ALTER DEFAULT PRIVILEGES IN SCHEMA geo GRANT SELECT ON TABLES TO dix_ref, dix_dmg, rpt_reader;

-- Reports reads Reference and Damages through read-only grants (decision Q2).
GRANT USAGE ON SCHEMA ref, dmg TO rpt_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA ref, dmg TO rpt_reader;
ALTER DEFAULT PRIVILEGES IN SCHEMA ref GRANT SELECT ON TABLES TO rpt_reader;
ALTER DEFAULT PRIVILEGES IN SCHEMA dmg GRANT SELECT ON TABLES TO rpt_reader;

GRANT USAGE ON SCHEMA sys TO dix_service;

-- --------------------------------------------- try to validate old FKs
-- Unvalidated constraints (orphan rows) are listed by sys.unvalidated_constraints
-- for the data clean-up (team question 13); they stay enforced for new rows.
DO $$
DECLARE
    c record;
BEGIN
    FOR c IN
        SELECT n.nspname, t.relname, k.conname
        FROM pg_constraint k
        JOIN pg_class t ON t.oid = k.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE k.contype = 'f' AND NOT k.convalidated AND n.nspname IN ('geo', 'ref', 'dmg', 'rpt')
    LOOP
        BEGIN
            EXECUTE format('ALTER TABLE %I.%I VALIDATE CONSTRAINT %I', c.nspname, c.relname, c.conname);
            RAISE NOTICE 'validated %.%.%', c.nspname, c.relname, c.conname;
        EXCEPTION WHEN foreign_key_violation THEN
            RAISE NOTICE 'left NOT VALID (orphan rows): %.%.%', c.nspname, c.relname, c.conname;
        END;
    END LOOP;
END $$;

CREATE OR REPLACE VIEW sys.unvalidated_constraints AS
SELECT n.nspname AS schema_name, t.relname AS table_name, k.conname AS constraint_name,
       pg_get_constraintdef(k.oid) AS definition
FROM pg_constraint k
JOIN pg_class t ON t.oid = k.conrelid
JOIN pg_namespace n ON n.oid = t.relnamespace
WHERE NOT k.convalidated AND n.nspname IN ('geo', 'ref', 'dmg', 'rpt');
