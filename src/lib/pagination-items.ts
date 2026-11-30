/**
 * Page-number items for the pagination bar: first page, a window of
 * `siblings` pages either side of the current one, last page, and "..."
 * where pages are skipped. Pure; unit tested.
 */
export type PaginationItem = number | "...";

export function paginationItems(currentPage: number, totalPages: number, siblings = 2): PaginationItem[] {
  if (totalPages < 1) return [];
  const pages: PaginationItem[] = [1];

  const rangeStart = Math.max(2, currentPage - siblings);
  const rangeEnd = Math.min(totalPages - 1, currentPage + siblings);

  if (rangeStart > 2) pages.push("...");
  for (let i = rangeStart; i <= rangeEnd; i++) pages.push(i);
  if (rangeEnd < totalPages - 1) pages.push("...");
  if (totalPages > 1) pages.push(totalPages);

  return pages;
}
