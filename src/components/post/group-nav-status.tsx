import Link from "next/link";
import { ChevronLeftIcon, ChevronRightIcon } from "@heroicons/react/24/outline";

interface GroupNavStatusProps {
  /** 1-based ordinal of the current post in the group. */
  ordinal: number;
  total: number;
  /** Whether arrow-key/swipe navigation currently follows this group. */
  isActiveNav?: boolean;
  /**
   * URL of the current post with this group as navigation context, rendered
   * as a "navigate this group" link when the group is not the active one.
   */
  switchNavUrl?: string;
}

/**
 * "3 / 15 in group" plus whether the arrows follow this group (or a link to
 * make them). Hook-free, so both the client filmstrip and the server-rendered
 * collapsed group rows use it.
 */
export function GroupNavStatus({ ordinal, total, isActiveNav = false, switchNavUrl }: GroupNavStatusProps) {
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-zinc-500 dark:text-zinc-400">
      <span className="whitespace-nowrap">
        <span className="font-medium text-zinc-800 dark:text-zinc-200">
          {ordinal} / {total}
        </span>{" "}
        in group
      </span>
      {isActiveNav ? (
        <span
          className="inline-flex items-center gap-1 whitespace-nowrap rounded-full bg-blue-100 px-2 py-0.5 text-xs font-medium text-blue-700 dark:bg-blue-500/20 dark:text-blue-400"
          title="Arrow keys and swipes move through this group"
        >
          <ChevronLeftIcon className="h-3 w-3" aria-hidden="true" />
          <ChevronRightIcon className="h-3 w-3" aria-hidden="true" />
          navigating this group
        </span>
      ) : switchNavUrl ? (
        <Link
          href={switchNavUrl}
          className="inline-flex items-center gap-1 whitespace-nowrap rounded-full bg-zinc-100 px-2 py-0.5 text-xs font-medium text-zinc-500 transition-colors hover:bg-blue-100 hover:text-blue-700 dark:bg-zinc-700/50 dark:text-zinc-400 dark:hover:bg-blue-500/20 dark:hover:text-blue-400"
          title="Make arrow keys and swipes move through this group"
        >
          <ChevronLeftIcon className="h-3 w-3" aria-hidden="true" />
          <ChevronRightIcon className="h-3 w-3" aria-hidden="true" />
          navigate this group
        </Link>
      ) : null}
    </div>
  );
}
