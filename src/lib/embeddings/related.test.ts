import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ related: vi.fn(), baseline: vi.fn() }));

vi.mock("@/lib/embeddings/store", () => ({
  DEFAULT_EMBEDDING_MIN_SCORE: 0.25,
  findRelatedPostsByEmbedding: mocks.related,
}));
vi.mock("@/lib/embeddings/calibration", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/embeddings/calibration")>()),
  getEmbeddingBaseline: mocks.baseline,
}));
vi.mock("@/lib/db", () => ({ prisma: {} }));

import { findSemanticallyRelatedPosts } from "@/lib/embeddings/related";

const config = {
  baseUrl: "https://embedding.test/v1",
  model: "test-model",
  dimensions: 4,
  imageMaxResolution: 1024,
  videoEnabled: false,
};

function neighbor(id: number, score: number) {
  return {
    id,
    hash: id.toString(16).padStart(64, "0"),
    width: 100,
    height: 100,
    blurhash: null,
    mimeType: "image/png",
    distance: 1 - score,
    score,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("findSemanticallyRelatedPosts", () => {
  it("drops neighbors whose similarity is at or near the model's random-pair level", async () => {
    // Baseline 0.76 puts the 0.25 calibrated floor at raw 0.82.
    mocks.baseline.mockResolvedValue(0.76);
    mocks.related.mockResolvedValue([
      neighbor(1, 0.95),
      neighbor(2, 0.83),
      neighbor(3, 0.81),
      neighbor(4, 0.76),
      neighbor(5, 0.6),
    ]);

    const related = await findSemanticallyRelatedPosts({ hash: "a".repeat(64), limit: 10, config });

    expect(related.map((post) => post.id)).toEqual([1, 2]);
    // Raw values are passed through for display.
    expect(related[1].score).toBe(0.83);
    expect(related[1].distance).toBeCloseTo(0.17);
  });

  it("returns nothing for a post with no neighbor above the floor", async () => {
    mocks.baseline.mockResolvedValue(0.76);
    mocks.related.mockResolvedValue([neighbor(1, 0.8), neighbor(2, 0.7)]);

    await expect(
      findSemanticallyRelatedPosts({ hash: "a".repeat(64), limit: 10, config })
    ).resolves.toEqual([]);
  });

  it("floors the raw cosine when no baseline can be estimated", async () => {
    mocks.baseline.mockResolvedValue(0);
    mocks.related.mockResolvedValue([neighbor(1, 0.55), neighbor(2, 0.25), neighbor(3, 0.24), neighbor(4, -0.3)]);

    const related = await findSemanticallyRelatedPosts({ hash: "a".repeat(64), limit: 10, config });

    expect(related.map((post) => post.id)).toEqual([1, 2]);
  });

  it("leaves the store query unfloored and honors a caller's floor", async () => {
    mocks.baseline.mockResolvedValue(0.5);
    mocks.related.mockResolvedValue([neighbor(1, 0.9), neighbor(2, 0.7)]);

    const related = await findSemanticallyRelatedPosts({
      hash: "a".repeat(64),
      limit: 7,
      config,
      minCalibratedScore: 0.5,
    });

    expect(related.map((post) => post.id)).toEqual([1]);
    expect(mocks.related).toHaveBeenCalledWith({ hash: "a".repeat(64), limit: 7, config });
  });
});
