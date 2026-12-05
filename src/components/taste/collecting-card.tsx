import { ClockIcon } from "@heroicons/react/24/outline";
import type { Sufficiency } from "@/lib/taste-analysis";

interface CollectingCardProps {
  /** What still needs to accumulate, one bar each. */
  needs: { label: string; sufficiency: Sufficiency }[];
  /** How the data gets collected, in one sentence. */
  hint: string;
}

/** Placeholder for a section whose signal is still too thin to say anything. */
export function CollectingCard({ needs, hint }: CollectingCardProps) {
  return (
    <div className="space-y-3 rounded-lg border border-dashed border-zinc-300 p-4 dark:border-zinc-700">
      <p className="flex items-center gap-2 text-sm font-medium text-zinc-600 dark:text-zinc-300">
        <ClockIcon className="h-4 w-4 shrink-0" />
        Not enough data yet
      </p>
      <ul className="space-y-2">
        {needs.map(({ label, sufficiency }) => {
          const percent = Math.min(100, Math.round((sufficiency.have / Math.max(1, sufficiency.need)) * 100));
          return (
            <li key={label} className="space-y-1">
              <div className="flex justify-between gap-3 text-xs text-zinc-500 dark:text-zinc-400">
                <span>{label}</span>
                <span className="tabular-nums">
                  {Math.min(sufficiency.have, sufficiency.need).toLocaleString()} / {sufficiency.need.toLocaleString()}
                </span>
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-700" aria-hidden>
                <div
                  className={`h-full rounded-full ${sufficiency.enough ? "bg-emerald-500" : "bg-zinc-400 dark:bg-zinc-500"}`}
                  style={{ width: `${percent}%` }}
                />
              </div>
            </li>
          );
        })}
      </ul>
      <p className="text-xs text-zinc-500 dark:text-zinc-400">{hint}</p>
    </div>
  );
}
