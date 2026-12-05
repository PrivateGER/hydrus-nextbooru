import { NextRequest, NextResponse } from "next/server";
import { resolvePostForMutation } from "@/lib/post-route";
import { parseDwellReport, recordDwell } from "@/lib/engagement";

const RATE_LIMIT_CONFIG = {
  prefix: "post-dwell",
  limit: 240,
  windowMs: 60 * 1000,
};

interface RouteParams {
  params: Promise<{ hash: string }>;
}

/**
 * Record how long the post's page was visible during one visit, and how much
 * of its video was played. Body: `{ ms, videoMs? }`. Sent with
 * navigator.sendBeacon when the page is left or hidden.
 */
export async function POST(request: NextRequest, { params }: RouteParams) {
  const resolved = await resolvePostForMutation(request, params, RATE_LIMIT_CONFIG);
  if ("response" in resolved) return resolved.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const report = parseDwellReport(body);
  if ("error" in report) return NextResponse.json({ error: report.error }, { status: 400 });

  await recordDwell(resolved.postId, report);
  return NextResponse.json({ recorded: true });
}
