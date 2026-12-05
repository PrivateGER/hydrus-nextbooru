import Link from "next/link";
import type { TagLift } from "@/lib/taste-analysis";
import { TAG_BADGE_COLORS } from "@/lib/tag-colors";

/** "×3.4" below 10, whole numbers above. */
export function formatLift(lift: number): string {
  if (!Number.isFinite(lift)) return "×∞";
  return lift < 10 ? `×${lift.toFixed(1)}` : `×${Math.round(lift).toLocaleString()}`;
}

export function tagLiftTitle(tag: TagLift, setLabel: string): string {
  const percent = Math.round(tag.share * 100);
  const summary = `On ${percent}% of ${setLabel} (${tag.count} post${tag.count === 1 ? "" : "s"}), ${formatLift(tag.lift)} as often as expected`;
  return tag.aliases && tag.aliases.length > 0 ? `${summary}. Same posts as: ${tag.aliases.join(", ")}` : summary;
}

interface TagLiftListProps {
  tags: readonly TagLift[];
  /** Completes "On 34% of …" in each chip's tooltip. */
  setLabel: string;
}

/** Category-coloured tag chips, each linking to a search and showing its lift. */
export function TagLiftList({ tags, setLabel }: TagLiftListProps) {
  if (tags.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-1.5">
      {tags.map((tag) => (
        <li key={tag.tagId}>
          <Link
            href={`/search?tags=${encodeURIComponent(tag.name)}`}
            title={tagLiftTitle(tag, setLabel)}
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-sm transition hover:opacity-80 ${TAG_BADGE_COLORS[tag.category]}`}
          >
            <span>{tag.name.replace(/_/g, " ")}</span>
            <span className="text-xs tabular-nums opacity-70">{formatLift(tag.lift)}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
