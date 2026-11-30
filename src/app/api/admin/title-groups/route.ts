import { NextRequest, NextResponse } from "next/server";
import { verifyAdminSession } from "@/lib/auth";
import { apiLog } from "@/lib/logger";
import {
  getTitleStoplist,
  normalizeTitleStoplistInput,
  setTitleStoplist,
  titleGroupRulesFor,
  titleGroupsNeedReconcile,
  TITLE_STOPLIST_LIMITS,
} from "@/lib/hydrus/title-group-settings";

async function status(stoplist: string) {
  const rules = titleGroupRulesFor(stoplist);
  return {
    stoplist,
    entries: rules.extraPlaceholders.size,
    // True until a sync has regrouped stored titles under these rules.
    pendingReconcile: await titleGroupsNeedReconcile(rules),
    limits: TITLE_STOPLIST_LIMITS,
  };
}

/** The extra title-group stoplist and whether a sync still has to apply it. */
export async function GET() {
  const auth = await verifyAdminSession();
  if (!auth.authorized) return auth.response;

  try {
    return NextResponse.json(await status(await getTitleStoplist()));
  } catch (error) {
    apiLog.error({ error: error instanceof Error ? error.message : String(error) }, "Failed to read title group settings");
    return NextResponse.json({ error: "Failed to read title group settings" }, { status: 500 });
  }
}

/**
 * Replace the extra stoplist. Body: `{ stoplist: string }`, one title per
 * line; an empty string clears it. Titles are matched like the built-in
 * placeholders (case, width and surrounding punctuation ignored). The next
 * sync regroups stored titles under the new list.
 */
export async function PUT(request: NextRequest) {
  const auth = await verifyAdminSession();
  if (!auth.authorized) return auth.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const input = body && typeof body === "object" ? (body as { stoplist?: unknown }).stoplist : undefined;
  const normalized = normalizeTitleStoplistInput(input);
  if ("error" in normalized) {
    return NextResponse.json({ error: normalized.error }, { status: 400 });
  }

  try {
    await setTitleStoplist(normalized.text);
    return NextResponse.json(await status(normalized.text));
  } catch (error) {
    apiLog.error({ error: error instanceof Error ? error.message : String(error) }, "Failed to save title group settings");
    return NextResponse.json({ error: "Failed to save title group settings" }, { status: 500 });
  }
}
