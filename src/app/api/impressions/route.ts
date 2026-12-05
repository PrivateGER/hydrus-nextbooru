import { NextRequest, NextResponse } from "next/server";
import { checkApiRateLimit } from "@/lib/rate-limit";
import { parseImpressionReport, recordImpressions } from "@/lib/engagement";
import { apiLog } from "@/lib/logger";

const RATE_LIMIT_CONFIG = {
  prefix: "impressions",
  limit: 120,
  windowMs: 60 * 1000,
};

/**
 * Record post cards that were seen. Body: `{ surface, hashes }` where
 * surface is gallery | search | feed | tree. Sent with navigator.sendBeacon,
 * so the response is never read; it only reports how many were recorded.
 */
export async function POST(request: NextRequest) {
  const rateLimitResponse = checkApiRateLimit(request, RATE_LIMIT_CONFIG);
  if (rateLimitResponse) return rateLimitResponse;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const report = parseImpressionReport(body);
  if ("error" in report) return NextResponse.json({ error: report.error }, { status: 400 });

  try {
    const recorded = await recordImpressions(report);
    return NextResponse.json({ recorded });
  } catch (error) {
    apiLog.error({ error: error instanceof Error ? error.message : String(error) }, "Failed to record impressions");
    return NextResponse.json({ error: "Failed to record impressions" }, { status: 500 });
  }
}
