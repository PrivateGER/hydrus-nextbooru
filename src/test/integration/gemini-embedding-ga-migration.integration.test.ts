import { readFileSync } from "fs";
import { join } from "path";
import { Pool } from "pg";
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { setupTestDatabase, teardownTestDatabase, getTestPrisma, cleanDatabase } from "./setup";
import { setTestPrisma } from "@/lib/db";
import { createPost } from "./factories";
import {
  searchPostsByEmbedding,
  upsertCompleteEmbedding,
  upsertFailedEmbedding,
} from "@/lib/embeddings/store";
import {
  getCachedSemanticQueryEmbedding,
  upsertSemanticQueryEmbedding,
} from "@/lib/embeddings/query-cache";
import { getEmbeddingSettings } from "@/lib/embeddings/settings";
import { SETTINGS_KEYS } from "@/lib/openrouter/types";

const MIGRATION_SQL = readFileSync(
  join(process.cwd(), "prisma/migrations/20261202000000_gemini_embedding_2_ga/migration.sql"),
  "utf8"
);

const OPENROUTER = "https://openrouter.ai/api/v1";
const PREVIEW = "google/gemini-embedding-2-preview";
const GA = "google/gemini-embedding-2";
const dimensions = 768;

function config(model: string, baseUrl = OPENROUTER) {
  return { baseUrl, model, dimensions, imageMaxResolution: 1024, videoEnabled: false };
}

function basis(axis: number): number[] {
  const vector = Array.from({ length: dimensions }, () => 0);
  vector[axis] = 1;
  return vector;
}

const dims = { sourceWidth: 10, sourceHeight: 10, processedWidth: 10, processedHeight: 10 };

async function newImagePost() {
  return createPost(getTestPrisma(), { mimeType: "image/png", extension: ".png" });
}

async function embeddingRows(postId: number) {
  return getTestPrisma().$queryRaw<{ baseUrl: string; model: string; status: string; embedding: string | null }[]>`
    SELECT "baseUrl", model, status::text AS status, embedding::text AS embedding
    FROM "PostEmbedding" WHERE "postId" = ${postId} ORDER BY model
  `;
}

async function setSetting(key: string, value: string) {
  await getTestPrisma().settings.upsert({
    where: { key },
    create: { key, value },
    update: { value },
  });
}

describe("gemini-embedding-2 GA relabel migration (integration)", () => {
  let pool: Pool;

  async function runMigration() {
    // Simple-query protocol, as `prisma migrate deploy` applies the file.
    await pool.query(MIGRATION_SQL);
  }

  beforeAll(async () => {
    const { prisma, connectionString } = await setupTestDatabase();
    setTestPrisma(prisma);
    pool = new Pool({ connectionString, max: 1 });
  });

  afterAll(async () => {
    await pool?.end();
    setTestPrisma(null);
    await teardownTestDatabase();
  });

  beforeEach(async () => {
    await cleanDatabase();
  });

  it("relabels OpenRouter preview vectors to the GA id without changing them, resolving duplicates", async () => {
    const plain = await newImagePost();
    await upsertCompleteEmbedding({ postId: plain.id, config: config(PREVIEW), embedding: basis(1), ...dims });

    // Preview COMPLETE beats a GA FAILED attempt for the same post.
    const previewWins = await newImagePost();
    await upsertCompleteEmbedding({ postId: previewWins.id, config: config(PREVIEW), embedding: basis(2), ...dims });
    await upsertFailedEmbedding({ postId: previewWins.id, config: config(GA), errorMessage: "boom" });

    // GA COMPLETE beats a preview FAILED attempt.
    const gaWins = await newImagePost();
    await upsertFailedEmbedding({ postId: gaWins.id, config: config(PREVIEW), errorMessage: "boom" });
    await upsertCompleteEmbedding({ postId: gaWins.id, config: config(GA), embedding: basis(3), ...dims });

    // A custom endpoint may not know the GA id: left alone.
    const custom = await newImagePost();
    await upsertCompleteEmbedding({
      postId: custom.id, config: config(PREVIEW, "http://proxy.local/v1"), embedding: basis(4), ...dims,
    });

    await runMigration();

    const [plainRow] = await embeddingRows(plain.id);
    expect(plainRow).toMatchObject({ baseUrl: OPENROUTER, model: GA, status: "COMPLETE" });
    expect(JSON.parse(plainRow.embedding!)).toEqual(basis(1));

    expect(await embeddingRows(previewWins.id)).toEqual([
      expect.objectContaining({ model: GA, status: "COMPLETE" }),
    ]);
    expect(await embeddingRows(gaWins.id)).toEqual([
      expect.objectContaining({ model: GA, status: "COMPLETE" }),
    ]);
    expect(await embeddingRows(custom.id)).toEqual([
      expect.objectContaining({ baseUrl: "http://proxy.local/v1", model: PREVIEW }),
    ]);

    // The rebuilt vector index serves searches under the GA config.
    const { posts } = await searchPostsByEmbedding({ config: config(GA), embedding: basis(1), skip: 0, limit: 1 });
    expect(posts[0]?.id).toBe(plain.id);

    const indexes = await getTestPrisma().$queryRaw<{ indexname: string }[]>`
      SELECT indexname FROM pg_indexes
      WHERE tablename = 'PostEmbedding' AND indexname LIKE '%vchord_idx' ORDER BY indexname
    `;
    expect(indexes.map((row) => row.indexname)).toEqual([
      "PostEmbedding_embedding_1536_vchord_idx",
      "PostEmbedding_embedding_3072_vchord_idx",
      "PostEmbedding_embedding_768_vchord_idx",
    ]);
  });

  it("carries cached query embeddings over, keeping an existing GA entry", async () => {
    await upsertSemanticQueryEmbedding({ query: "red umbrella", config: config(PREVIEW), embedding: basis(5) });
    await upsertSemanticQueryEmbedding({ query: "sleeping cat", config: config(PREVIEW), embedding: basis(6) });
    await upsertSemanticQueryEmbedding({ query: "sleeping cat", config: config(GA), embedding: basis(7) });

    await runMigration();

    expect((await getCachedSemanticQueryEmbedding("red umbrella", config(GA)))?.embedding).toEqual(basis(5));
    expect((await getCachedSemanticQueryEmbedding("sleeping cat", config(GA)))?.embedding).toEqual(basis(7));
    expect(await getCachedSemanticQueryEmbedding("red umbrella", config(PREVIEW))).toBeNull();
  });

  it("switches the OpenRouter model setting and keeps the calibration valid", async () => {
    await setSetting(SETTINGS_KEYS.BASE_URL, `${OPENROUTER}/`);
    await setSetting(SETTINGS_KEYS.EMBEDDING_MODEL, PREVIEW);
    const calibration = {
      baseline: 0.77, sampleSize: 48, computedAt: "2026-10-21T10:44:38.208Z", generation: 11,
      baseUrl: OPENROUTER, model: PREVIEW, dimensions: 3072, imageMaxResolution: 2048,
    };
    await setSetting(SETTINGS_KEYS.EMBEDDING_CALIBRATION, JSON.stringify(calibration));

    await runMigration();

    expect((await getEmbeddingSettings()).model).toBe(GA);
    const stored = await getTestPrisma().settings.findUniqueOrThrow({
      where: { key: SETTINGS_KEYS.EMBEDDING_CALIBRATION },
    });
    expect(JSON.parse(stored.value)).toEqual({ ...calibration, model: GA });
  });

  it("pins the preview id for a custom endpoint that relied on the old default", async () => {
    await setSetting(SETTINGS_KEYS.BASE_URL, "http://proxy.local/v1");

    await runMigration();

    expect((await getEmbeddingSettings()).model).toBe(PREVIEW);
  });

  it("leaves an explicit model on a custom endpoint untouched", async () => {
    await setSetting(SETTINGS_KEYS.BASE_URL, "http://proxy.local/v1");
    await setSetting(SETTINGS_KEYS.EMBEDDING_MODEL, "acme/embed-1");

    await runMigration();

    expect((await getEmbeddingSettings()).model).toBe("acme/embed-1");
  });

  it("uses the GA id by default for OpenRouter installs with no explicit model", async () => {
    await runMigration();

    expect((await getEmbeddingSettings()).model).toBe(GA);
    const row = await getTestPrisma().settings.findUnique({ where: { key: SETTINGS_KEYS.EMBEDDING_MODEL } });
    expect(row).toBeNull();
  });
});
