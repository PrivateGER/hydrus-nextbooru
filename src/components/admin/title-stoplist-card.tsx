"use client";

import { NoSymbolIcon } from "@heroicons/react/24/outline";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import type { UseTitleStoplistReturn } from "@/hooks/admin/use-title-stoplist";

export interface TitleStoplistCardProps {
  stoplist: UseTitleStoplistReturn;
}

/**
 * Extra titles that never form a Collection (title group), on top of the
 * built-in placeholders such as "untitled" or "commission".
 */
export function TitleStoplistCard({ stoplist }: TitleStoplistCardProps) {
  const { status, draft, setDraft, isDirty, isSaving, loadError, save } = stoplist;

  return (
    <Card>
      <div className="mb-3 flex items-start gap-3">
        <div className="rounded-lg bg-zinc-300 p-2 dark:bg-zinc-700">
          <NoSymbolIcon className="h-5 w-5 text-zinc-500 dark:text-zinc-400" />
        </div>
        <div className="min-w-0">
          <h3 className="font-medium text-zinc-800 dark:text-zinc-200">Ignored collection titles</h3>
          <p className="mt-0.5 text-sm text-zinc-500 dark:text-zinc-400">
            Files whose title is on this list are not grouped into a collection under it. Use it for
            titles that label pictures rather than name a work (a character&apos;s name, a recurring
            tag). Placeholders like &ldquo;untitled&rdquo; or &ldquo;commission&rdquo; are already ignored.
          </p>
        </div>
      </div>

      {!status ? (
        <p className="text-sm text-zinc-500 dark:text-zinc-400">{loadError ?? "Loading..."}</p>
      ) : (
        <>
          <label htmlFor="title-stoplist" className="sr-only">
            Ignored collection titles, one per line
          </label>
          <textarea
            id="title-stoplist"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            disabled={isSaving}
            rows={5}
            spellCheck={false}
            placeholder={"One title per line, e.g.\nsome character name"}
            aria-describedby="title-stoplist-hint"
            className="w-full resize-y rounded-lg border border-zinc-300 bg-white px-3 py-2 font-mono text-sm text-zinc-900 placeholder-zinc-400 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100 dark:placeholder-zinc-500"
          />
          <div className="mt-2 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <p id="title-stoplist-hint" className="text-xs text-zinc-500 dark:text-zinc-400">
              Case, full-width characters and surrounding brackets are ignored; page numbers are
              stripped first, so &ldquo;noel&rdquo; also covers &ldquo;noel 7&rdquo;.{" "}
              {status.pendingReconcile
                ? "Saved changes apply to existing collections at the start of the next sync."
                : status.entries > 0
                  ? `${status.entries} ${status.entries === 1 ? "title" : "titles"} applied.`
                  : ""}
            </p>
            <Button
              onClick={save}
              disabled={!isDirty}
              loading={isSaving}
              variant="secondary"
              className="shrink-0 sm:self-start"
            >
              Save
            </Button>
          </div>
        </>
      )}
    </Card>
  );
}
