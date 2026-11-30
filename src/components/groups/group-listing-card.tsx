import Link from "next/link";
import {
  ArrowTopRightOnSquareIcon,
  PhotoIcon,
  UserIcon,
} from "@heroicons/react/24/outline";
import type { MergedGroup, MergedGroupMember } from "@/lib/groups";
import {
  groupCardHeader,
  imageCountLabel,
  moreMembersLabel,
  summarizeCreators,
  thumbnailLabel,
} from "@/lib/group-card";
import { groupPageHref } from "@/lib/group-page";
import { getCanonicalSourceUrl } from "@/lib/hydrus/url-parser";
import { buildPostUrl } from "@/lib/post-navigation";
import { SourceBadge, sourceTypeLabel } from "@/components/source-badge";
import { ReadGroupButton } from "@/components/reader/read-group-button";

const FOCUS_RING =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 focus-visible:ring-offset-white dark:focus-visible:ring-offset-zinc-900";

/** A source badge linking to the group's external source when it has one. */
function SourceLink({ group }: { group: MergedGroupMember }) {
  const url = getCanonicalSourceUrl(group.sourceType, group.sourceId);
  if (!url) {
    return <SourceBadge sourceType={group.sourceType} />;
  }
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      title={`View on ${sourceTypeLabel(group.sourceType)} (${group.sourceId})`}
      className={`inline-flex shrink-0 items-center gap-1 rounded-full text-zinc-400 transition-colors hover:text-blue-600 dark:text-zinc-500 dark:hover:text-blue-400 ${FOCUS_RING}`}
    >
      <SourceBadge sourceType={group.sourceType} />
      <ArrowTopRightOnSquareIcon className="h-3.5 w-3.5" aria-hidden="true" />
      <span className="sr-only">{group.sourceId} (opens source in a new tab)</span>
    </a>
  );
}

interface GroupListingCardProps {
  group: MergedGroup;
}

/**
 * One family on the groups listing. The header stays one bounded block no
 * matter how many groups the family holds: the family title (or primary
 * source id), the primary source plus a couple of other sources, a "+N more"
 * link, and one truncated creator line. Every link targets the primary group.
 */
export function GroupListingCard({ group }: GroupListingCardProps) {
  const header = groupCardHeader(group.groups, sourceTypeLabel);
  const { primary } = header;
  const groupHref = `/groups/${primary.id}`;
  const headingId = `group-card-${primary.id}`;
  const more = moreMembersLabel(header.hiddenTitleCount, header.hiddenSourceCount);
  const creators = summarizeCreators(group.creators, group.creatorCount);
  const labelTitle = header.isTitled ? header.headline : null;
  const remaining = group.postCount - group.posts.length;

  return (
    <article
      aria-labelledby={headingId}
      className="rounded-xl border border-zinc-200 bg-white p-3 transition-all duration-200 hover:border-zinc-300 hover:bg-zinc-50 hover:shadow-lg hover:shadow-black/10 dark:border-zinc-700/50 dark:bg-zinc-800/80 dark:hover:border-zinc-600/50 dark:hover:bg-zinc-800 dark:hover:shadow-black/20 sm:p-4"
    >
      <div className="mb-3 flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h2 id={headingId} className="truncate text-base font-semibold leading-snug text-zinc-900 dark:text-zinc-100">
            <Link
              href={groupHref}
              title={header.originalTitle ? `${header.headline} — ${header.originalTitle}` : header.headline}
              className={`rounded transition-colors hover:text-blue-600 dark:hover:text-blue-400 ${FOCUS_RING}`}
            >
              {header.headline}
            </Link>
          </h2>

          <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm text-zinc-500 dark:text-zinc-400">
            <SourceLink group={primary} />
            {header.extraSources.map((source) => (
              <SourceLink key={source.id} group={source} />
            ))}
            {more && (
              <Link
                href={groupHref}
                className={`shrink-0 whitespace-nowrap rounded text-xs font-medium text-zinc-500 transition-colors hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200 ${FOCUS_RING}`}
              >
                {more}
              </Link>
            )}
            {creators.shown.length > 0 && (
              <span className="flex min-w-0 max-w-full items-center gap-1">
                <UserIcon className="h-4 w-4 shrink-0 text-zinc-400 dark:text-zinc-500" aria-hidden="true" />
                <span className="sr-only">Creators:</span>
                <span className="min-w-0 truncate">
                  {creators.shown.map((creator, i) => (
                    <span key={creator}>
                      {i > 0 && ", "}
                      <Link
                        href={`/search?tags=${encodeURIComponent(creator)}`}
                        className={`rounded transition-colors hover:text-zinc-800 dark:hover:text-zinc-200 ${FOCUS_RING}`}
                      >
                        {creator}
                      </Link>
                    </span>
                  ))}
                </span>
                {creators.hiddenCount > 0 && (
                  <span className="shrink-0 whitespace-nowrap text-xs">
                    +{creators.hiddenCount}
                    <span className="sr-only"> more creators</span>
                  </span>
                )}
              </span>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <ReadGroupButton groupId={primary.id} postCount={group.postCount} variant="compact" />
          <span
            className="inline-flex items-center gap-1 whitespace-nowrap rounded-full bg-zinc-200 px-2.5 py-1 text-sm font-medium text-zinc-700 dark:bg-zinc-700/80 dark:text-zinc-300"
            title={imageCountLabel(group.postCount)}
          >
            <PhotoIcon className="h-4 w-4 text-zinc-400 dark:text-zinc-500" aria-hidden="true" />
            {/* Generic spans can't carry an announced aria-label; the
                visually-hidden suffix gives the pill its "15 images" name. */}
            {group.postCount}
            <span className="sr-only"> images</span>
          </span>
        </div>
      </div>

      {/* Preview filmstrip: badges are 1-based reading ordinals (index + 1),
          matching the group page and post filmstrip, never raw positions. */}
      <div className="relative flex snap-x gap-2 overflow-x-auto p-0.5 pb-2 scrollbar-thin scrollbar-track-transparent scrollbar-thumb-zinc-300 dark:scrollbar-thumb-zinc-600">
        {group.posts.map((pg, index) => {
          const ordinal = index + 1;
          return (
            <Link
              key={pg.post.hash}
              // ?in= pins the post page's arrows to this card's group,
              // so navigation follows the sequence the user clicked from.
              href={buildPostUrl(pg.post.hash, primary.id)}
              aria-label={thumbnailLabel(ordinal, group.postCount, labelTitle)}
              className={`relative shrink-0 snap-start overflow-hidden rounded-lg bg-zinc-200 transition-all duration-200 hover:scale-[1.03] hover:shadow-md hover:shadow-black/20 hover:ring-2 hover:ring-blue-500 dark:bg-zinc-700 dark:hover:shadow-black/30 ${FOCUS_RING}`}
            >
              {/* eslint-disable-next-line @next/next/no-img-element -- thumbnails are served pre-sized by /api/thumbnails */}
              <img
                src={`/api/thumbnails/${pg.post.hash}.webp`}
                alt=""
                loading="lazy"
                className="h-36 w-auto object-cover sm:h-44"
                style={
                  pg.post.width && pg.post.height
                    ? { aspectRatio: `${pg.post.width} / ${pg.post.height}` }
                    : { aspectRatio: "1" }
                }
              />
              <span
                aria-hidden="true"
                className="absolute bottom-1.5 right-1.5 rounded-md bg-black/60 px-2 py-0.5 text-xs font-semibold text-white backdrop-blur-sm dark:bg-black/75"
              >
                {ordinal}
              </span>
            </Link>
          );
        })}
        {remaining > 0 && (
          <Link
            href={groupPageHref(primary.id, group.posts.length + 1)}
            className={`relative flex h-36 w-24 shrink-0 flex-col items-center justify-center gap-1 rounded-lg bg-zinc-200 text-zinc-500 transition-all duration-200 hover:bg-zinc-300 hover:text-zinc-700 dark:bg-zinc-700/80 dark:text-zinc-400 dark:hover:bg-zinc-600 dark:hover:text-zinc-200 sm:h-44 sm:w-28 ${FOCUS_RING}`}
          >
            <span className="text-2xl font-bold">+{remaining}</span>
            <span className="text-xs">
              more<span className="sr-only"> images</span>
            </span>
          </Link>
        )}
      </div>
    </article>
  );
}
