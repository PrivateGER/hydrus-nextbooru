import { readFileSync } from "fs";
import { join } from "path";
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { setupTestDatabase, teardownTestDatabase, getTestPrisma, cleanDatabase } from "./setup";
import { setTestPrisma } from "@/lib/db";
import { createPost } from "./factories";
import {
  clearEmbeddingsForConfig,
  countPendingEmbeddings,
  deleteFailedEmbeddingsForConfig,
  findEmbeddingPostsToProcess,
  getEmbeddingStats,
  getPostEmbeddingVector,
  searchPostsByEmbedding,
  upsertCompleteEmbedding,
  upsertFailedEmbedding,
} from "@/lib/embeddings/store";

const config = {
  baseUrl: "https://openrouter.ai/api/v1",
  model: "google/gemini-embedding-2",
  dimensions: 768,
  imageMaxResolution: 1024,
  videoEnabled: true,
};
const embedding = Array.from({ length: config.dimensions }, (_, index) => index === 0 ? 1 : 0);

async function complete(postId: number, active = config) {
  await upsertCompleteEmbedding({
    postId, config: active, embedding,
    sourceWidth: 100, sourceHeight: 100, processedWidth: 100, processedHeight: 100,
  });
}

describe("video embedding identity", () => {
  beforeAll(async () => {
    const { prisma } = await setupTestDatabase();
    setTestPrisma(prisma);
  });
  afterAll(async () => {
    setTestPrisma(null);
    await teardownTestDatabase();
  });
  beforeEach(cleanDatabase);

  it("reuses videos across image resolutions, keeps them searchable when disabled, and clears the active store", async () => {
    const prisma = getTestPrisma();
    const video = await createPost(prisma, { mimeType: "video/mp4", extension: ".mp4" });
    const failed = await createPost(prisma, { mimeType: "video/webm", extension: ".webm" });
    const image = await createPost(prisma, { mimeType: "image/png", extension: ".png" });
    await complete(video.id);
    await complete(image.id);
    await upsertFailedEmbedding({ postId: failed.id, config, errorMessage: "provider failed" });

    const changed = { ...config, imageMaxResolution: 2048 };
    expect(await countPendingEmbeddings(changed, false)).toBe(1);
    expect(await findEmbeddingPostsToProcess({ config: changed, retryFailed: false, take: 10 }))
      .toMatchObject([{ id: image.id }]);
    expect(await findEmbeddingPostsToProcess({ config: changed, retryFailed: true, take: 10 }))
      .toMatchObject([{ id: failed.id }]);
    expect(await getPostEmbeddingVector({ hash: image.hash, config: changed })).toBeNull();
    expect(await getPostEmbeddingVector({ hash: video.hash, config: changed }))
      .toEqual({ postId: video.id, embedding });

    await complete(failed.id, changed);
    expect(await countPendingEmbeddings(config, true)).toBe(0);
    // Repeating a write under another image resolution must update, not duplicate.
    await complete(video.id, changed);
    expect(await prisma.postEmbedding.count({ where: { postId: video.id } })).toBe(1);

    const disabled = { ...changed, videoEnabled: false };
    const results = await searchPostsByEmbedding({ config: disabled, embedding, skip: 0, limit: 10 });
    expect(results.posts.map((post) => post.id).sort()).toEqual([video.id, failed.id].sort());
    expect(await getEmbeddingStats(disabled)).toMatchObject({ embedded: 2, pending: 1, failed: 0 });
    expect(await getPostEmbeddingVector({ hash: video.hash, config: { ...changed, model: "other-model" } })).toBeNull();
    expect(await getPostEmbeddingVector({ hash: video.hash, config: { ...changed, baseUrl: "https://other.test/v1" } })).toBeNull();

    await upsertFailedEmbedding({ postId: failed.id, config: changed, errorMessage: "provider failed again" });
    expect(await deleteFailedEmbeddingsForConfig(disabled)).toBe(1);
    expect(await clearEmbeddingsForConfig(disabled)).toBe(1);
    expect(await getPostEmbeddingVector({ hash: video.hash, config })).toBeNull();
    expect(await getPostEmbeddingVector({ hash: image.hash, config })).toEqual({ postId: image.id, embedding });
  });
  it("records the video method per row, NULL for images, and keeps both methods searchable together", async () => {
    const prisma = getTestPrisma();
    const clipVideo = await createPost(prisma, { mimeType: "video/mp4", extension: ".mp4" });
    const keyframeVideo = await createPost(prisma, { mimeType: "video/mp4", extension: ".mp4" });
    const image = await createPost(prisma, { mimeType: "image/png", extension: ".png" });
    const dims = { sourceWidth: 100, sourceHeight: 100, processedWidth: 100, processedHeight: 100 };
    await upsertCompleteEmbedding({ postId: clipVideo.id, config, embedding, ...dims, videoMethod: "clip" });
    await upsertCompleteEmbedding({ postId: keyframeVideo.id, config, embedding, ...dims, videoMethod: "keyframes" });
    // A method passed for an image is ignored.
    await upsertCompleteEmbedding({ postId: image.id, config, embedding, ...dims, videoMethod: "keyframes" });

    const methods = async () => new Map(
      (await prisma.postEmbedding.findMany({ select: { postId: true, videoMethod: true } }))
        .map((row) => [row.postId, row.videoMethod])
    );
    expect(await methods()).toEqual(new Map([
      [clipVideo.id, "CLIP"],
      [keyframeVideo.id, "KEYFRAMES"],
      [image.id, null],
    ]));

    // Both methods share the config key, so search sees every video.
    const results = await searchPostsByEmbedding({ config, embedding, skip: 0, limit: 10 });
    expect(results.posts.map((post) => post.id).sort()).toEqual([clipVideo.id, keyframeVideo.id, image.id].sort());

    // A failed retry records the method it attempted, and a later success replaces it.
    await upsertFailedEmbedding({ postId: clipVideo.id, config, errorMessage: "boom", videoMethod: "keyframes" });
    expect((await methods()).get(clipVideo.id)).toBe("KEYFRAMES");
    await upsertCompleteEmbedding({ postId: clipVideo.id, config, embedding, ...dims, videoMethod: "clip" });
    expect((await methods()).get(clipVideo.id)).toBe("CLIP");
  });

  it("backfills videos embedded before the method column existed as clip, leaving images NULL", async () => {
    const prisma = getTestPrisma();
    const video = await createPost(prisma, { mimeType: "video/webm", extension: ".webm" });
    const image = await createPost(prisma, { mimeType: "image/png", extension: ".png" });
    await complete(video.id);
    await complete(image.id);
    expect(await prisma.postEmbedding.count({ where: { videoMethod: { not: null } } })).toBe(0);

    // The migration's backfill statement, run against rows written without a method.
    const migration = readFileSync(
      join(process.cwd(), "prisma/migrations/20261201120000_video_embedding_method/migration.sql"),
      "utf8"
    );
    const backfill = migration.slice(migration.indexOf('UPDATE "PostEmbedding"'));
    expect(backfill.startsWith('UPDATE "PostEmbedding"')).toBe(true);
    await prisma.$executeRawUnsafe(backfill);

    const rows = await prisma.postEmbedding.findMany({ select: { postId: true, videoMethod: true } });
    expect(new Map(rows.map((row) => [row.postId, row.videoMethod]))).toEqual(new Map([
      [video.id, "CLIP"],
      [image.id, null],
    ]));
  });
});
