-- Copyright OSSO Foundation 2026. Designed by Mario Yandar
-- Description: dix migration 005 - Reports authoring and retrieval.
-- rpt.rpsections gets DIX_4's "order" column (missing from databases built
-- from the clean schema; kept when DIX already has it). rpt.rp_embeddings
-- becomes usable without pgvector: created with a real[] embedding when
-- migration 003 skipped it, embedding made optional, and a full-text
-- column added so search works with or without an embedding provider.

ALTER TABLE rpt.rpsections ADD COLUMN IF NOT EXISTS "order" integer;

-- Backfill: DIX_4 layout.order when present, else creation order by sct_id.
UPDATE rpt.rpsections s
SET "order" = o.n
FROM (SELECT sct_id,
             row_number() OVER (PARTITION BY rep_id
                                ORDER BY CASE WHEN json_typeof(layout) = 'object'
                                              AND (layout->>'order') ~ '^-?[0-9]+$'
                                              THEN (layout->>'order')::int END NULLS LAST, sct_id) - 1 AS n
      FROM rpt.rpsections) o
WHERE o.sct_id = s.sct_id AND s."order" IS NULL;

DO $$
BEGIN
    IF to_regclass('rpt.rp_embeddings') IS NULL THEN
        CREATE TABLE rpt.rp_embeddings (
            emb_id       bigserial PRIMARY KEY,
            object_type  varchar NOT NULL,   -- report | section | citation | function | calculator | reference
            object_id    varchar NOT NULL,
            chunk_no     integer NOT NULL DEFAULT 0,
            content      text NOT NULL,
            model        varchar NOT NULL,   -- 'none' when only the full-text index is kept
            embedding    real[],
            created_at   timestamptz NOT NULL DEFAULT now(),
            UNIQUE (object_type, object_id, chunk_no, model)
        );
    ELSE
        ALTER TABLE rpt.rp_embeddings ALTER COLUMN embedding DROP NOT NULL;
    END IF;
END $$;

ALTER TABLE rpt.rp_embeddings ADD COLUMN IF NOT EXISTS rep_id varchar;
ALTER TABLE rpt.rp_embeddings
    ADD COLUMN IF NOT EXISTS tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple', content)) STORED;
CREATE INDEX IF NOT EXISTS rp_embeddings_tsv ON rpt.rp_embeddings USING gin (tsv);
CREATE INDEX IF NOT EXISTS rp_embeddings_object ON rpt.rp_embeddings (object_type, object_id);

GRANT ALL ON rpt.rp_embeddings TO dix_rpt;
GRANT USAGE ON SEQUENCE rpt.rp_embeddings_emb_id_seq TO dix_rpt;

COMMENT ON TABLE rpt.rp_embeddings IS
    'Reports retrieval index: text chunks with an optional embedding (pgvector or real[]) and a full-text column';
