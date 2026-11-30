import { Suspense } from "react";
import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import Link from "next/link";
import { getCanonicalSourceUrl } from "@/lib/hydrus/url-parser";
import { buildPostUrl } from "@/lib/post-navigation";
import { getGroupDetail, getGroupFamily } from "@/lib/group-detail";
import {
  type FamilyMember,
  familyDisplayName,
  familyHeader,
  groupFallbackName,
  groupPagePath,
  memberLabel,
  memberLinkLabel,
  otherMembersSummary,
} from "@/lib/group-detail-view";
import { parseGroupPageParam } from "@/lib/group-page";
import { SourceBadge, sourceTypeLabel } from "@/components/source-badge";
import { PostCard } from "@/components/post-card";
import { Pagination } from "@/components/pagination";
import { ReadGroupButton } from "@/components/reader/read-group-button";
import { BackToGroupsLink } from "@/components/groups/back-to-groups-link";
import { ScrollToHash } from "@/components/groups/scroll-to-hash";
import { TranslateTitleButton } from "@/components/translate-title-button";
import { GridSkeleton, Skeleton } from "@/components/skeletons";
import { SourceType } from "@/generated/prisma/client";
import {
  ArrowLeftIcon,
  ArrowTopRightOnSquareIcon,
  ChevronRightIcon,
  PhotoIcon,
  UserIcon,
} from "@heroicons/react/24/outline";

interface GroupPageProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ page?: string | string[] }>;
}

function GroupPageSkeleton() {
  return (
    <div className="space-y-6" aria-busy="true" aria-label="Loading group">
      <div className="rounded-xl bg-white border border-zinc-200 dark:bg-zinc-800/80 dark:border-zinc-700/50 p-4 sm:p-5">
        <div className="flex items-center gap-4">
          <Skeleton className="h-10 w-10 shrink-0 rounded-lg" />
          <div className="min-w-0 space-y-2">
            <Skeleton className="h-6 w-48 max-w-full rounded" />
            <Skeleton className="h-4 w-32 rounded" />
          </div>
        </div>
      </div>
      <GridSkeleton count={12} />
    </div>
  );
}

function parseGroupId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id <= 2147483647 ? id : null;
}

export async function generateMetadata({ params }: GroupPageProps): Promise<Metadata> {
  const { id } = await params;
  const groupId = parseGroupId(id);
  const family = groupId === null ? null : await getGroupFamily(groupId);
  if (!family) return { title: "Not Found - Booru" };
  return { title: `${familyDisplayName(family)} - Booru` };
}

/** External link to one source group ("View source" when it is the only one). */
function SourceLink({ member, only }: { member: FamilyMember; only: boolean }) {
  const url = getCanonicalSourceUrl(member.sourceType as SourceType, member.sourceId);
  if (!url) return null;
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-2 rounded-lg bg-blue-500/10 px-4 py-2 text-sm font-medium text-blue-600 transition-colors hover:bg-blue-500/20 dark:text-blue-400"
    >
      {only ? "View source" : groupFallbackName(member)}
      <ArrowTopRightOnSquareIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
    </a>
  );
}

/**
 * Collapsed list of the family's other groups (e.g. the 94 other
 * collections a reused image belongs to): one summary line instead of a
 * badge per member.
 */
function OtherMembersDisclosure({ members }: { members: FamilyMember[] }) {
  if (members.length === 0) return null;
  return (
    <details className="group/others mt-3 border-t border-zinc-200 pt-3 text-sm dark:border-zinc-700/50">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200 [&::-webkit-details-marker]:hidden">
        <ChevronRightIcon className="h-4 w-4 shrink-0 transition-transform group-open/others:rotate-90" aria-hidden="true" />
        {otherMembersSummary(members)}
      </summary>
      <ul className="mt-2 max-h-72 space-y-1 overflow-y-auto pr-1">
        {members.map((member) => {
          const url =
            member.sourceType === SourceType.TITLE
              ? null
              : getCanonicalSourceUrl(member.sourceType as SourceType, member.sourceId);
          const label = memberLabel(member);
          return (
            <li key={member.id} className="flex min-w-0 items-center gap-2">
              <span className="w-20 shrink-0 text-xs text-zinc-400 dark:text-zinc-500">
                {sourceTypeLabel(member.sourceType)}
              </span>
              <Link
                href={`/groups/${member.id}`}
                className="min-w-0 truncate text-zinc-700 hover:text-blue-600 dark:text-zinc-300 dark:hover:text-blue-400"
                title={label}
              >
                {label}
              </Link>
              {url && (
                <a
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="shrink-0 text-zinc-400 hover:text-blue-600 dark:text-zinc-500 dark:hover:text-blue-400"
                  aria-label={`Open ${groupFallbackName(member)} source`}
                >
                  <ArrowTopRightOnSquareIcon className="h-4 w-4" aria-hidden="true" />
                </a>
              )}
            </li>
          );
        })}
      </ul>
    </details>
  );
}

async function GroupPageContent({ params, searchParams }: GroupPageProps) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const groupId = parseGroupId(id);
  if (groupId === null) notFound();

  const result = await getGroupDetail(groupId, parseGroupPageParam(query.page));
  if (result.kind === "not-found") notFound();
  if (result.kind === "redirect") redirect(groupPagePath(groupId, result.page));

  const { family, readGroupId, total, page, totalPages, members, creators } = result.detail;
  const header = familyHeader(family, groupId);
  const titleMember = header.titleMember;
  const onlyOneSource = header.sourceMembers.length === 1;

  return (
    <div className="space-y-6">
      {/* Header card: the same family identity whichever member is viewed */}
      <div className="rounded-xl bg-white border border-zinc-200 dark:bg-zinc-800/80 dark:border-zinc-700/50 p-4 sm:p-5">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 flex-1 items-start gap-3 sm:gap-4">
            <BackToGroupsLink
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-zinc-200 text-zinc-500 transition-colors hover:bg-zinc-300 hover:text-zinc-800 dark:bg-zinc-700/50 dark:text-zinc-400 dark:hover:bg-zinc-700 dark:hover:text-zinc-200"
              aria-label="Back to groups"
            >
              <ArrowLeftIcon className="h-5 w-5" />
            </BackToGroupsLink>

            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <div className="flex flex-wrap items-center gap-1.5">
                {header.sourceTypes.map((type) => (
                  <SourceBadge key={type} sourceType={type} />
                ))}
              </div>
              <h1 className="line-clamp-2 break-words text-lg font-bold sm:line-clamp-1" title={header.name}>
                {header.name}
              </h1>
              {titleMember?.title && (
                <TranslateTitleButton
                  groupId={titleMember.id}
                  title={titleMember.title}
                  existingTranslation={
                    titleMember.translatedTitle
                      ? {
                          translatedTitle: titleMember.translatedTitle,
                          sourceLanguage: titleMember.sourceLanguage,
                          targetLanguage: titleMember.targetLanguage,
                        }
                      : null
                  }
                />
              )}
              {/* Image count and creators: one line, creators truncate */}
              <div className="flex min-w-0 items-center gap-3 text-sm text-zinc-500 dark:text-zinc-400">
                <div className="flex shrink-0 items-center gap-1.5">
                  <PhotoIcon className="h-4 w-4" aria-hidden="true" />
                  <span>{total} images</span>
                </div>
                {creators.length > 0 && (
                  <>
                    <span className="text-zinc-300 dark:text-zinc-600" aria-hidden="true">•</span>
                    <div className="flex min-w-0 items-center gap-1.5">
                      <UserIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
                      <span className="sr-only">Creators:</span>
                      <span className="min-w-0 truncate" title={creators.join(", ")}>
                        {creators.map((creator, i) => (
                          <span key={creator}>
                            <Link
                              href={`/search?tags=${encodeURIComponent(creator)}`}
                              className="text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200 transition-colors"
                            >
                              {creator}
                            </Link>
                            {i < creators.length - 1 && <span className="text-zinc-300 dark:text-zinc-600">, </span>}
                          </span>
                        ))}
                      </span>
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>

          {/* Actions: wrap below the title on phones, right-aligned on desktop */}
          <div className="flex flex-wrap items-center gap-2 sm:shrink-0 sm:justify-end">
            <ReadGroupButton groupId={readGroupId} postCount={total} />
            {header.inlineSourceMembers.map((member) => (
              <SourceLink key={member.id} member={member} only={onlyOneSource} />
            ))}
          </div>
        </div>

        <OtherMembersDisclosure members={header.otherMembers} />
      </div>

      {totalPages > 1 && (
        <p className="text-sm text-zinc-500 dark:text-zinc-400">
          Showing {members[0]?.ordinal ?? 0}–{members[members.length - 1]?.ordinal ?? 0} of {total}
        </p>
      )}

      {/* Posts grid - uniform layout */}
      <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3">
        {members.map(({ ordinal, post }) => (
          // id anchors (absolute ordinal) let the reader's exit link
          // (?page=N#p<n>) scroll back to the page the user was on.
          // scroll-mt clears the sticky header.
          <div key={post.hash} id={`p${ordinal}`} className="group/post relative scroll-mt-20">
            <PostCard
              hash={post.hash}
              width={post.width}
              height={post.height}
              blurhash={post.blurhash}
              mimeType={post.mimeType}
              layout="grid"
              href={buildPostUrl(post.hash, groupId)}
              label={memberLinkLabel(ordinal, total)}
            />
            {/* Ordinal indicator (1-based reading order); the link carries it for screen readers */}
            <span
              className="absolute top-2 left-2 rounded-md bg-black/80 px-2 py-1 text-xs font-bold text-white pointer-events-none z-10 backdrop-blur-sm shadow-sm"
              aria-hidden="true"
            >
              {ordinal}
            </span>
          </div>
        ))}
      </div>

      {/* Keyed per page so each page's #p<n> anchor is honoured after soft navigation */}
      <ScrollToHash key={page} />

      {total === 0 && (
        <div className="rounded-xl bg-zinc-100 border border-zinc-200 dark:bg-zinc-800/80 dark:border-zinc-700/50 p-12 text-center">
          <PhotoIcon className="mx-auto h-12 w-12 text-zinc-400 dark:text-zinc-600" />
          <p className="mt-3 text-zinc-500 dark:text-zinc-400">No images in this group</p>
        </div>
      )}

      {totalPages > 1 && (
        // Scrolls rather than overflowing the viewport on phones.
        <div className="max-w-full overflow-x-auto">
          <div className="mx-auto w-max">
            <Pagination currentPage={page} totalPages={totalPages} />
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Render the group detail page: the family header and one page of the
 * group's members in reading order.
 */
export default function GroupPage(props: GroupPageProps) {
  return (
    <Suspense fallback={<GroupPageSkeleton />}>
      <GroupPageContent {...props} />
    </Suspense>
  );
}
