import Link from "next/link";
import type { TagContrast, TagRate } from "@/lib/taste-analysis";
import { TAG_BADGE_COLORS } from "@/lib/tag-colors";

function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

interface RateListProps {
  rates: readonly TagRate[];
  baseRate: number;
  /** Tooltip, e.g. (rate) => "Opened 21 of 50 cards seen". */
  describe: (rate: TagRate) => string;
}

/** Category-coloured tag chips showing a tag's rate next to the usual one. */
export function RateList({ rates, baseRate, describe }: RateListProps) {
  if (rates.length === 0) return <p className="text-sm text-zinc-500 dark:text-zinc-400">Nothing stands out.</p>;
  return (
    <ul className="flex flex-wrap gap-1.5">
      {rates.map((rate) => (
        <li key={rate.tagId}>
          <Link
            href={`/search?tags=${encodeURIComponent(rate.name)}`}
            title={`${describe(rate)}; ${percent(baseRate)} usually`}
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-sm transition hover:opacity-80 ${TAG_BADGE_COLORS[rate.category]}`}
          >
            <span>{rate.name.replace(/_/g, " ")}</span>
            <span className="text-xs tabular-nums opacity-70">{percent(rate.rate)}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

interface ContrastListProps {
  contrasts: readonly TagContrast[];
  /** Tooltip, e.g. (c) => "On 30% of your favorites here, 2% of similar posts you passed over". */
  describe: (contrast: TagContrast) => string;
}

/** Tag chips showing a tag's share in one set against another ("30% vs 2%"). */
export function ContrastList({ contrasts, describe }: ContrastListProps) {
  return (
    <ul className="flex flex-wrap gap-1.5">
      {contrasts.map((contrast) => (
        <li key={contrast.tagId}>
          <Link
            href={`/search?tags=${encodeURIComponent(contrast.name)}`}
            title={describe(contrast)}
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-sm transition hover:opacity-80 ${TAG_BADGE_COLORS[contrast.category]}`}
          >
            <span>{contrast.name.replace(/_/g, " ")}</span>
            <span className="text-xs tabular-nums opacity-70">
              {percent(contrast.share)} vs {percent(contrast.otherShare)}
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
