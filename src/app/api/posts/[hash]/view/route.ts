import { NextRequest, NextResponse } from "next/server";
import { resolvePostForMutation } from "@/lib/post-route";
import { parseViewArrival, recordPostView } from "@/lib/views";

const RATE_LIMIT_CONFIG = {
  prefix: "post-view",
  limit: 240,
  windowMs: 60 * 1000,
};

interface RouteParams {
  params: Promise<{ hash: string }>;
}

/**
 * Record an implicit view of the post (idempotent create, incrementing
 * counter). Fired client-side the first time the detail page is visible, so
 * bot/prefetch SSR passes and tabs opened in the background and never looked
 * at do not count. Optional body `{ via: "open" | "paged" }` (see
 * @/lib/views); no body is an open.
 */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const resolved = await resolvePostForMutation(request, params, RATE_LIMIT_CONFIG);
  if ("response" in resolved) return resolved.response;

  let body: unknown = null;
  try {
    const text = await request.text();
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  await recordPostView(resolved.postId, parseViewArrival(body));
  return NextResponse.json({ recorded: true });
}
