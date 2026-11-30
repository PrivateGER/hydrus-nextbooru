"use client";

import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import { lastGroupsListingHref } from "@/lib/groups-listing-memory";

interface BackToGroupsLinkProps {
  className?: string;
  children: ReactNode;
  "aria-label"?: string;
}

/**
 * Link back to the groups listing the user came from (filters, sort, random
 * seed and page preserved). Renders `/groups` on the server and upgrades
 * after hydration, so there is no hydration mismatch.
 */
export function BackToGroupsLink({ className, children, ...rest }: BackToGroupsLinkProps) {
  const [href, setHref] = useState("/groups");
  useEffect(() => {
    const timeout = window.setTimeout(() => setHref(lastGroupsListingHref()), 0);
    return () => window.clearTimeout(timeout);
  }, []);
  return (
    <Link href={href} className={className} aria-label={rest["aria-label"]}>
      {children}
    </Link>
  );
}
