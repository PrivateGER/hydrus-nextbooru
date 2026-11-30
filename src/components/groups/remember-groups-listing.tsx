"use client";

import { useEffect } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { rememberGroupsListing } from "@/lib/groups-listing-memory";

/** Render on the groups listing: records its current URL for back links. */
export function RememberGroupsListing() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  useEffect(() => {
    const query = searchParams.toString();
    rememberGroupsListing(`${pathname}${query ? `?${query}` : ""}`);
  }, [pathname, searchParams]);
  return null;
}
