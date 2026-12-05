import { prisma } from "@/lib/db";

/**
 * How the post page was reached. "open": the post was chosen (a grid card, a
 * link, a related post). "paged": it was stepped onto while going through a
 * sequence (prev/next, swipe, arrow keys, the group reader), which says
 * little by itself — only the dwell that follows does.
 */
export type ViewArrival = "open" | "paged";

/** Read `{ via }` from a view beacon body; anything else (including no body, from older clients) is an open. */
export function parseViewArrival(body: unknown): ViewArrival {
  return typeof body === "object" && body !== null && (body as { via?: unknown }).via === "paged"
    ? "paged"
    : "open";
}

/**
 * Record an implicit view of a post.
 *
 * An open creates the row (viewCount defaults to 1) or bumps the counter and
 * refreshes lastViewedAt. Idempotency is intentionally NOT enforced —
 * repeated opens are the signal (stronger interest), and the feed's
 * viewCount saturation keeps a heavily re-opened post from dominating.
 *
 * A paged arrival only counts in pagedViewCount; a row it creates has
 * viewCount 0, so the feed (which seeds from viewCount) ignores it.
 */
export async function recordPostView(postId: number, arrival: ViewArrival = "open"): Promise<void> {
  const now = new Date();
  if (arrival === "paged") {
    await prisma.postView.upsert({
      where: { postId },
      create: { postId, viewCount: 0, pagedViewCount: 1, lastPagedAt: now },
      update: { pagedViewCount: { increment: 1 }, lastPagedAt: now },
    });
    return;
  }
  await prisma.postView.upsert({
    where: { postId },
    create: { postId },
    update: { viewCount: { increment: 1 }, lastViewedAt: now },
  });
}
