/**
 * Passive engagement signals: which post cards were seen (impressions) and
 * how long a post's page was looked at (dwell). Both feed the taste profile
 * (@/lib/taste-profile) as the negatives and graded interest that favorites
 * alone cannot give: a card seen many times and never opened, a page left
 * after two seconds, a video watched to the end.
 *
 * Recorded client-side only (see @/components/impression-tracker and
 * @/components/post/record-view), so SSR passes and prefetches never count.
 * Stored as per-post aggregates, bounded by the library size.
 */

import { ImpressionSurface } from "@/generated/prisma/enums";
import { prisma } from "@/lib/db";

export { ImpressionSurface };

/** Most distinct hashes accepted in one impression report. */
export const MAX_IMPRESSION_BATCH = 200;
/**
 * Longest dwell counted for one visit. A tab left open on a post says
 * nothing past this; without a cap one forgotten tab would outweigh weeks of
 * real looking.
 */
export const MAX_DWELL_MS = 10 * 60_000;

const HASH_PATTERN = /^[a-f0-9]{64}$/;
const SURFACES = new Set<string>(Object.values(ImpressionSurface));

export type ImpressionReport = { surface: ImpressionSurface; hashes: string[] };

/**
 * Validate an impression report body: `{ surface, hashes }` with a known
 * surface and 1..MAX_IMPRESSION_BATCH hex hashes. Hashes are lowercased and
 * deduplicated; malformed ones reject the whole report.
 */
export function parseImpressionReport(body: unknown): ImpressionReport | { error: string } {
  if (typeof body !== "object" || body === null) return { error: "Expected an object" };
  const { surface, hashes } = body as { surface?: unknown; hashes?: unknown };
  if (typeof surface !== "string" || !SURFACES.has(surface.toUpperCase())) {
    return { error: "Unknown surface" };
  }
  if (!Array.isArray(hashes) || hashes.length === 0) return { error: "Expected a non-empty hashes array" };
  if (hashes.length > MAX_IMPRESSION_BATCH) return { error: `At most ${MAX_IMPRESSION_BATCH} hashes` };
  const unique = new Set<string>();
  for (const hash of hashes) {
    if (typeof hash !== "string") return { error: "Invalid hash" };
    const normalized = hash.toLowerCase();
    if (!HASH_PATTERN.test(normalized)) return { error: "Invalid hash" };
    unique.add(normalized);
  }
  return { surface: surface.toUpperCase() as ImpressionSurface, hashes: [...unique] };
}

/**
 * Count one impression of each post on `surface`. Unknown hashes are
 * ignored (a post deleted by a sync since the page rendered). One lookup and
 * one upsert statement regardless of batch size.
 */
export async function recordImpressions(report: ImpressionReport): Promise<number> {
  const posts = await prisma.post.findMany({
    where: { hash: { in: report.hashes } },
    select: { id: true },
  });
  if (posts.length === 0) return 0;
  const ids = posts.map((post) => post.id);
  await prisma.$executeRaw`
    INSERT INTO "PostImpression" ("postId", "surface")
    SELECT id, ${report.surface}::"ImpressionSurface" FROM unnest(${ids}::int[]) AS id
    ON CONFLICT ("postId", "surface") DO UPDATE
      SET "count" = "PostImpression"."count" + 1,
          "lastSeenAt" = CURRENT_TIMESTAMP
  `;
  return ids.length;
}

export interface DwellReport {
  /** Attentive time on the post during this visit, ms. */
  ms: number;
  /** Time the post's video played while the page was visible during this visit, ms (0 for images). */
  videoMs: number;
  /** The post was reached by paging (see ViewArrival in @/lib/views). */
  paged: boolean;
}

/**
 * Validate a dwell body `{ ms, videoMs?, paged? }`; times are clamped to
 * [0, MAX_DWELL_MS] and rounded.
 */
export function parseDwellReport(body: unknown): DwellReport | { error: string } {
  if (typeof body !== "object" || body === null) return { error: "Expected an object" };
  const { ms, videoMs, paged } = body as { ms?: unknown; videoMs?: unknown; paged?: unknown };
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return { error: "Invalid ms" };
  if (videoMs !== undefined && (typeof videoMs !== "number" || !Number.isFinite(videoMs) || videoMs < 0)) {
    return { error: "Invalid videoMs" };
  }
  const clamp = (value: number) => Math.round(Math.min(MAX_DWELL_MS, Math.max(0, value)));
  return { ms: clamp(ms), videoMs: clamp(videoMs ?? 0), paged: paged === true };
}

/**
 * Attention on a paged-onto post (or video watched) at which stopping on it
 * counts as choosing it: one view, like an open. Paging past a post takes a
 * second or two; staying ten seconds is interest, and without this a long
 * look at a page in a set or the reader would never count for the feed.
 */
export const PAGED_INTEREST_MS = 10_000;

/**
 * Add one visit's dwell to the post's view row.
 *
 * Only the view beacon counts arrivals, so the two requests can land in
 * either order: if the dwell arrives first it creates the row with no views,
 * and the view beacon then adds the one view. (A view beacon that is lost
 * entirely loses that view; the visit's dwell is still kept.) The one
 * exception is a paged visit with PAGED_INTEREST_MS of attention or video,
 * which adds a view of its own and refreshes lastViewedAt.
 */
export async function recordDwell(postId: number, report: DwellReport): Promise<void> {
  const pagedMs = report.paged ? report.ms : 0;
  const pagedVisits = report.paged ? 1 : 0;
  const promoted =
    report.paged && (report.ms >= PAGED_INTEREST_MS || report.videoMs >= PAGED_INTEREST_MS) ? 1 : 0;
  await prisma.$executeRaw`
    INSERT INTO "PostView" (
      "postId", "viewCount", "dwellMs", "maxDwellMs", "dwellVisits",
      "pagedDwellMs", "pagedDwellVisits", "videoWatchedMs"
    )
    VALUES (${postId}, ${promoted}, ${report.ms}, ${report.ms}, 1, ${pagedMs}, ${pagedVisits}, ${report.videoMs})
    ON CONFLICT ("postId") DO UPDATE
      SET "viewCount" = "PostView"."viewCount" + EXCLUDED."viewCount",
          "lastViewedAt" = CASE WHEN EXCLUDED."viewCount" > 0 THEN CURRENT_TIMESTAMP ELSE "PostView"."lastViewedAt" END,
          "dwellMs" = LEAST("PostView"."dwellMs"::bigint + EXCLUDED."dwellMs", 2147483647)::int,
          "maxDwellMs" = GREATEST("PostView"."maxDwellMs", EXCLUDED."maxDwellMs"),
          "dwellVisits" = "PostView"."dwellVisits" + 1,
          "pagedDwellMs" = LEAST("PostView"."pagedDwellMs"::bigint + EXCLUDED."pagedDwellMs", 2147483647)::int,
          "pagedDwellVisits" = "PostView"."pagedDwellVisits" + EXCLUDED."pagedDwellVisits",
          "videoWatchedMs" = LEAST("PostView"."videoWatchedMs"::bigint + EXCLUDED."videoWatchedMs", 2147483647)::int
  `;
}
