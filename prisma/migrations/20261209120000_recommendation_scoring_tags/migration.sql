-- Recommendation compute v5. Scoring is the same tag-IDF cosine as v4
-- (migration 20260902160000), with three changes:
--
-- 1. No score-0 rows. A post whose tagIdfNorm is 0 has no cosine: either it
--    has no weighted tags, or a sync that is still running imported it and
--    its statistics are not calculated yet. v4 scored such pairs 0 and still
--    returned them, so a new post got up to p_limit arbitrary shared-tag
--    posts (lowest ids first), and those rows were cached. A source without a
--    norm now returns nothing, and candidates without a norm or without a
--    weighted tag in common are skipped.
--
-- 2. Tags with idfWeight 0 are not scoring tags. Sync now gives weight 0 to
--    provenance tags that say nothing about a post's content or creator
--    (import batch, post id, source site, file name, title, page number; see
--    isTagSimilarityNoise in src/lib/taste-analysis.ts). They are unmapped
--    namespaces stored as GENERAL tags, and rare, so they took slots in the
--    top-16 retrieval set (the single highest-weight tag for about half of
--    all posts on a 200k library) and about a quarter of the average post's
--    squared norm. Creator ids (pixiv id, pixiv profile, reddit user,
--    *-user-id) keep their weight: two posts by one account are related.
--
-- 3. phase1 aggregates the matched postings per candidate before joining
--    "Post", so a candidate's norm is read once instead of once per posting.
--
-- The backfill below applies (2) to existing rows; sync keeps it up to date.
-- Cached recommendations were computed with the old weights and are cleared.

-- ---------------------------------------------------------------------------
-- Single-post function: unchanged 3-arg signature.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION compute_post_recommendations(
  p_post_id INTEGER,
  p_limit INTEGER DEFAULT 10,
  p_total_posts INTEGER DEFAULT NULL
) RETURNS TABLE (
  recommended_id INTEGER,
  score DOUBLE PRECISION
) AS $$
#variable_conflict use_column
DECLARE
  v_total BIGINT;
  v_max_pc BIGINT;
  v_src_norm DOUBLE PRECISION;
BEGIN
  -- Corpus size for the distinctiveness floor: caller value, else planner
  -- estimate, else exact count (never 0 -> would drop every tag).
  v_total := NULLIF(p_total_posts, 0)::bigint;
  IF v_total IS NULL OR v_total <= 0 THEN
    v_total := NULLIF((SELECT reltuples FROM pg_class WHERE oid = '"Post"'::regclass), -1)::bigint;
  END IF;
  IF v_total IS NULL OR v_total <= 0 THEN
    SELECT count(*) INTO v_total FROM "Post";
  END IF;

  -- MAX_SOURCE_TAG_FREQUENCY = 0.30, MIN_SOURCE_TAG_PRUNE_COUNT = 500 (mirror
  -- in src/lib/recommendations.ts; rationale in migration 20260707000000).
  v_max_pc := GREATEST(500, floor(v_total * 0.30))::bigint;

  SELECT p."tagIdfNorm" INTO v_src_norm FROM "Post" p WHERE p.id = p_post_id;
  -- Norm 0: the post has no weighted tags, or its statistics have not been
  -- calculated yet (imported by a sync still in progress). No cosine exists.
  IF v_src_norm IS NULL OR v_src_norm <= 0 THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH scoring_tags AS (
    -- Full retained scoring set: top-64 qualifying, non-ubiquitous source tags.
    SELECT pt."tagId", t."idfWeight"
    FROM "PostTag" pt
    JOIN "Tag" t ON t.id = pt."tagId"
    WHERE pt."postId" = p_post_id
      AND t."postCount" > 1
      AND t."postCount" <= v_max_pc
      AND t."idfWeight" > 0
    ORDER BY t."idfWeight" DESC, pt."tagId"
    LIMIT 64
  ),
  retrieval_tags AS (
    -- Bounded phase-1 retrieval set (see migration 20260708130000 for the
    -- top-16 scan-volume rationale).
    SELECT st."tagId", st."idfWeight"
    FROM scoring_tags st
    ORDER BY st."idfWeight" DESC, st."tagId"
    LIMIT 16
  ),
  excluded_posts AS (
    -- Posts sharing a group with the source (same Pixiv/Twitter set) are
    -- excluded from its own recommendations.
    SELECT pg2."postId"
    FROM "PostGroup" pg1
    JOIN "PostGroup" pg2 ON pg1."groupId" = pg2."groupId"
    WHERE pg1."postId" = p_post_id
  ),
  phase1 AS (
    -- Approximate cosine ordering: partial dot over the retrieval tags,
    -- divided by the candidate's exact precomputed norm.
    -- Candidates are aggregated first, so each one's norm is read once.
    SELECT agg.candidate_id
    FROM (
      SELECT
        pt."postId" AS candidate_id,
        SUM(rt."idfWeight" * rt."idfWeight") AS partial_dot
      FROM retrieval_tags rt
      JOIN "PostTag" pt ON pt."tagId" = rt."tagId"
      WHERE pt."postId" != p_post_id
        AND NOT EXISTS (SELECT 1 FROM excluded_posts ep WHERE ep."postId" = pt."postId")
      GROUP BY pt."postId"
    ) agg
    JOIN "Post" cp ON cp.id = agg.candidate_id
    WHERE cp."tagIdfNorm" > 0
    ORDER BY agg.partial_dot / cp."tagIdfNorm" DESC, agg.candidate_id
    LIMIT 800
  ),
  reranked AS (
    -- LATERAL pins the join direction: read each candidate's own tags via the
    -- PostTag primary key instead of scanning every scoring tag's posting list.
    SELECT p1.candidate_id, d.dot
    FROM phase1 p1
    CROSS JOIN LATERAL (
      SELECT SUM(st."idfWeight" * st."idfWeight") AS dot
      FROM "PostTag" cpt
      JOIN scoring_tags st ON st."tagId" = cpt."tagId"
      WHERE cpt."postId" = p1.candidate_id
    ) d
  )
  SELECT
    rr.candidate_id AS recommended_id,
    -- Cosine. Both norms are > 0 here: the source is checked above, the
    -- candidates in phase1.
    rr.dot / (v_src_norm * cp."tagIdfNorm") AS score
  FROM reranked rr
  JOIN "Post" cp ON cp.id = rr.candidate_id
  WHERE rr.dot > 0
  ORDER BY 2 DESC, 1
  LIMIT p_limit;
END;
$$ LANGUAGE plpgsql STABLE PARALLEL SAFE;

-- ---------------------------------------------------------------------------
-- Batch function: unchanged signature. p_max_source_tags keeps its existing
-- meaning: the retained scoring-tag cap (default 64). Retrieval is hardcoded
-- to top-16 and rerank depth to 800; exact scoring runs over the full
-- retained scoring set inside each seed's LATERAL body.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION compute_recommendations_for_posts(
  p_post_ids INTEGER[],
  p_limit INTEGER DEFAULT 20,
  p_max_source_tags INTEGER DEFAULT 64
) RETURNS TABLE (
  source_id INTEGER,
  recommended_id INTEGER,
  score DOUBLE PRECISION
) AS $$
#variable_conflict use_column
DECLARE
  v_total BIGINT;
  v_max_pc BIGINT;
BEGIN
  v_total := NULLIF((SELECT reltuples FROM pg_class WHERE oid = '"Post"'::regclass), -1)::bigint;
  IF v_total IS NULL OR v_total <= 0 THEN
    SELECT count(*) INTO v_total FROM "Post";
  END IF;

  -- MAX_SOURCE_TAG_FREQUENCY = 0.30, MIN_SOURCE_TAG_PRUNE_COUNT = 500 (mirror
  -- in src/lib/recommendations.ts; rationale in migration 20260707000000).
  v_max_pc := GREATEST(500, floor(v_total * 0.30))::bigint;

  RETURN QUERY
  SELECT s.source_id, rec.recommended_id, rec.score
  FROM (
    SELECT DISTINCT u AS source_id
    FROM unnest(p_post_ids) AS u
  ) s
  CROSS JOIN LATERAL (
    WITH source_post AS (
      SELECT p."tagIdfNorm" AS source_norm
      FROM "Post" p
      WHERE p.id = s.source_id
        -- A seed without a norm yields no rows (see the single-post function).
        AND p."tagIdfNorm" > 0
    ),
    scoring_tags AS (
      -- Full retained scoring set for this seed.
      SELECT pt."tagId", t."idfWeight"
      FROM "PostTag" pt
      JOIN "Tag" t ON t.id = pt."tagId"
      WHERE pt."postId" = s.source_id
        AND t."postCount" > 1
        AND t."postCount" <= v_max_pc
        AND t."idfWeight" > 0
        -- No scoring tags, so no candidate scan, for a seed without a norm.
        AND EXISTS (SELECT 1 FROM source_post)
      ORDER BY t."idfWeight" DESC, pt."tagId"
      LIMIT p_max_source_tags
    ),
    retrieval_tags AS (
      -- Per-seed bounded retrieval set. The LATERAL boundary is intentional: it
      -- forces top-16/floor pruning before this seed scans candidate postings.
      SELECT st."tagId", st."idfWeight"
      FROM scoring_tags st
      ORDER BY st."idfWeight" DESC, st."tagId"
      LIMIT 16
    ),
    excluded_posts AS (
      SELECT pg2."postId"
      FROM "PostGroup" pg1
      JOIN "PostGroup" pg2 ON pg1."groupId" = pg2."groupId"
      WHERE pg1."postId" = s.source_id
    ),
    phase1 AS (
      -- Approximate cosine ordering: partial dot over the retrieval tags,
      -- divided by the candidate's exact precomputed norm.
      SELECT agg.candidate_id
      FROM (
        SELECT
          pt."postId" AS candidate_id,
          SUM(rt."idfWeight" * rt."idfWeight") AS partial_dot
        FROM retrieval_tags rt
        JOIN "PostTag" pt ON pt."tagId" = rt."tagId"
        WHERE pt."postId" != s.source_id
          AND NOT EXISTS (SELECT 1 FROM excluded_posts ep WHERE ep."postId" = pt."postId")
        GROUP BY pt."postId"
      ) agg
      JOIN "Post" cp ON cp.id = agg.candidate_id
      WHERE cp."tagIdfNorm" > 0
      ORDER BY agg.partial_dot / cp."tagIdfNorm" DESC, agg.candidate_id
      LIMIT 800
    ),
    reranked AS (
      SELECT p1.candidate_id, d.dot
      FROM phase1 p1
      CROSS JOIN LATERAL (
        SELECT SUM(st."idfWeight" * st."idfWeight") AS dot
        FROM "PostTag" cpt
        JOIN scoring_tags st ON st."tagId" = cpt."tagId"
        WHERE cpt."postId" = p1.candidate_id
      ) d
    )
    SELECT
      rr.candidate_id AS recommended_id,
      rr.dot / (sp.source_norm * cp."tagIdfNorm") AS score
    FROM reranked rr
    CROSS JOIN source_post sp
    JOIN "Post" cp ON cp.id = rr.candidate_id
    WHERE rr.dot > 0
    ORDER BY 2 DESC, 1
    LIMIT p_limit
  ) rec;
END;
$$ LANGUAGE plpgsql STABLE PARALLEL SAFE;

-- ---------------------------------------------------------------------------
-- Backfill: weight 0 for content-free provenance tags, norms recomputed from
-- the new weights (same expression as recalculateTagCounts in sync), cache
-- cleared. The patterns are a snapshot of PROVENANCE_NAMESPACE and
-- CREATOR_NAMESPACE in src/lib/taste-analysis.ts.
-- ---------------------------------------------------------------------------
UPDATE "Tag"
SET "idfWeight" = 0
WHERE category = 'GENERAL'::"TagCategory"
  AND "idfWeight" <> 0
  AND name ~ '^(?:hydl-[a-z-]+|[a-z]+ id|[a-z]+-(?:illust|member|user)-(?:id|name)|title|filename|page|chapter|pool|thread|site|source|url|https?|pixiv (?:work|profile)|reddit user|language|year|deprecated):'
  AND name !~ '^(?:pixiv id|pixiv profile|reddit user|[a-z]+-(?:member|user)-(?:id|name)):';

UPDATE "Post" p SET "tagIdfNorm" = COALESCE(
  (
    SELECT SQRT(SUM(t."idfWeight" * t."idfWeight" ORDER BY t.id))
    FROM "PostTag" pt
    JOIN "Tag" t ON t.id = pt."tagId"
    WHERE pt."postId" = p.id
  ),
  0
)
WHERE p."tagIdfNorm" IS DISTINCT FROM COALESCE(
  (
    SELECT SQRT(SUM(t."idfWeight" * t."idfWeight" ORDER BY t.id))
    FROM "PostTag" pt
    JOIN "Tag" t ON t.id = pt."tagId"
    WHERE pt."postId" = p.id
  ),
  0
);

DELETE FROM "PostRecommendation";
