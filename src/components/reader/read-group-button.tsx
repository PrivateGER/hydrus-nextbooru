"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { BookOpenIcon, ArrowUturnLeftIcon } from "@heroicons/react/24/outline";
import { deserializeProgress, progressKey, readerHref } from "@/lib/reader";

interface ReadGroupButtonProps {
  groupId: number;
  postCount: number;
  /**
   * "default": the group page's primary button (+ "start over" button).
   * "compact": a small pill for listing cards; same Read/Continue logic, no
   * start-over button, and the "Continue" word collapses on narrow screens.
   */
  variant?: "default" | "compact";
}

/**
 * Primary "Read" entry point for a group. Client component so it can pick up
 * saved reading progress from localStorage and offer "Continue" instead.
 * Renders the plain "Read" state on the server and only upgrades after
 * hydration, so there is no mismatch.
 */
export function ReadGroupButton({ groupId, postCount, variant = "default" }: ReadGroupButtonProps) {
  const [resumePage, setResumePage] = useState<number | null>(null);

  // Deferred like post-grid's layout restore: reading localStorage after
  // hydration avoids a server/client mismatch, and the timeout keeps the
  // setState out of the synchronous effect body. Always writes (progress or
  // null) so a soft navigation to a group without saved progress can't keep
  // showing the previous group's resume page.
  useEffect(() => {
    let stored: string | null = null;
    try {
      stored = localStorage.getItem(progressKey(groupId));
    } catch {
      // Storage blocked (e.g. privacy mode): treat as no saved progress.
    }
    const progress = deserializeProgress(stored, postCount);
    const nextResumePage = progress && progress.page > 1 ? progress.page : null;
    const timeout = window.setTimeout(() => {
      setResumePage(nextResumePage);
    }, 0);
    return () => window.clearTimeout(timeout);
  }, [groupId, postCount]);

  // Same threshold as the other reader entry points (groups listing,
  // post-page filmstrips): a single-image group has nothing to page through.
  if (postCount <= 1) return null;

  if (variant === "compact") {
    return (
      <Link
        href={readerHref(groupId, resumePage ?? 1)}
        // Reader routes load every group member and listings render dozens
        // of these; don't prefetch on view.
        prefetch={false}
        className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-blue-500/10 px-3 py-1 text-sm font-medium text-blue-600 transition-colors hover:bg-blue-500/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:text-blue-400"
        title={resumePage !== null ? `Continue reading from page ${resumePage}` : "Open in reader"}
      >
        <BookOpenIcon className="h-4 w-4" aria-hidden="true" />
        {resumePage !== null ? (
          <>
            <span className="sr-only sm:not-sr-only">Continue · </span>
            p. {resumePage}
          </>
        ) : (
          "Read"
        )}
      </Link>
    );
  }

  return (
    <div className="flex items-center gap-2">
      <Link
        href={readerHref(groupId, resumePage ?? 1)}
        // Reader routes load every group member; don't prefetch on view.
        prefetch={false}
        className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-500"
      >
        <BookOpenIcon className="h-4 w-4" />
        {resumePage !== null ? `Continue — p. ${resumePage}` : "Read"}
      </Link>
      {resumePage !== null && (
        <Link
          href={readerHref(groupId, 1)}
          prefetch={false}
          className="inline-flex items-center justify-center rounded-lg bg-zinc-200 p-2 text-zinc-500 transition-colors hover:bg-zinc-300 hover:text-zinc-800 dark:bg-zinc-700/50 dark:text-zinc-400 dark:hover:bg-zinc-700 dark:hover:text-zinc-200"
          title="Start over from page 1"
          aria-label="Start over from page 1"
        >
          <ArrowUturnLeftIcon className="h-4 w-4" />
        </Link>
      )}
    </div>
  );
}
