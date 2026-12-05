-- Passive engagement signals for the taste profile: post cards that were seen
-- (impressions) and how long a post's page was looked at (dwell).

-- CreateEnum
CREATE TYPE "ImpressionSurface" AS ENUM ('GALLERY', 'SEARCH', 'FEED', 'TREE');

-- AlterTable
ALTER TABLE "PostView" ADD COLUMN     "pagedViewCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "lastPagedAt" TIMESTAMP(3),
ADD COLUMN     "dwellMs" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "maxDwellMs" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "dwellVisits" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "pagedDwellMs" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "pagedDwellVisits" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "videoWatchedMs" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "PostImpression" (
    "postId" INTEGER NOT NULL,
    "surface" "ImpressionSurface" NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 1,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PostImpression_pkey" PRIMARY KEY ("postId","surface")
);

-- CreateIndex
CREATE INDEX "PostImpression_lastSeenAt_idx" ON "PostImpression"("lastSeenAt" DESC);

-- AddForeignKey
ALTER TABLE "PostImpression" ADD CONSTRAINT "PostImpression_postId_fkey" FOREIGN KEY ("postId") REFERENCES "Post"("id") ON DELETE CASCADE ON UPDATE CASCADE;
