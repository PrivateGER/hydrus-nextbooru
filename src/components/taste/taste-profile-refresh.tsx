"use client";

import { useState, useEffect, useRef, useTransition } from "react";
import { useRouter } from "next/navigation";
import { ArrowPathIcon } from "@heroicons/react/24/outline";

interface TasteProfileRefreshProps {
  /** Start a computation on mount (no profile exists yet). */
  auto?: boolean;
}

/**
 * Recompute the taste profile now, then re-render the page with the result.
 * The profile also refreshes itself in the background; this is for not
 * wanting to wait.
 */
export function TasteProfileRefresh({ auto = false }: TasteProfileRefreshProps) {
  const router = useRouter();
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isRefreshing, startTransition] = useTransition();
  const startedAuto = useRef(false);

  const refresh = async () => {
    setRunning(true);
    setError(null);
    try {
      const response = await fetch("/api/feed/taste", { method: "POST" });
      if (!response.ok) {
        setError(response.status === 429 ? "Too many refreshes, try again in a minute." : "Analysis failed.");
        return;
      }
      startTransition(() => router.refresh());
    } catch {
      setError("Analysis failed.");
    } finally {
      setRunning(false);
    }
  };

  useEffect(() => {
    if (!auto || startedAuto.current) return;
    startedAuto.current = true;
    void refresh();
    // Runs once on mount; refresh only touches state setters and the router.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auto]);

  const busy = running || isRefreshing;
  return (
    <div className="flex items-center gap-2">
      {error && <span className="text-sm text-red-600 dark:text-red-400">{error}</span>}
      <button
        type="button"
        onClick={() => void refresh()}
        disabled={busy}
        className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-zinc-300 px-3 py-1.5 text-sm font-medium text-zinc-700 transition hover:bg-zinc-100 disabled:cursor-wait disabled:opacity-60 dark:border-zinc-600 dark:text-zinc-200 dark:hover:bg-zinc-800"
      >
        <ArrowPathIcon className={`h-4 w-4 ${busy ? "animate-spin" : ""}`} />
        {busy ? "Analysing…" : "Re-analyse"}
      </button>
    </div>
  );
}
