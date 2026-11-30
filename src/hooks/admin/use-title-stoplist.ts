"use client";

import { useCallback, useEffect, useState } from "react";
import type { Message } from "@/types/admin";

export interface TitleStoplistStatus {
  stoplist: string;
  entries: number;
  /** True until a sync has regrouped stored titles under the saved list. */
  pendingReconcile: boolean;
  limits: { maxEntries: number; maxEntryLength: number };
}

export interface UseTitleStoplistReturn {
  status: TitleStoplistStatus | null;
  draft: string;
  setDraft: (value: string) => void;
  isDirty: boolean;
  isSaving: boolean;
  loadError: string | null;
  save: () => Promise<void>;
  refresh: () => Promise<void>;
}

export function useTitleStoplist(
  setMessage: (message: Message | null) => void,
  triggerSuccessAnimation: () => void
): UseTitleStoplistReturn {
  const [status, setStatus] = useState<TitleStoplistStatus | null>(null);
  const [draft, setDraftState] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const refresh = useCallback(() => {
    return fetch("/api/admin/title-groups")
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Failed to load the title stoplist");
        return data as TitleStoplistStatus;
      })
      .then((data) => {
        setStatus(data);
        // Keep unsaved edits; only fill the form when it has none.
        setDraftState((current) => current ?? data.stoplist);
        setLoadError(null);
      })
      .catch((error) => {
        setLoadError(error instanceof Error ? error.message : "Failed to load the title stoplist");
      });
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const isDirty = Boolean(status && draft !== null && draft.trim() !== status.stoplist.trim());

  const save = useCallback(async () => {
    if (draft === null) return;
    setIsSaving(true);
    setMessage(null);
    try {
      const response = await fetch("/api/admin/title-groups", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stoplist: draft }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Failed to save the title stoplist");
      setStatus(data as TitleStoplistStatus);
      setDraftState(data.stoplist);
      triggerSuccessAnimation();
      setMessage({ type: "success", text: "Stoplist saved. The next sync regroups titles with it." });
    } catch (error) {
      setMessage({ type: "error", text: error instanceof Error ? error.message : "Failed to save the title stoplist" });
    } finally {
      setIsSaving(false);
    }
  }, [draft, setMessage, triggerSuccessAnimation]);

  return {
    status,
    draft: draft ?? "",
    setDraft: setDraftState,
    isDirty,
    isSaving,
    loadError,
    save,
    refresh,
  };
}
