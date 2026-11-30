import { Suspense } from "react";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { SourceType } from "@/generated/prisma/client";

import { Pagination } from "@/components/pagination";
import { sourceTypeLabel } from "@/components/source-badge";
import { GroupListingCard } from "@/components/groups/group-listing-card";
import { RememberGroupsListing } from "@/components/groups/remember-groups-listing";
import { PageHeaderSkeleton, FiltersSkeleton, GroupCardSkeleton } from "@/components/skeletons";
import { GroupsSearchControls } from "@/components/groups-search-controls";
import { searchGroups, OrderOption } from "@/lib/groups";
import { parseGroupsPageParams, type GroupsPageRawParams } from "@/lib/groups-page-params";
import { ArrowPathIcon } from "@heroicons/react/24/outline";

export const metadata: Metadata = {
  title: "Groups - Booru",
  description: "Browse grouped posts by source",
};

interface GroupsPageProps {
  searchParams: Promise<GroupsPageRawParams>;
}

function GroupsPageSkeleton() {
  return (
    <div className="space-y-6" aria-busy="true" aria-label="Loading groups">
      <PageHeaderSkeleton />
      <FiltersSkeleton count={5} />
      <div className="space-y-4">
        {Array.from({ length: 5 }).map((_, i) => (
          <GroupCardSkeleton key={i} />
        ))}
      </div>
    </div>
  );
}

const SOURCE_TYPE_COLORS: Record<SourceType, string> = {
  [SourceType.PIXIV]: "bg-blue-100 text-blue-700 dark:bg-blue-500/20 dark:text-blue-400",
  [SourceType.TWITTER]: "bg-sky-100 text-sky-700 dark:bg-sky-500/20 dark:text-sky-400",
  [SourceType.DEVIANTART]: "bg-green-100 text-green-700 dark:bg-green-500/20 dark:text-green-400",
  [SourceType.DANBOORU]: "bg-yellow-100 text-yellow-700 dark:bg-yellow-500/20 dark:text-yellow-400",
  [SourceType.GELBOORU]: "bg-orange-100 text-orange-700 dark:bg-orange-500/20 dark:text-orange-400",
  [SourceType.TITLE]: "bg-purple-100 text-purple-700 dark:bg-purple-500/20 dark:text-purple-400",
  [SourceType.OTHER]: "bg-zinc-200 text-zinc-600 dark:bg-zinc-500/20 dark:text-zinc-400",
};

const ORDER_OPTIONS: ReadonlyArray<{ value: OrderOption; label: string }> = [
  { value: "random", label: "Random" },
  { value: "newest", label: "Newest" },
  { value: "oldest", label: "Oldest" },
  { value: "largest", label: "Largest" },
];

const FOCUS_RING =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 focus-visible:ring-offset-white dark:focus-visible:ring-offset-zinc-900";

const PAGE_SIZE = 50;

const formatCount = (n: number) => n.toLocaleString("en-US");

function createRandomSeed(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 8);
}

async function GroupsPageContent({ searchParams }: { searchParams: Promise<GroupsPageRawParams> }) {
  const params = await searchParams;
  const {
    typeFilter,
    order,
    page,
    seed: parsedSeed,
    query,
    creatorFilter,
  } = parseGroupsPageParams(params);

  // Redirect to include seed for stable random ordering across pagination
  if (order === "random" && !params.seed) {
    const newSeed = createRandomSeed();
    const redirectParams = new URLSearchParams();
    if (typeFilter) redirectParams.set("type", typeFilter);
    if (query) redirectParams.set("q", query);
    if (creatorFilter) redirectParams.set("creator", creatorFilter);
    redirectParams.set("order", "random");
    if (page > 1) redirectParams.set("page", page.toString());
    redirectParams.set("seed", newSeed);
    redirect(`/groups?${redirectParams.toString()}`);
  }

  const seed = parsedSeed;

  const {
    groups: families,
    typeCounts,
    allTypesCount,
    mergedTotal,
    filteredCount,
    totalPages,
  } = await searchGroups({
    typeFilter,
    query,
    creatorFilter,
    order,
    page,
    pageSize: PAGE_SIZE,
    seed,
  });

  // Build URL helper for maintaining state across navigation
  const buildUrl = (overrides: {
    type?: string | null;
    order?: OrderOption;
    page?: number;
    newSeed?: boolean;
  }) => {
    const params = new URLSearchParams();
    const newType = overrides.type === null ? undefined : (overrides.type ?? typeFilter);
    const newOrder = overrides.order ?? order;
    const newPage = overrides.page ?? page;
    const newSeed = overrides.newSeed ? createRandomSeed() : seed;

    if (newType) params.set("type", newType);
    if (query) params.set("q", query);
    if (creatorFilter) params.set("creator", creatorFilter);
    params.set("order", newOrder);
    if (newPage > 1) params.set("page", newPage.toString());
    if (newOrder === "random") params.set("seed", newSeed);

    const queryString = params.toString();
    return `/groups${queryString ? `?${queryString}` : ""}`;
  };

  const isFiltered = Boolean(typeFilter) || query !== "" || creatorFilter !== "";
  const countLabel = isFiltered
    ? `${formatCount(filteredCount)} matching of ${formatCount(mergedTotal)} groups`
    : `${formatCount(mergedTotal)} groups`;

  const chipClass = (active: boolean, idle: string) =>
    `inline-flex items-center gap-1 whitespace-nowrap rounded-full px-3 py-1 text-sm transition-colors ${FOCUS_RING} ${
      active ? "bg-blue-500 text-white" : idle
    }`;

  return (
    <div className="space-y-4 sm:space-y-6">
      {/* Lets group pages link back to exactly this listing view. */}
      <RememberGroupsListing />

      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h1 className="text-2xl font-bold">Groups</h1>
        <span className="text-sm text-zinc-500 dark:text-zinc-400" aria-live="polite">{countLabel}</span>
      </div>

      <GroupsSearchControls
        key={JSON.stringify([query, creatorFilter])}
        initialQuery={query}
        initialCreator={creatorFilter}
      />

      <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between md:gap-4">
        {/* Type chips: one horizontally scrollable row on phones, wrapping on
            wider screens. Counts are merged families under the current
            search, so a chip's number is the "matching" count it leads to. */}
        <nav
          aria-label="Filter by source"
          className="-mx-4 min-w-0 overflow-x-auto px-4 [scrollbar-width:none] md:mx-0 md:overflow-visible md:px-0 [&::-webkit-scrollbar]:hidden"
        >
          <ul className="flex w-max gap-2 py-0.5 md:w-auto md:flex-wrap">
            <li>
              <Link
                href={buildUrl({ type: null, page: 1 })}
                aria-current={!typeFilter ? "true" : undefined}
                className={chipClass(
                  !typeFilter,
                  "bg-zinc-200 text-zinc-700 hover:bg-zinc-300 dark:bg-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-700"
                )}
              >
                All
                <span className="tabular-nums opacity-75">{formatCount(allTypesCount)}</span>
              </Link>
            </li>
            {typeCounts.map(({ sourceType, count }) => (
              <li key={sourceType}>
                <Link
                  href={buildUrl({ type: sourceType, page: 1 })}
                  aria-current={typeFilter === sourceType ? "true" : undefined}
                  className={chipClass(
                    typeFilter === sourceType,
                    `${SOURCE_TYPE_COLORS[sourceType] ?? SOURCE_TYPE_COLORS[SourceType.OTHER]} hover:opacity-80`
                  )}
                >
                  {sourceTypeLabel(sourceType)}
                  <span className="tabular-nums opacity-75">{formatCount(count)}</span>
                </Link>
              </li>
            ))}
          </ul>
        </nav>

        {/* Sort: a compact segmented control + shuffle, one row at 390px. */}
        <div className="flex shrink-0 items-center gap-2">
          <span id="groups-sort-label" className="text-sm text-zinc-500 dark:text-zinc-400">Sort</span>
          <div
            role="group"
            aria-labelledby="groups-sort-label"
            className="inline-flex rounded-lg bg-zinc-200 p-0.5 dark:bg-zinc-800"
          >
            {ORDER_OPTIONS.map(({ value, label }) => (
              <Link
                key={value}
                href={buildUrl({ order: value, page: 1, newSeed: value === "random" && order !== "random" })}
                aria-current={order === value ? "true" : undefined}
                className={`rounded-md px-2 py-1 text-xs font-medium transition-colors sm:px-2.5 sm:text-sm ${FOCUS_RING} ${
                  order === value
                    ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-600 dark:text-white"
                    : "text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white"
                }`}
              >
                {label}
              </Link>
            ))}
          </div>
          {order === "random" && (
            <Link
              href={buildUrl({ page: 1, newSeed: true })}
              className={`rounded-lg bg-zinc-200 p-1.5 text-zinc-600 transition-colors hover:bg-zinc-300 hover:text-zinc-900 dark:bg-zinc-800 dark:text-zinc-400 dark:hover:bg-zinc-700 dark:hover:text-white ${FOCUS_RING}`}
              title="Shuffle"
              aria-label="Shuffle"
            >
              <ArrowPathIcon className="h-4 w-4" aria-hidden="true" />
            </Link>
          )}
        </div>
      </div>

      {/* Top pagination */}
      <Pagination currentPage={page} totalPages={totalPages} />

      {/* Groups list */}
      <div className="space-y-3 sm:space-y-4">
        {families.map((family) => (
          <GroupListingCard key={family.contentHash} group={family} />
        ))}

        {families.length === 0 && (
          <div className="rounded-lg bg-white border border-zinc-200 p-8 text-center text-zinc-500 dark:bg-zinc-800 dark:border-transparent dark:text-zinc-400">
            No groups found
          </div>
        )}
      </div>

      {/* Pagination */}
      <Pagination currentPage={page} totalPages={totalPages} />
    </div>
  );
}

/**
 * Render the Groups listing page with filters, ordering, thumbnails, and pagination.
 *
 * When the selected order is "random" and no `seed` is supplied, redirects to a URL that
 * includes a generated seed so random ordering remains stable across pagination.
 *
 * @param searchParams - A promise resolving to query parameters `{ type?, page?, order?, seed?, q?, creator? }`
 *   where `type` filters by source type, `page` selects the pagination page, `order` selects
 *   the sort mode (`"random" | "newest" | "oldest" | "largest"`), and `seed` stabilizes random order.
 * @returns A React element containing the groups listing UI.
 */
export default function GroupsPage({ searchParams }: GroupsPageProps) {
  return (
    <Suspense fallback={<GroupsPageSkeleton />}>
      <GroupsPageContent searchParams={searchParams} />
    </Suspense>
  );
}
