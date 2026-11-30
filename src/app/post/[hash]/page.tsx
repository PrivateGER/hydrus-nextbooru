import { Suspense, cache } from "react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import Link from "next/link";
import { prisma } from "@/lib/db";
import { TagSidebar } from "@/components/tag-sidebar";
import { MediaViewer } from "@/components/media-viewer";
import { FileDetails } from "@/components/post/file-details";
import { KeyboardNavigation } from "@/components/post/keyboard-navigation";
import { getDisplaySources } from "@/lib/hydrus/url-parser";
import { SourceLink } from "@/components/source-link";
import { sourceTypeLabel } from "@/components/source-badge";
import { TagCategory } from "@/generated/prisma/enums";
import { isValidCreatorName } from "@/lib/groups";
import { NoteCard } from "@/components/note-card";
import { TranslateImageButton } from "@/components/translate-image-button";
import { RelatedPosts, RelatedPostsSkeleton } from "@/components/post/related-posts";
import { RecordView } from "@/components/post/record-view";
import { GroupFilmstrip } from "@/components/post/group-filmstrip";
import { GroupNavStatus } from "@/components/post/group-nav-status";
import { GroupStripHeader } from "@/components/post/group-strip-header";
import { dedupeFilmstripGroups, filmstripRange, selectStrips } from "@/lib/filmstrip-groups";
import { getGroupMemberWindows, getPostGroupMemberships } from "@/lib/post-groups";
import {
  selectNavigationGroup,
  buildPostUrl,
  parseGroupIdParam,
  parseSearchContext,
  buildSearchPostUrl,
  parseGalleryContext,
  buildGalleryPostUrl,
  postBackLink,
} from "@/lib/post-navigation";
import { findSearchNeighbors, findGalleryNeighbors } from "@/lib/search";
import { findRotationNeighbors } from "@/lib/random-order";
import { ChevronDownIcon } from "@heroicons/react/24/outline";

interface PostPageProps {
  params: Promise<{ hash: string }>;
  searchParams: Promise<{
    in?: string | string[];
    ctx?: string | string[];
    tags?: string | string[];
    sort?: string | string[];
    seed?: string | string[];
    page?: string | string[];
  }>;
}

export async function generateMetadata({ params }: PostPageProps): Promise<Metadata> {
  const { hash } = await params;

  if (!/^[a-fA-F0-9]{64}$/i.test(hash)) {
    return { title: "Not Found - Booru" };
  }

  const post = await getPost(hash.toLowerCase());

  if (!post) {
    return { title: "Not Found - Booru" };
  }

  const artists = post.tags.filter(t => t.tag.category === "ARTIST").map(t => t.tag.name);
  const characters = post.tags.filter(t => t.tag.category === "CHARACTER").map(t => t.tag.name);
  const copyrights = post.tags.filter(t => t.tag.category === "COPYRIGHT").map(t => t.tag.name);
  const groupTitle = post.groups.find((pg) => pg.group.title)?.group.title;
  const titleArtists = artists.filter(isValidCreatorName).slice(0, 2);

  // Build title: prefer group title, then artist, then hash
  const title = groupTitle
    || (titleArtists.length > 0 ? `Art by ${titleArtists.join(", ")}` : null)
    || `Post ${hash.slice(0, 8)}`;

  // Build description from characters and copyrights
  const parts: string[] = [];
  if (characters.length > 0) parts.push(characters.slice(0, 3).join(", "));
  if (copyrights.length > 0) parts.push(`(${copyrights.slice(0, 2).join(", ")})`);
  const description = parts.length > 0 ? parts.join(" ") : "View post on Booru";

  return {
    title: `${title} - Booru`,
    description,
    openGraph: {
      title,
      description,
      images: [`/api/thumbnails/${post.hash}.webp?size=preview`],
    },
    twitter: {
      card: "summary_large_image",
      title,
      description,
      images: [`/api/thumbnails/${post.hash}.webp?size=preview`],
    },
  };
}


const getPost = cache(async (hash: string) => {
  const post = await prisma.post.findUnique({
    where: { hash },
    include: {
      favorite: { select: { postId: true } },
      tags: {
        include: {
          tag: true,
        },
      },
      notes: {
        include: { translation: true },
        orderBy: { name: "asc" },
      },
      // Group rows only (no members): a post can sit in 100+ groups with
      // hundreds of members each. Strips load bounded member windows
      // separately (see getGroupMemberWindows).
      groups: {
        include: {
          group: {
            include: { translation: true },
          },
        },
        // Stable group order so filmstrips don't reshuffle between posts.
        orderBy: { groupId: "asc" },
      },
      imageTextRegions: {
        orderBy: { readingOrder: "asc" },
      },
    },
  });

  return post;
});

/**
 * Render the post detail page for a given post hash.
 *
 * Validates the provided hash and loads the post from the database; if the hash is malformed
 * or the post cannot be found, the route will trigger a notFound response. The rendered page
 * includes the media viewer, tag sidebar, notes list (with NoteCard), an image translation button,
 * source links, file details (with a generated download filename), related-image filmstrips for groups,
 * and keyboard/prev-next navigation when available.
 *
 * Note: This page intentionally omits a top-level Suspense skeleton fallback to keep the previous
 * post visible during navigation, providing a smoother experience when browsing through posts in
 * a gallery. Component-level Suspense boundaries remain in place (e.g., RelatedPosts streams in
 * with its own skeleton) to allow heavier queries to load independently without blocking the
 * main content.
 *
 * @param params - An object (awaitable) that resolves to route parameters containing `hash`, the 64-character post identifier.
 * @returns The React element representing the post detail page.
 */
export default async function PostPage({ params, searchParams }: PostPageProps) {
  const [
    { hash },
    { in: inParam, ctx: ctxParam, tags: tagsParam, sort: sortParam, seed: seedParam, page: pageParam },
  ] = await Promise.all([params, searchParams]);

  // Validate hash format (64 hex characters)
  if (!/^[a-fA-F0-9]{64}$/i.test(hash)) {
    notFound();
  }

  // Group membership summaries (size, this post's ordinal, ordered-member
  // fingerprint) for every group the post is in, fetched alongside the post.
  const [post, membershipRows] = await Promise.all([
    getPost(hash.toLowerCase()),
    getPostGroupMemberships(hash.toLowerCase()),
  ]);

  if (!post) {
    notFound();
  }

  const tags = post.tags.map((pt) => pt.tag);

  const memberships = new Map(membershipRows.map((m) => [m.groupId, m]));

  // Groups holding the same posts in the same order (e.g. a Pixiv work and
  // its synthetic TITLE collection, or 95 title collections of one reused
  // image) collapse to one strip that keeps one title and counts the rest.
  const groups = dedupeFilmstripGroups(
    post.groups.flatMap((pg) => {
      const membership = memberships.get(pg.groupId);
      if (!membership) return [];
      return [{
        ...pg.group,
        memberCount: membership.memberCount,
        ordinal: membership.ordinal,
        sequenceKey: membership.sequenceKey,
        currentPosition: pg.position,
      }];
    })
  );

  // Prev/next follow ONE deterministic context, carried on every navigation
  // URL so arrows keep following it across posts. Precedence:
  // 1. A listing the user came from — a search (?ctx=search&tags=...) or the
  //    gallery (?ctx=gallery&sort=...): keyset/rotation neighbors within
  //    that same listing.
  // 2. A group: the one named by ?in= when the post belongs to it, otherwise
  //    the best-ranked multi-post group.
  const searchContext = parseSearchContext(ctxParam, tagsParam, pageParam);
  const galleryContext = searchContext
    ? undefined
    : parseGalleryContext(ctxParam, sortParam, seedParam, pageParam);
  const hasListingContext = Boolean(searchContext || galleryContext);
  const navGroup = selectNavigationGroup(groups, parseGroupIdParam(inParam));
  const groupNav = !hasListingContext ? navGroup : undefined;

  // The navigation group's strip plus a few others render with thumbnails;
  // the rest collapse into compact rows. Only expanded strips load members,
  // each a bounded window around this post — the nav group's window always
  // holds its prev/next neighbours.
  const { expanded, collapsed } = selectStrips(groups, navGroup?.id);

  const [windows, listingNeighbors] = await Promise.all([
    getGroupMemberWindows(
      expanded.map((g) => ({ groupId: g.id, ...filmstripRange(g.ordinal, g.memberCount) }))
    ),
    searchContext
      ? findSearchNeighbors({ id: post.id, importedAt: post.importedAt }, searchContext.tags)
      : galleryContext
        ? galleryContext.sort === "random"
          ? findRotationNeighbors(post.hash, galleryContext.seed!)
          : findGalleryNeighbors({ id: post.id, importedAt: post.importedAt }, galleryContext.sort)
        : undefined,
  ]);

  let prevUrl: string | undefined;
  let nextUrl: string | undefined;
  let currentPosition: number | undefined;
  let totalCount: number | undefined;

  if (searchContext && listingNeighbors) {
    if (listingNeighbors.prevHash) {
      prevUrl = buildSearchPostUrl(listingNeighbors.prevHash, searchContext);
    }
    if (listingNeighbors.nextHash) {
      nextUrl = buildSearchPostUrl(listingNeighbors.nextHash, searchContext);
    }
  } else if (galleryContext && listingNeighbors) {
    if (listingNeighbors.prevHash) {
      prevUrl = buildGalleryPostUrl(listingNeighbors.prevHash, galleryContext);
    }
    if (listingNeighbors.nextHash) {
      nextUrl = buildGalleryPostUrl(listingNeighbors.nextHash, galleryContext);
    }
  } else if (groupNav) {
    const members = windows.get(groupNav.id) ?? [];
    currentPosition = groupNav.ordinal;
    totalCount = groupNav.memberCount;
    const prev = members.find((m) => m.ordinal === groupNav.ordinal - 1);
    const next = members.find((m) => m.ordinal === groupNav.ordinal + 1);
    if (prev) prevUrl = buildPostUrl(prev.post.hash, groupNav.id);
    if (next) nextUrl = buildPostUrl(next.post.hash, groupNav.id);
  }

  const backLink = postBackLink({
    search: searchContext,
    gallery: galleryContext,
    navGroup: groupNav && { id: groupNav.id, ordinal: groupNav.ordinal },
  });

  // Build download filename: artist_character_hash_pagenum.ext
  const sanitize = (str: string) =>
    str
      .replace(/[<>:"/\\|?*]/g, "")
      .replace(/\s+/g, "_")
      .replace(/_+/g, "_")
      .slice(0, 30);

  // Prefer artist tags that aren't purely numeric (IDs)
  const artistTags = tags.filter((t) => t.category === TagCategory.ARTIST);
  const artistTag =
    artistTags.find((t) => !/^\d+$/.test(t.name))?.name ||
    artistTags[0]?.name;

  // Get first character tag
  const characterTag = tags.find((t) => t.category === TagCategory.CHARACTER)?.name;

  // Get page number from first group (if in a multi-post group)
  const pageNum = groups.find((g) => g.memberCount > 1)?.currentPosition;

  const downloadFilename = [
    artistTag && sanitize(artistTag),
    characterTag && sanitize(characterTag),
    post.hash.slice(0, 8),
    pageNum !== undefined && `p${pageNum}`,
  ]
    .filter(Boolean)
    .join("_") + `.${post.extension}`;

  return (
    <div className="flex flex-col lg:flex-row gap-6">
      {/* Keyboard navigation handler */}
      <KeyboardNavigation
        prevUrl={prevUrl}
        nextUrl={nextUrl}
      />

      {/* Implicit engagement signal for the "For You" feed */}
      <RecordView hash={post.hash} />

      <div className="order-last lg:order-first">
        <TagSidebar tags={tags} />
      </div>

      {/* Main content */}
      <div className="flex-1 min-w-0 space-y-4">
        {/* Media viewer */}
        <MediaViewer
          hash={post.hash}
          extension={post.extension}
          mimeType={post.mimeType}
          width={post.width}
          height={post.height}
          blurhash={post.blurhash}
          prevUrl={prevUrl}
          nextUrl={nextUrl}
          currentPosition={currentPosition}
          totalCount={totalCount}
          textRegions={post.imageTextRegions.map((region) => ({
            readingOrder: region.readingOrder,
            x: region.x,
            y: region.y,
            width: region.width,
            height: region.height,
            ocrText: region.ocrText,
            translatedText: region.translatedText,
            sourceLanguage: region.sourceLanguage,
            textColorFg: region.textColorFg,
            textColorBg: region.textColorBg,
            cropVersion: post.ocrScannedAt?.getTime() ?? 0,
          }))}
          ocrEnabled={Boolean(process.env.OCR_SERVICE_URL?.trim())}
        />

        {/* Notes */}
        {post.notes.length > 0 && (
          <div className="rounded-lg bg-white border border-zinc-200 dark:bg-zinc-800 dark:border-transparent p-4">
            <h2 className="mb-3 text-lg font-semibold">Notes</h2>
            <div className="space-y-3">
              {post.notes.map((note) => (
                <NoteCard key={note.id} note={note} />
              ))}
            </div>
          </div>
        )}

        {/* Translate Image */}
        <TranslateImageButton
          hash={post.hash}
          mimeType={post.mimeType}
          existingTranslation={
            post.imageTranslatedText
              ? {
                  translatedText: post.imageTranslatedText,
                  sourceLanguage: post.imageSourceLanguage,
                  targetLanguage: post.imageTargetLanguage,
                }
              : null
          }
        />

        {/* Source URLs */}
        {(() => {
          const sources = getDisplaySources(post.sourceUrls);
          if (sources.length === 0) return null;
          return (
            <div className="rounded-lg bg-white border border-zinc-200 dark:bg-zinc-800 dark:border-transparent p-4">
              <h2 className="mb-3 text-lg font-semibold">Sources</h2>
              <ul className="space-y-2 text-sm">
                {sources.map((source, i) => (
                  <li key={i}>
                    <SourceLink source={source} />
                  </li>
                ))}
              </ul>
            </div>
          );
        })()}

        {/* File details */}
        <FileDetails
          hash={post.hash}
          extension={post.extension}
          mimeType={post.mimeType}
          width={post.width}
          height={post.height}
          fileSize={post.fileSize}
          duration={post.duration}
          hasAudio={post.hasAudio}
          importedAt={post.importedAt}
          downloadFilename={downloadFilename}
          favorited={post.favorite !== null}
        />

        {/* Groups this post belongs to: horizontal filmstrips, then the rest
            behind a disclosure */}
        {(expanded.length > 0 || collapsed.length > 0) && (
          <section aria-label="Groups" className="space-y-4">
            {expanded.map((group) => {
              const isActiveNav = groupNav?.id === group.id;
              const { offset } = filmstripRange(group.ordinal, group.memberCount);
              return (
                <div
                  key={group.id}
                  className="rounded-lg bg-white border border-zinc-200 dark:bg-zinc-800 dark:border-transparent p-4"
                >
                  <GroupStripHeader group={group} memberCount={group.memberCount} ordinal={group.ordinal} />
                  <GroupFilmstrip
                    posts={windows.get(group.id) ?? []}
                    offset={offset}
                    total={group.memberCount}
                    currentHash={post.hash}
                    groupId={group.id}
                    isActiveNav={isActiveNav}
                    switchNavUrl={isActiveNav ? undefined : buildPostUrl(post.hash, group.id)}
                    label={group.displayTitle.title ?? `${sourceTypeLabel(group.sourceType)} #${group.sourceId}`}
                  />
                </div>
              );
            })}

            {collapsed.length > 0 && (
              <details className="group/more rounded-lg bg-white border border-zinc-200 dark:bg-zinc-800 dark:border-transparent">
                <summary className="flex cursor-pointer list-none items-center gap-2 rounded-lg px-4 py-3 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-50 dark:text-zinc-300 dark:hover:bg-zinc-700/40 [&::-webkit-details-marker]:hidden">
                  <ChevronDownIcon className="h-4 w-4 shrink-0 transition-transform group-open/more:rotate-180" aria-hidden="true" />
                  <span className="group-open/more:hidden">
                    Show {collapsed.length} more {collapsed.length === 1 ? "group" : "groups"}
                  </span>
                  <span className="hidden group-open/more:inline">
                    Hide {collapsed.length} more {collapsed.length === 1 ? "group" : "groups"}
                  </span>
                </summary>
                <ul className="divide-y divide-zinc-200 border-t border-zinc-200 dark:divide-zinc-700 dark:border-zinc-700">
                  {collapsed.map((group) => (
                    <li key={group.id} className="p-4">
                      <GroupStripHeader group={group} memberCount={group.memberCount} ordinal={group.ordinal} />
                      <GroupNavStatus
                        ordinal={group.ordinal}
                        total={group.memberCount}
                        isActiveNav={groupNav?.id === group.id}
                        switchNavUrl={buildPostUrl(post.hash, group.id)}
                      />
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </section>
        )}

        {/* Related posts based on tags and embeddings */}
        <Suspense fallback={<RelatedPostsSkeleton />}>
          <RelatedPosts hash={post.hash} />
        </Suspense>

        {/* Navigation */}
        <div className="flex items-center justify-between text-sm">
          <Link href={backLink.href} className="text-blue-600 hover:underline dark:text-blue-400">
            &larr; {backLink.label}
          </Link>
          <div className="flex items-center gap-4 text-zinc-400 dark:text-zinc-500">
            {prevUrl && (
              <Link href={prevUrl} className="hover:text-zinc-700 dark:hover:text-zinc-300">
                &larr; Prev
              </Link>
            )}
            {nextUrl && (
              <Link href={nextUrl} className="hover:text-zinc-700 dark:hover:text-zinc-300">
                Next &rarr;
              </Link>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
