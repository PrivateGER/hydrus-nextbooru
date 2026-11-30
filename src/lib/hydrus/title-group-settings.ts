import { createHash } from "crypto";
import { prisma } from "@/lib/db";
import { parseTitleStoplist, TITLE_GROUP_RULES_VERSION, type TitleGroupingOptions } from "./title-grouper";

/** Admin-maintained extra placeholder titles, one per line. */
export const TITLE_GROUP_EXTRA_STOPLIST_KEY = "titleGroups.extraStoplist";
/** Fingerprint of the rules the stored title groups were last reconciled with. */
export const TITLE_GROUP_RULES_FINGERPRINT_KEY = "titleGroups.rulesVersion";

/** Upper bounds that keep a pasted stoplist from bloating every sync. */
export const TITLE_STOPLIST_LIMITS = { maxEntries: 500, maxEntryLength: 200 } as const;

export interface TitleGroupRules extends TitleGroupingOptions {
  extraPlaceholders: ReadonlySet<string>;
  /**
   * Identifies the effective rules: the code version plus a hash of the extra
   * stoplist. Stored groups are reconciled whenever it changes.
   */
  fingerprint: string;
}

/** Rules for the given stoplist text (the stored setting's value). */
export function titleGroupRulesFor(stoplistText: string): TitleGroupRules {
  const keys = parseTitleStoplist(stoplistText);
  const fingerprint = keys.length === 0
    ? `v${TITLE_GROUP_RULES_VERSION}`
    : `v${TITLE_GROUP_RULES_VERSION}:${createHash("sha256").update(keys.join("\n")).digest("hex").slice(0, 16)}`;
  return { extraPlaceholders: new Set(keys), fingerprint };
}

/** The stored extra stoplist exactly as the admin entered it (normalised to one entry per line). */
export async function getTitleStoplist(): Promise<string> {
  const row = await prisma.settings.findUnique({ where: { key: TITLE_GROUP_EXTRA_STOPLIST_KEY } });
  return row?.value ?? "";
}

/** The rules every sync currently groups titles with. */
export async function loadTitleGroupRules(): Promise<TitleGroupRules> {
  return titleGroupRulesFor(await getTitleStoplist());
}

/**
 * Validate and normalise stoplist input: trims every line, drops blank and
 * duplicate lines. Returns an error message for input over the limits.
 */
export function normalizeTitleStoplistInput(value: unknown): { text: string } | { error: string } {
  if (typeof value !== "string") return { error: "stoplist must be a string" };
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const raw of value.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || seen.has(line)) continue;
    if (line.length > TITLE_STOPLIST_LIMITS.maxEntryLength) {
      return { error: `Each title must be at most ${TITLE_STOPLIST_LIMITS.maxEntryLength} characters` };
    }
    seen.add(line);
    lines.push(line);
  }
  if (lines.length > TITLE_STOPLIST_LIMITS.maxEntries) {
    return { error: `At most ${TITLE_STOPLIST_LIMITS.maxEntries} titles` };
  }
  return { text: lines.join("\n") };
}

/** Store the extra stoplist; an empty list removes the setting. */
export async function setTitleStoplist(text: string): Promise<void> {
  if (text === "") {
    await prisma.settings.deleteMany({ where: { key: TITLE_GROUP_EXTRA_STOPLIST_KEY } });
    return;
  }
  await prisma.settings.upsert({
    where: { key: TITLE_GROUP_EXTRA_STOPLIST_KEY },
    update: { value: text },
    create: { key: TITLE_GROUP_EXTRA_STOPLIST_KEY, value: text },
  });
}

/** Whether stored title groups were built under different rules than `rules`. */
export async function titleGroupsNeedReconcile(rules: TitleGroupRules): Promise<boolean> {
  const row = await prisma.settings.findUnique({ where: { key: TITLE_GROUP_RULES_FINGERPRINT_KEY } });
  return row?.value !== rules.fingerprint;
}

/** Record that stored title groups match `rules`. */
export async function markTitleGroupsReconciled(rules: TitleGroupRules): Promise<void> {
  await prisma.settings.upsert({
    where: { key: TITLE_GROUP_RULES_FINGERPRINT_KEY },
    update: { value: rules.fingerprint },
    create: { key: TITLE_GROUP_RULES_FINGERPRINT_KEY, value: rules.fingerprint },
  });
}
