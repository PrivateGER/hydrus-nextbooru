-- Relabel gemini-embedding-2-preview vectors as gemini-embedding-2.
--
-- Google serves the preview id from gemini-embedding-2 and states that both
-- share one embedding space; re-embedding the same images and queries through
-- both ids on OpenRouter returned identical vectors (cosine 1.0). Relabelling
-- keeps every stored vector instead of recomputing them all.
--
-- Only rows computed through OpenRouter are relabelled: a custom endpoint may
-- not know the GA id, so its rows and settings keep the preview id.
--
-- The vector indexes are dropped before the UPDATE and rebuilt in a separate
-- transaction. Updating ~180k rows in place adds a second index entry per row
-- (non-HOT update), doubling the 3072-d index, and a rebuild inside the same
-- transaction still indexes the recently-dead row versions. Rebuilding after
-- COMMIT skips them, so the index ends up the same size as before.

BEGIN;
LOCK TABLE "PostEmbedding" IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE "SemanticQueryEmbedding" IN SHARE ROW EXCLUSIVE MODE;

DROP INDEX IF EXISTS "PostEmbedding_embedding_768_vchord_idx";
DROP INDEX IF EXISTS "PostEmbedding_embedding_1536_vchord_idx";
DROP INDEX IF EXISTS "PostEmbedding_embedding_3072_vchord_idx";

-- A post embedded under both ids keeps one row: COMPLETE first, then newest.
WITH ranked AS (
  SELECT pe.id, row_number() OVER (
    PARTITION BY pe."postId", pe.dimensions, pe."imageMaxResolution"
    ORDER BY (pe.status = 'COMPLETE'::"EmbeddingStatus") DESC,
      pe."updatedAt" DESC, pe.id DESC
  ) AS position
  FROM "PostEmbedding" pe
  WHERE pe."baseUrl" = 'https://openrouter.ai/api/v1'
    AND pe.model IN ('google/gemini-embedding-2-preview', 'google/gemini-embedding-2')
)
DELETE FROM "PostEmbedding" pe
USING ranked
WHERE pe.id = ranked.id AND ranked.position > 1;

UPDATE "PostEmbedding"
SET model = 'google/gemini-embedding-2'
WHERE "baseUrl" = 'https://openrouter.ai/api/v1'
  AND model = 'google/gemini-embedding-2-preview';

-- Query cache: an existing GA entry wins over the preview copy.
DELETE FROM "SemanticQueryEmbedding" preview
USING "SemanticQueryEmbedding" ga
WHERE preview."baseUrl" = 'https://openrouter.ai/api/v1'
  AND preview.model = 'google/gemini-embedding-2-preview'
  AND ga."queryHash" = preview."queryHash"
  AND ga."baseUrl" = preview."baseUrl"
  AND ga.model = 'google/gemini-embedding-2'
  AND ga.dimensions = preview.dimensions;

UPDATE "SemanticQueryEmbedding"
SET model = 'google/gemini-embedding-2'
WHERE "baseUrl" = 'https://openrouter.ai/api/v1'
  AND model = 'google/gemini-embedding-2-preview';

-- Settings. A missing base URL means OpenRouter (the default).
CREATE TEMP TABLE embedding_endpoint ON COMMIT DROP AS
SELECT COALESCE(
  (SELECT rtrim(btrim(value), '/') FROM "Settings"
    WHERE key = 'openrouter.baseUrl' AND btrim(value) <> ''),
  'https://openrouter.ai/api/v1'
) = 'https://openrouter.ai/api/v1' AS is_openrouter;

UPDATE "Settings"
SET value = 'google/gemini-embedding-2', "updatedAt" = NOW()
WHERE key = 'openrouter.embedding.model'
  AND btrim(value) = 'google/gemini-embedding-2-preview'
  AND (SELECT is_openrouter FROM embedding_endpoint);

-- The default model becomes the GA id. A custom endpoint that relied on the
-- old default keeps it explicitly so its stored rows stay addressable.
INSERT INTO "Settings" (key, value, "updatedAt")
SELECT 'openrouter.embedding.model', 'google/gemini-embedding-2-preview', NOW()
WHERE NOT (SELECT is_openrouter FROM embedding_endpoint)
  AND NOT EXISTS (
    SELECT 1 FROM "Settings"
    WHERE key = 'openrouter.embedding.model' AND btrim(value) <> ''
  )
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, "updatedAt" = EXCLUDED."updatedAt";

-- The calibration baseline is a property of the vectors, which are unchanged.
-- JSON.stringify writes no whitespace, so a literal replace is exact; any
-- other shape is left alone and simply re-estimated.
UPDATE "Settings"
SET value = replace(
    value,
    '"model":"google/gemini-embedding-2-preview"',
    '"model":"google/gemini-embedding-2"'
  ),
  "updatedAt" = NOW()
WHERE key = 'openrouter.embedding.calibration'
  AND value LIKE '%"baseUrl":"https://openrouter.ai/api/v1"%'
  AND value LIKE '%"model":"google/gemini-embedding-2-preview"%';

COMMIT;

CREATE INDEX IF NOT EXISTS "PostEmbedding_embedding_768_vchord_idx"
  ON "PostEmbedding"
  USING vchordrq (("embedding"::vector(768)) vector_cosine_ops)
  WHERE "status" = 'COMPLETE' AND "dimensions" = 768;

CREATE INDEX IF NOT EXISTS "PostEmbedding_embedding_1536_vchord_idx"
  ON "PostEmbedding"
  USING vchordrq (("embedding"::vector(1536)) vector_cosine_ops)
  WHERE "status" = 'COMPLETE' AND "dimensions" = 1536;

CREATE INDEX IF NOT EXISTS "PostEmbedding_embedding_3072_vchord_idx"
  ON "PostEmbedding"
  USING vchordrq (("embedding"::vector(3072)) vector_cosine_ops)
  WHERE "status" = 'COMPLETE' AND "dimensions" = 3072;
