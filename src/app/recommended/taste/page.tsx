import { Suspense } from "react";
import type { Metadata } from "next";
import Link from "next/link";
import { connection } from "next/server";
import { ChartPieIcon, CursorArrowRaysIcon, EyeIcon, FilmIcon, HeartIcon, NoSymbolIcon } from "@heroicons/react/24/outline";
import { TagCategory } from "@/generated/prisma/enums";
import { prisma } from "@/lib/db";
import { postCardSelect } from "@/lib/post-select";
import { getLatestTasteProfile } from "@/lib/taste-profile";
import { isNumericTagName, type TagLift, type TasteProfileCluster } from "@/lib/taste-analysis";
import { Filmstrip } from "@/components/filmstrip";
import { ThumbnailCard } from "@/components/thumbnail-card";
import { TagLiftList } from "@/components/taste/tag-lift-list";
import { TasteProfileRefresh } from "@/components/taste/taste-profile-refresh";
import { CollectingCard } from "@/components/taste/collecting-card";
import { ContrastList, RateList } from "@/components/taste/rate-list";
import type { TasteProfileData } from "@/lib/taste-profile";

export const metadata: Metadata = {
  title: "Your taste · For You - Booru",
  description: "What the For You feed has learned from your favorites",
};

const CATEGORY_ORDER: { category: TagCategory; label: string }[] = [
  { category: TagCategory.ARTIST, label: "Artists" },
  { category: TagCategory.COPYRIGHT, label: "Series" },
  { category: TagCategory.CHARACTER, label: "Characters" },
  { category: TagCategory.GENERAL, label: "Tags" },
  { category: TagCategory.META, label: "Meta" },
];
const OVERALL_TAGS_PER_CATEGORY = 10;
const CLUSTER_LABEL_TAGS = 3;
/** Groups smaller than this are too few posts to say anything; they are counted, not shown. */
const MIN_SHOWN_CLUSTER_POSTS = 5;

type PostCard = Awaited<ReturnType<typeof loadPosts>>[number];

async function loadPosts(ids: number[]) {
  if (ids.length === 0) return [];
  return prisma.post.findMany({ where: { id: { in: ids } }, select: postCardSelect });
}

function formatAge(date: Date, now: number): string {
  const minutes = Math.max(0, Math.round((now - date.getTime()) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(hours / 24);
  return `${days} days ago`;
}

function clusterLabel(cluster: TasteProfileCluster): string {
  const names = cluster.tags
    .filter((tag) => !isNumericTagName(tag.name))
    .slice(0, CLUSTER_LABEL_TAGS)
    .map((tag) => tag.name.replace(/_/g, " "));
  return names.length > 0 ? names.join(" · ") : "Untagged mix";
}

function plural(count: number, noun: string): string {
  return `${count.toLocaleString()} ${noun}${count === 1 ? "" : "s"}`;
}

function ClusterCard({
  cluster,
  rank,
  postsById,
}: {
  cluster: TasteProfileCluster;
  rank: number;
  postsById: ReadonlyMap<number, PostCard>;
}) {
  const percent = Math.max(1, Math.round(cluster.share * 100));
  const exemplars = cluster.exemplarPostIds
    .map((id) => postsById.get(id))
    .filter((post): post is PostCard => post !== undefined);
  return (
    <section className="space-y-3 rounded-lg border border-zinc-200 bg-white p-4 dark:border-transparent dark:bg-zinc-800">
      <header className="space-y-2">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <span className="text-sm font-semibold tabular-nums text-zinc-400 dark:text-zinc-500">#{rank}</span>
          <h3 className="min-w-0 flex-1 text-lg font-semibold">{clusterLabel(cluster)}</h3>
          <span className="text-sm font-semibold tabular-nums">{percent}%</span>
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-700" aria-hidden>
          <div className="h-full rounded-full bg-pink-500" style={{ width: `${percent}%` }} />
        </div>
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-zinc-500 dark:text-zinc-400">
          <span>
            {plural(cluster.memberCount, "post")}, {plural(cluster.favoriteCount, "favorite")}
          </span>
          {cluster.videoShare >= 0.5 && (
            <span className="inline-flex items-center gap-1">
              <FilmIcon className="h-4 w-4" />
              {Math.round(cluster.videoShare * 100)}% videos
            </span>
          )}
        </p>
      </header>
      {exemplars.length > 0 && (
        <Filmstrip gradientColorLight="rgb(255 255 255)" scrollAmount={240}>
          {exemplars.map((post) => (
            <Link
              key={post.hash}
              href={`/post/${post.hash}`}
              className="shrink-0 snap-start rounded-lg bg-zinc-300 shadow-md transition-all duration-200 hover:scale-[1.02] hover:ring-2 hover:ring-blue-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:bg-zinc-700"
            >
              <ThumbnailCard
                hash={post.hash}
                width={post.width}
                height={post.height}
                blurhash={post.blurhash}
                mimeType={post.mimeType}
                heightClass="h-32"
                className="rounded-lg"
              />
            </Link>
          ))}
        </Filmstrip>
      )}
      <TagLiftList tags={cluster.tags} setLabel="this group's posts" />
      {cluster.contrast && <ClusterContrast contrast={cluster.contrast} />}
    </section>
  );
}

function ClusterContrast({ contrast }: { contrast: NonNullable<TasteProfileCluster["contrast"]> }) {
  return (
    <div className="space-y-2 border-t border-zinc-200 pt-3 dark:border-zinc-700">
      <h4 className="text-xs font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
        Compared with similar posts you saw
      </h4>
      {!contrast.seen.enough ? (
        <CollectingCard
          needs={[{ label: "Similar posts seen and not favorited", sufficiency: contrast.seen }]}
          hint="Grows as you browse: cards you scroll past and posts you open near this group count."
        />
      ) : contrast.more.length === 0 && contrast.less.length === 0 ? (
        <p className="text-sm text-zinc-500 dark:text-zinc-400">
          Nothing separates your favorites here from the similar posts you passed over.
        </p>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          {contrast.more.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-sm text-zinc-600 dark:text-zinc-300">You pick these more</p>
              <ContrastList
                contrasts={contrast.more}
                describe={(c) => `On ${Math.round(c.share * 100)}% of your favorites here, ${Math.round(c.otherShare * 100)}% of similar posts you passed over`}
              />
            </div>
          )}
          {contrast.less.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-sm text-zinc-600 dark:text-zinc-300">You pass these over</p>
              <ContrastList
                contrasts={contrast.less}
                describe={(c) => `On ${Math.round(c.share * 100)}% of your favorites here, ${Math.round(c.otherShare * 100)}% of similar posts you passed over`}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function OpensSection({ opens }: { opens: TasteProfileData["opens"] }) {
  const ready = opens.seen.enough && opens.opened.enough;
  return (
    <section className="space-y-3 rounded-lg border border-zinc-200 bg-white p-4 dark:border-transparent dark:bg-zinc-800">
      <h2 className="flex items-center gap-2 text-lg font-semibold">
        <CursorArrowRaysIcon className="h-5 w-5 text-sky-500" />
        What you open
      </h2>
      <p className="text-sm text-zinc-500 dark:text-zinc-400">
        Of the cards you scroll past in the gallery, search and For You, which tags you open far more or
        less often than usual{ready ? ` (${Math.round(opens.baseRate * 100)}% of cards)` : ""}.
      </p>
      {!ready ? (
        <CollectingCard
          needs={[
            { label: "Cards seen", sufficiency: opens.seen },
            { label: "Posts opened from them", sufficiency: opens.opened },
          ]}
          hint="A card counts as seen after a second at least half on screen while you are browsing."
        />
      ) : (
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">Opened more</h3>
            <RateList rates={opens.higher} baseRate={opens.baseRate} describe={(r) => `Opened ${r.hits} of ${r.total} cards seen`} />
          </div>
          <div className="space-y-1.5">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">Scrolled past</h3>
            <RateList rates={opens.lower} baseRate={opens.baseRate} describe={(r) => `Opened ${r.hits} of ${r.total} cards seen`} />
          </div>
        </div>
      )}
    </section>
  );
}

function AttentionSection({ attention }: { attention: TasteProfileData["attention"] }) {
  const ready = attention.measured.enough && attention.longLooks.enough;
  const seconds = Math.round(attention.longLookMs / 1000);
  return (
    <section className="space-y-3 rounded-lg border border-zinc-200 bg-white p-4 dark:border-transparent dark:bg-zinc-800">
      <h2 className="flex items-center gap-2 text-lg font-semibold">
        <EyeIcon className="h-5 w-5 text-amber-500" />
        What holds your attention
      </h2>
      <p className="text-sm text-zinc-500 dark:text-zinc-400">
        Of the posts you open, which tags get a long look ({seconds}&nbsp;s or more per visit, watching a video
        included) far more or less often than usual{ready ? ` (${Math.round(attention.baseRate * 100)}% of posts)` : ""}.
      </p>
      {!ready ? (
        <CollectingCard
          needs={[
            { label: "Opened posts with time measured", sufficiency: attention.measured },
            { label: "Long looks among them", sufficiency: attention.longLooks },
          ]}
          hint="Time only counts while the tab is visible and you are active, or a video is playing."
        />
      ) : (
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">Long looks</h3>
            <RateList rates={attention.higher} baseRate={attention.baseRate} describe={(r) => `Long look at ${r.hits} of ${r.total} opened`} />
          </div>
          <div className="space-y-1.5">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">Quick to leave</h3>
            <RateList rates={attention.lower} baseRate={attention.baseRate} describe={(r) => `Long look at ${r.hits} of ${r.total} opened`} />
          </div>
        </div>
      )}
    </section>
  );
}

function OverallTags({ tags }: { tags: readonly TagLift[] }) {
  const groups = CATEGORY_ORDER.map(({ category, label }) => ({
    label,
    tags: tags.filter((tag) => tag.category === category).slice(0, OVERALL_TAGS_PER_CATEGORY),
  })).filter((group) => group.tags.length > 0);
  if (groups.length === 0) return null;
  return (
    <section className="space-y-3 rounded-lg border border-zinc-200 bg-white p-4 dark:border-transparent dark:bg-zinc-800">
      <h2 className="flex items-center gap-2 text-lg font-semibold">
        <HeartIcon className="h-5 w-5 text-pink-500" />
        Overall
      </h2>
      <p className="text-sm text-zinc-500 dark:text-zinc-400">
        Tags far more common in what you like than in the whole library. The number is how many
        times as often.
      </p>
      <div className="space-y-3">
        {groups.map((group) => (
          <div key={group.label} className="space-y-1.5">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
              {group.label}
            </h3>
            <TagLiftList tags={group.tags} setLabel="what you like" />
          </div>
        ))}
      </div>
    </section>
  );
}

/** Everything the page shows, read once per request. */
async function loadTasteView() {
  await connection();
  const snapshot = await getLatestTasteProfile();
  if (!snapshot) return null;
  const exemplarIds = [...new Set(snapshot.data.clusters.flatMap((cluster) => cluster.exemplarPostIds))];
  const posts = await loadPosts(exemplarIds);
  return {
    snapshot,
    postsById: new Map(posts.map((post) => [post.id, post])),
    age: formatAge(snapshot.computedAt, Date.now()),
  };
}

async function TasteContent() {
  const view = await loadTasteView();

  if (!view) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 py-20 text-center text-zinc-500 dark:text-zinc-400">
        <ChartPieIcon className="h-10 w-10" />
        <p className="text-lg font-medium">Analysing your taste…</p>
        <p className="max-w-md text-sm">
          This runs in the background and can take a little while on a large library. The page
          updates when it is ready.
        </p>
        <TasteProfileRefresh auto />
      </div>
    );
  }

  const { snapshot, postsById, age } = view;
  const { data } = snapshot;
  const shownClusters = data.clusters.filter((cluster) => cluster.memberCount >= MIN_SHOWN_CLUSTER_POSTS);
  const hiddenClusters = data.clusters.filter((cluster) => cluster.memberCount < MIN_SHOWN_CLUSTER_POSTS);
  if (data.memberCount === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 py-20 text-zinc-500 dark:text-zinc-400">
        <HeartIcon className="h-10 w-10" />
        <p className="text-lg font-medium">Nothing to analyse yet</p>
        <p className="text-sm">Favorite some posts and your taste profile will show up here.</p>
        <Link href="/" className="text-sm font-medium text-blue-600 hover:underline dark:text-blue-400">
          Browse the gallery
        </Link>
      </div>
    );
  }


  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <ChartPieIcon className="h-6 w-6 shrink-0 text-zinc-500 dark:text-zinc-400" />
        <div className="min-w-0 flex-1">
          <h1 className="text-2xl font-bold">Your taste</h1>
          <p className="text-sm text-zinc-500 dark:text-zinc-400">
            From {plural(data.favoriteCount, "favorite")}
            {data.viewCount > 0 ? ` and ${plural(data.viewCount, "recent view")}` : ""}, recent ones
            counting more · updated {age}
          </p>
        </div>
        <TasteProfileRefresh />
      </header>

      <OverallTags tags={data.overall} />

      {data.clusters.length > 0 ? (
        <div className="space-y-3">
          <div>
            <h2 className="text-lg font-semibold">What it is made of</h2>
            <p className="text-sm text-zinc-500 dark:text-zinc-400">
              Your favorites grouped by how they look. The percentage is each group&apos;s share of
              your taste, with recent favorites weighing more. (The For You feed&apos;s own mix also
              depends on its settings and exploration.)
            </p>
          </div>
          {shownClusters.map((cluster, index) => (
            <ClusterCard key={index} cluster={cluster} rank={index + 1} postsById={postsById} />
          ))}
          {hiddenClusters.length > 0 && (
            <p className="text-sm text-zinc-500 dark:text-zinc-400">
              Plus {plural(hiddenClusters.length, "small group")} of{" "}
              {plural(hiddenClusters.reduce((sum, cluster) => sum + cluster.memberCount, 0), "post")}, too
              few to describe.
            </p>
          )}
        </div>
      ) : (
        <p className="rounded-lg border border-dashed border-zinc-300 p-4 text-sm text-zinc-500 dark:border-zinc-700 dark:text-zinc-400">
          Visual groups need image embeddings, and none of your favorites has one yet. Enable
          embeddings in the admin panel to see them.
        </p>
      )}

      <OpensSection opens={data.opens} />
      <AttentionSection attention={data.attention} />

      {data.avoided.length === 0 && data.dismissalCount > 0 && (
        <p className="text-sm text-zinc-500 dark:text-zinc-400">
          You have marked {plural(data.dismissalCount, "post")} not interested; with a few more, this
          page can also show what you tend to avoid.
        </p>
      )}

      {data.avoided.length > 0 && (
        <section className="space-y-3 rounded-lg border border-zinc-200 bg-white p-4 dark:border-transparent dark:bg-zinc-800">
          <h2 className="flex items-center gap-2 text-lg font-semibold">
            <NoSymbolIcon className="h-5 w-5 text-zinc-500" />
            Less of this
          </h2>
          <p className="text-sm text-zinc-500 dark:text-zinc-400">
            Tags much more common in the {plural(data.dismissalCount, "post")} you marked not
            interested than in what you like.
          </p>
          <TagLiftList tags={data.avoided} setLabel="your dismissals" />
        </section>
      )}
    </div>
  );
}

export default function TastePage() {
  return (
    <Suspense
      fallback={
        <div className="space-y-4">
          <div className="h-10 w-48 animate-pulse rounded bg-zinc-200 dark:bg-zinc-800" />
          <div className="h-40 animate-pulse rounded-lg bg-zinc-200 dark:bg-zinc-800" />
          <div className="h-64 animate-pulse rounded-lg bg-zinc-200 dark:bg-zinc-800" />
        </div>
      }
    >
      <TasteContent />
    </Suspense>
  );
}
