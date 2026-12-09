import { calibrateEmbeddingScore, getEmbeddingBaseline } from "@/lib/embeddings/calibration";
import type { EmbeddingConfig } from "@/lib/embeddings/settings";
import {
  DEFAULT_EMBEDDING_MIN_SCORE,
  findRelatedPostsByEmbedding,
  type EmbeddedRelatedPost,
} from "@/lib/embeddings/store";

/**
 * A post's nearest embedded neighbors that are actually related to it.
 *
 * The floor is applied to the CALIBRATED similarity (0 = the model's
 * random-pair baseline, see @/lib/embeddings/calibration). On an anisotropic
 * model every pair has a high raw cosine, so a floor on the raw value passes
 * everything and a post with no real neighbors would show unrelated ones.
 * `score` and `distance` on the returned posts stay raw.
 */
export async function findSemanticallyRelatedPosts(options: {
  hash: string;
  limit: number;
  config: EmbeddingConfig;
  minCalibratedScore?: number;
}): Promise<EmbeddedRelatedPost[]> {
  const floor = options.minCalibratedScore ?? DEFAULT_EMBEDDING_MIN_SCORE;
  const [posts, baseline] = await Promise.all([
    findRelatedPostsByEmbedding({
      hash: options.hash,
      limit: options.limit,
      config: options.config,
    }),
    getEmbeddingBaseline(options.config),
  ]);
  return posts.filter((post) => calibrateEmbeddingScore(post.score, baseline) >= floor);
}
