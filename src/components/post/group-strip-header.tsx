import Link from "next/link";
import { ArrowTopRightOnSquareIcon, BookOpenIcon } from "@heroicons/react/24/outline";
import { SourceBadge, sourceTypeLabel } from "@/components/source-badge";
import { getCanonicalSourceUrl } from "@/lib/hydrus/url-parser";
import { groupPageHref } from "@/lib/group-page";
import { readerHref } from "@/lib/reader";
import type { FamilyTitle } from "@/lib/group-family";
import type { SourceType } from "@/generated/prisma/enums";

interface GroupStripHeaderProps {
  group: {
    id: number;
    sourceType: SourceType;
    sourceId: string;
    displayTitle: FamilyTitle;
  };
  memberCount: number;
  /** 1-based ordinal of the current post in the group. */
  ordinal: number;
}

/**
 * Title-first header for a group strip on the post page: the collection title
 * (translation preferred) on its own truncating row, then a compact actions
 * row — source badge, external source link, size and Read — that fits a
 * 390px phone without wrapping mid-label.
 */
export function GroupStripHeader({ group, memberCount, ordinal }: GroupStripHeaderProps) {
  const { title, originalTitle, otherTitleCount } = group.displayTitle;
  const sourceUrl = getCanonicalSourceUrl(group.sourceType, group.sourceId);
  const label = sourceTypeLabel(group.sourceType);
  const fallbackTitle = group.sourceType === "TITLE" ? "Untitled collection" : `${label} #${group.sourceId}`;
  const hoverTitle = title ? (originalTitle ? `${title}\n${originalTitle}` : title) : fallbackTitle;

  return (
    <div className="mb-3 space-y-2">
      <div className="flex min-w-0 items-baseline gap-2">
        <Link
          href={groupPageHref(group.id, ordinal)}
          className={`min-w-0 truncate transition-colors hover:underline ${
            title
              ? "font-medium text-zinc-900 dark:text-zinc-100"
              : "text-zinc-500 dark:text-zinc-400"
          }`}
          title={hoverTitle}
        >
          {title ?? fallbackTitle}
        </Link>
        {otherTitleCount > 0 && (
          <Link
            href={groupPageHref(group.id)}
            className="shrink-0 whitespace-nowrap text-xs text-zinc-500 transition-colors hover:text-zinc-800 hover:underline dark:text-zinc-400 dark:hover:text-zinc-200"
            title="These images also carry other collection titles; the group page lists them"
          >
            +{otherTitleCount} other {otherTitleCount === 1 ? "title" : "titles"}
          </Link>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        {sourceUrl ? (
          // The badge doubles as the compact source link: one pill instead of
          // badge + "View source", so the row fits a phone.
          <a
            href={sourceUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 whitespace-nowrap rounded-full text-blue-600 transition-opacity hover:opacity-80 dark:text-blue-400"
            title={`Open the original on ${label}`}
          >
            <SourceBadge sourceType={group.sourceType} />
            <span className="sr-only">source</span>
            <ArrowTopRightOnSquareIcon className="h-4 w-4" aria-hidden="true" />
          </a>
        ) : (
          <SourceBadge sourceType={group.sourceType} />
        )}
        <span className="whitespace-nowrap text-sm text-zinc-500 dark:text-zinc-400">
          {memberCount} images
        </span>
        <Link
          href={readerHref(group.id, Math.max(ordinal, 1))}
          // Reader routes load every group member; don't prefetch on view.
          prefetch={false}
          className="ml-auto inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg bg-blue-500/10 px-3 py-1.5 text-sm font-medium text-blue-600 transition-colors hover:bg-blue-500/20 dark:text-blue-400"
          title="Open this group in the reader from the current image"
        >
          <BookOpenIcon className="h-4 w-4" aria-hidden="true" />
          Read
        </Link>
      </div>
    </div>
  );
}
