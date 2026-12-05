-- Record how each video embedding's input was built, so 30 s clip vectors
-- and keyframe vectors can coexist and be told apart later. Image rows stay
-- NULL. Every video embedded before this column existed used the clip.
--
-- Ordered before 20261202000000_gemini_embedding_2_ga on purpose: that
-- migration rebuilds the vector indexes after its own UPDATE, which also
-- drops the index entries this backfill's row versions would leave behind.
CREATE TYPE "VideoEmbeddingMethod" AS ENUM ('CLIP', 'KEYFRAMES');

ALTER TABLE "PostEmbedding" ADD COLUMN "videoMethod" "VideoEmbeddingMethod";

UPDATE "PostEmbedding" pe
SET "videoMethod" = 'CLIP'
FROM "Post" p
WHERE p.id = pe."postId" AND p."mimeType" LIKE 'video/%';
