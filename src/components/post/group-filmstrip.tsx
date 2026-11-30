"use client";

import Link from "next/link";
import { useEffect, useRef } from "react";
import { ThumbnailCard } from "../thumbnail-card";
import { Filmstrip } from "../filmstrip";
import { GroupNavStatus } from "./group-nav-status";
import { buildPostUrl } from "@/lib/post-navigation";
import { groupPageHref } from "@/lib/group-page";
import { hiddenRuns, stripItemLabel, type HiddenRun } from "@/lib/filmstrip-groups";
import type { PostSummary } from "@/types/post";

interface GroupPost {
  post: PostSummary;
}

interface GroupFilmstripProps {
  posts: GroupPost[];
  currentHash: string;
  /**
   * Group these posts belong to. Thumbnail links carry it as ?in= so
   * navigation stays pinned to this group after clicking into it.
   */
  groupId?: number;
  /** Whether arrow-key/swipe navigation currently follows this group. */
  isActiveNav?: boolean;
  /**
   * URL of the current post with this group as navigation context. Rendered
   * as a "navigate this group" link when the group is not the active
   * context, so the user can hand the arrows to this group without leaving
   * the image they are on.
   */
  switchNavUrl?: string;
  /** Height class for thumbnails (default: h-32) */
  heightClass?: string;
  /** Absolute index of `posts[0]` when `posts` is a window of the group. */
  offset?: number;
  /** Full group size when `posts` is a window of the group. */
  total?: number;
  /** Accessible name of the strip (e.g. the group's title). */
  label?: string;
}

/**
 * Client component for group filmstrip with scroll indicators.
 * Automatically scrolls to the current post on mount.
 */
export function GroupFilmstrip({
  posts,
  currentHash,
  groupId,
  isActiveNav = false,
  switchNavUrl,
  heightClass = "h-32",
  offset = 0,
  total = posts.length,
  label,
}: GroupFilmstripProps) {
  const currentRef = useRef<HTMLAnchorElement>(null);

  // Auto-scroll to current item on mount (horizontal only, no page scroll)
  useEffect(() => {
    const el = currentRef.current;
    if (!el) return;

    // Find scrollable parent
    let parent = el.parentElement;
    while (parent) {
      const overflow = getComputedStyle(parent).overflowX;
      if (overflow === "auto" || overflow === "scroll") break;
      parent = parent.parentElement;
    }
    if (parent) {
      // Use getBoundingClientRect to get accurate position regardless of offsetParent
      const elRect = el.getBoundingClientRect();
      const parentRect = parent.getBoundingClientRect();
      const left = elRect.left - parentRect.left + parent.scrollLeft;
      // Disable smooth scroll temporarily for instant jump
      const prevBehavior = parent.style.scrollBehavior;
      parent.style.scrollBehavior = "auto";
      parent.scrollLeft = Math.max(0, left - (parent.clientWidth - el.offsetWidth) / 2);
      parent.style.scrollBehavior = prevBehavior;
    }
  }, [currentHash]);

  const windowIndex = posts.findIndex(pg => pg.post.hash === currentHash);
  const currentIndex = windowIndex === -1 ? -1 : offset + windowIndex;
  const hidden = hiddenRuns(offset, posts.length, total);

  return (
    <div className="space-y-2">
      {currentIndex !== -1 && (
        <GroupNavStatus
          ordinal={currentIndex + 1}
          total={total}
          isActiveNav={isActiveNav}
          switchNavUrl={switchNavUrl}
        />
      )}

      <Filmstrip scrollAmount={200} label={label}>
        {hidden.before && groupId !== undefined && (
          <TruncationLink groupId={groupId} run={hidden.before} side="before" />
        )}
        {posts.map((pg, index) => {
          const isCurrent = pg.post.hash === currentHash;
          const ordinal = offset + index + 1;
          return (
            <Link
              key={pg.post.hash}
              ref={isCurrent ? currentRef : null}
              href={buildPostUrl(pg.post.hash, groupId)}
              aria-label={stripItemLabel(ordinal, total)}
              aria-current={isCurrent ? "page" : undefined}
              className={`relative shrink-0 rounded-lg bg-zinc-300 dark:bg-zinc-700 snap-start transition-all duration-200 ${
                isCurrent
                  ? "ring-2 ring-blue-500 scale-[1.02]"
                  : "hover:ring-2 hover:ring-blue-400 hover:scale-[1.02] opacity-80 hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
              }`}
            >
              <ThumbnailCard
                hash={pg.post.hash}
                width={pg.post.width}
                height={pg.post.height}
                blurhash={pg.post.blurhash}
                mimeType={pg.post.mimeType}
                heightClass={heightClass}
                showMediaBadge={true}
                className="rounded-lg"
              >
                {/* Ordinal badge (1-based reading order; raw Hydrus positions
                    can be sparse or duplicated, so show the ordinal). The
                    link's aria-label already names it. */}
                <span
                  aria-hidden="true"
                  className={`absolute bottom-1.5 right-1.5 rounded-md px-2 py-0.5 text-xs font-semibold ${
                    isCurrent
                      ? "bg-blue-500 text-white"
                      : "bg-black/70 text-white"
                  }`}
                >
                  {ordinal}
                </span>
              </ThumbnailCard>
            </Link>
          );
        })}
        {hidden.after && groupId !== undefined && (
          <TruncationLink groupId={groupId} run={hidden.after} side="after" />
        )}
      </Filmstrip>
    </div>
  );
}

/**
 * "+N" tile at a windowed strip's end. Opens the paginated group page at the
 * hidden member adjacent to the window, so it lands on the right page.
 */
function TruncationLink({
  groupId,
  run,
  side,
}: {
  groupId: number;
  run: HiddenRun;
  side: "before" | "after";
}) {
  const description = `${run.count} more ${side === "before" ? "earlier" : "later"} ${
    run.count === 1 ? "page" : "pages"
  } in this group`;
  return (
    <Link
      href={groupPageHref(groupId, run.nearestOrdinal)}
      className="flex w-20 shrink-0 self-stretch snap-start items-center justify-center rounded-lg bg-zinc-100 text-sm font-medium text-zinc-500 transition-colors hover:bg-zinc-200 hover:text-zinc-800 dark:bg-zinc-700/50 dark:text-zinc-400 dark:hover:bg-zinc-700 dark:hover:text-zinc-200"
      aria-label={description}
      title={description}
    >
      +{run.count}
    </Link>
  );
}
