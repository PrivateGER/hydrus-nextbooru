"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { ChevronLeftIcon, ChevronRightIcon } from "@heroicons/react/24/outline";
import { paginationItems, type PaginationItem } from "@/lib/pagination-items";

const FOCUS_RING =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-zinc-900";
const STEP_CLASS = "inline-flex items-center rounded p-2 text-sm font-medium sm:px-3";

interface PaginationProps {
  currentPage: number;
  totalPages: number;
}

/**
 * Render a pagination navigation bar with previous/next controls and page links, using ellipses to truncate long ranges.
 *
 * @param currentPage - The currently active page (1-based).
 * @param totalPages - Total number of pages available.
 * @returns The pagination navigation element, or `null` when there is one or zero pages.
 */
export function Pagination({ currentPage, totalPages }: PaginationProps) {
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const buildPageUrl = (page: number) => {
    const params = new URLSearchParams(searchParams.toString());
    if (page > 1) {
      params.set("page", String(page));
    } else {
      params.delete("page");
    }
    const queryString = params.toString();
    return queryString ? `${pathname}?${queryString}` : pathname;
  };

  if (totalPages <= 1) {
    return null;
  }

  // Phones get one sibling page either side, wider screens two: a middle
  // page with two siblings measured ~470px, overflowing a 390px viewport.
  const phonePages = paginationItems(currentPage, totalPages, 1);
  const widePages = paginationItems(currentPage, totalPages, 2);

  const renderPages = (pages: PaginationItem[], className: string) => (
    <div className={className}>
      {pages.map((page, index) =>
        page === "..." ? (
          <span key={`ellipsis-${index}`} className="px-1 text-zinc-400 dark:text-zinc-500 sm:px-2" aria-hidden="true">
            ...
          </span>
        ) : (
          <Link
            key={page}
            href={buildPageUrl(page)}
            aria-current={page === currentPage ? "page" : undefined}
            className={`rounded px-2.5 py-2 text-sm font-medium tabular-nums transition-colors sm:px-3 ${FOCUS_RING} ${
              page === currentPage
                ? "bg-blue-600 text-white"
                : "text-zinc-600 hover:bg-zinc-200 dark:text-zinc-300 dark:hover:bg-zinc-700"
            }`}
          >
            {page}
          </Link>
        )
      )}
    </div>
  );

  return (
    <nav className="flex items-center justify-center gap-0.5 sm:gap-1" aria-label="Pagination">
      {/* Previous button (icon-only below sm) */}
      {currentPage > 1 ? (
        <Link
          href={buildPageUrl(currentPage - 1)}
          className={`${STEP_CLASS} text-zinc-600 hover:bg-zinc-200 dark:text-zinc-300 dark:hover:bg-zinc-700 ${FOCUS_RING}`}
        >
          <ChevronLeftIcon className="h-4 w-4 sm:hidden" aria-hidden="true" />
          <span className="sr-only sm:not-sr-only">Previous</span>
        </Link>
      ) : (
        <span className={`${STEP_CLASS} text-zinc-400 dark:text-zinc-600`}>
          <ChevronLeftIcon className="h-4 w-4 sm:hidden" aria-hidden="true" />
          <span className="sr-only sm:not-sr-only">Previous</span>
        </span>
      )}

      {/* Page numbers: the phone and wide windows are both rendered and
          switched by breakpoint, so the server markup needs no viewport. */}
      {renderPages(phonePages, "flex items-center gap-0.5 sm:hidden")}
      {renderPages(widePages, "hidden items-center gap-1 sm:flex")}

      {/* Next button (icon-only below sm) */}
      {currentPage < totalPages ? (
        <Link
          href={buildPageUrl(currentPage + 1)}
          className={`${STEP_CLASS} text-zinc-600 hover:bg-zinc-200 dark:text-zinc-300 dark:hover:bg-zinc-700 ${FOCUS_RING}`}
        >
          <span className="sr-only sm:not-sr-only">Next</span>
          <ChevronRightIcon className="h-4 w-4 sm:hidden" aria-hidden="true" />
        </Link>
      ) : (
        <span className={`${STEP_CLASS} text-zinc-400 dark:text-zinc-600`}>
          <span className="sr-only sm:not-sr-only">Next</span>
          <ChevronRightIcon className="h-4 w-4 sm:hidden" aria-hidden="true" />
        </span>
      )}
    </nav>
  );
}
