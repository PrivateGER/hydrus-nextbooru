import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const mocks = vi.hoisted(() => ({
  verifyAdminSession: vi.fn(),
  getTitleStoplist: vi.fn(),
  setTitleStoplist: vi.fn(),
  titleGroupsNeedReconcile: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ verifyAdminSession: mocks.verifyAdminSession }));
vi.mock("@/lib/logger", () => ({ apiLog: { error: vi.fn() } }));
vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/hydrus/title-group-settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hydrus/title-group-settings")>()),
  getTitleStoplist: mocks.getTitleStoplist,
  setTitleStoplist: mocks.setTitleStoplist,
  titleGroupsNeedReconcile: mocks.titleGroupsNeedReconcile,
}));

import { GET, PUT } from "./route";

// The admin guard's failure response is typed optional; tests always get one.
const put = async (body: string) =>
  (await PUT(new NextRequest("http://localhost/api/admin/title-groups", { method: "PUT", body })))!;
const get = async () => (await GET())!;

describe("/api/admin/title-groups", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.verifyAdminSession.mockResolvedValue({ authorized: true });
    mocks.getTitleStoplist.mockResolvedValue("うずめ");
    mocks.titleGroupsNeedReconcile.mockResolvedValue(false);
  });

  it("reports the stored stoplist and whether a sync still has to apply it", async () => {
    const response = await get();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(expect.objectContaining({ stoplist: "うずめ", entries: 1, pendingReconcile: false }));
  });

  it("stores a normalised stoplist and reports it as pending", async () => {
    mocks.titleGroupsNeedReconcile.mockResolvedValue(true);

    const response = await put(JSON.stringify({ stoplist: " うずめ \n\nntr\nntr" }));

    expect(response.status).toBe(200);
    expect(mocks.setTitleStoplist).toHaveBeenCalledWith("うずめ\nntr");
    expect(await response.json()).toEqual(expect.objectContaining({ stoplist: "うずめ\nntr", entries: 2, pendingReconcile: true }));
  });

  it("rejects invalid input without storing anything", async () => {
    expect((await put("not json")).status).toBe(400);
    expect((await put(JSON.stringify({ stoplist: 5 }))).status).toBe(400);
    expect((await put(JSON.stringify({}))).status).toBe(400);
    expect(mocks.setTitleStoplist).not.toHaveBeenCalled();
  });

  it("requires an admin session", async () => {
    mocks.verifyAdminSession.mockResolvedValue({
      authorized: false,
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    });
    expect((await get()).status).toBe(401);
    expect((await put(JSON.stringify({ stoplist: "" }))).status).toBe(401);
    expect(mocks.setTitleStoplist).not.toHaveBeenCalled();
  });
});
