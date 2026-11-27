-- Copyright OSSO Foundation 2026. Designed by Mario Yandar
-- Description: dix migration 003 - pgvector and the Reports retrieval
-- index (rpt.rp_embeddings). Skipped with a notice when the pgvector
-- extension is not installed on the server; re-run after installing it
-- by deleting this version from sys.schema_migrations.

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
        CREATE EXTENSION IF NOT EXISTS vector;
        CREATE TABLE IF NOT EXISTS rpt.rp_embeddings (
            emb_id       bigserial PRIMARY KEY,
            object_type  varchar NOT NULL,   -- report | section | citation | calculator | reference
            object_id    varchar NOT NULL,
            chunk_no     integer NOT NULL DEFAULT 0,
            content      text NOT NULL,
            model        varchar NOT NULL,
            embedding    vector NOT NULL,
            created_at   timestamptz NOT NULL DEFAULT now(),
            UNIQUE (object_type, object_id, chunk_no, model)
        );
        GRANT ALL ON rpt.rp_embeddings TO dix_rpt;
        GRANT USAGE ON SEQUENCE rpt.rp_embeddings_emb_id_seq TO dix_rpt;
    ELSE
        RAISE NOTICE 'pgvector is not installed - rpt.rp_embeddings not created';
    END IF;
END $$;
