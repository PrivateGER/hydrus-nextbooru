-- Background-computed taste profile snapshots: the "For You" taste model's
-- clusters mapped back to tags and example posts.

-- CreateTable
CREATE TABLE "TasteProfile" (
    "id" SERIAL NOT NULL,
    "computedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "durationMs" INTEGER NOT NULL,
    "signalKey" TEXT NOT NULL,
    "embeddingKey" TEXT,
    "centroids" BYTEA,
    "data" JSONB NOT NULL,

    CONSTRAINT "TasteProfile_pkey" PRIMARY KEY ("id")
);
