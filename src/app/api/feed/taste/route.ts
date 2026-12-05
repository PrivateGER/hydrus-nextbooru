import { NextRequest, NextResponse } from "next/server";
import { checkApiRateLimit } from "@/lib/rate-limit";
import { refreshTasteProfile } from "@/lib/taste-profile";
import { apiLog } from "@/lib/logger";

const RATE_LIMIT_CONFIG = {
  prefix: "taste-profile",
  limit: 6,
  windowMs: 60 * 1000,
};

/**
 * Recompute the taste profile now instead of waiting for the background
 * scheduler. Waits for the computation (seconds on a large library); a
 * request arriving while one runs joins it.
 */
export async function POST(request: NextRequest) {
  const rateLimitResponse = checkApiRateLimit(request, RATE_LIMIT_CONFIG);
  if (rateLimitResponse) return rateLimitResponse;

  try {
    const result = await refreshTasteProfile({ force: true });
    return NextResponse.json({ status: result.status, computedAt: result.computedAt.toISOString() });
  } catch (error) {
    apiLog.error(
      { error: error instanceof Error ? error.message : String(error) },
      "Error computing taste profile"
    );
    return NextResponse.json({ error: "Failed to compute taste profile" }, { status: 500 });
  }
}
