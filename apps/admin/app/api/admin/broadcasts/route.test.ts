import { afterEach, describe, it, expect, vi } from "vitest";
import { NextRequest } from "next/server";
import { BroadcastStore } from "@house-of-stars/database/broadcast";
import { getAuthorizedAdmin } from "../../../../lib/admin-session";
import { POST } from "./route";
vi.mock("../../../../lib/admin-session", () => ({
  getAuthorizedAdmin: vi.fn(),
}));
const auth = vi.mocked(getAuthorizedAdmin);
const adminUuid = "00000000-0000-4000-8000-000000000001";
function setup(member = true, id: number | null = 123) {
  vi.stubEnv("ADMIN_TELEGRAM_IDS", "123");
  vi.stubEnv("TELEGRAM_BOT_TOKEN", "test-token");
  const db = {
    from: () => ({
      select: () => ({
        eq: () => ({
          single: async () => ({ data: { telegram_user_id: id }, error: null }),
        }),
      }),
    }),
  };
  auth.mockResolvedValue({
    admin: member ? { sub: adminUuid } : null,
    supabase: db,
  } as unknown as Awaited<ReturnType<typeof getAuthorizedAdmin>>);
}
function request(body: unknown) {
  return new NextRequest("http://localhost/api/admin/broadcasts", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
describe("broadcast dashboard authorization", () => {
  it("requires an administrator session", async () => {
    setup(false);
    const r = await POST(request({ action: "create" }));
    expect(r.status).toBe(403);
  });
  it("requires a Telegram allowlisted identity in addition to membership", async () => {
    setup(true, 999);
    const r = await POST(request({ action: "create" }));
    expect(r.status).toBe(403);
  });
  it("uses only the verified administrator's chat and shared bot owner", async () => {
    setup();
    const create = vi
      .spyOn(BroadcastStore.prototype, "create")
      .mockResolvedValue({ id: "draft" } as never);
    expect((await POST(request({ action: "create" }))).status).toBe(200);
    expect(create).toHaveBeenCalledWith("telegram:123", 123);
  });
  it("rejects an injected test recipient", async () => {
    setup();
    expect((await POST(request({ action: "test", chatId: 999 }))).status).toBe(
      400,
    );
  });
  it("binds an email-only administrator using explicit server configuration", async () => {
    setup(true, null);
    vi.stubEnv(
      "ADMIN_TELEGRAM_LINKS_JSON",
      JSON.stringify({ [adminUuid]: 123 }),
    );
    const create = vi
      .spyOn(BroadcastStore.prototype, "create")
      .mockResolvedValue({ id: "draft" } as never);
    expect((await POST(request({ action: "create" }))).status).toBe(200);
    expect(create).toHaveBeenCalledWith("telegram:123", 123);
  });
  it("does not infer an email administrator's identity from the allowlist", async () => {
    setup(true, null);
    vi.stubEnv("ADMIN_TELEGRAM_LINKS_JSON", "{}");
    expect((await POST(request({ action: "create" }))).status).toBe(403);
  });
  it("requires configured links to remain allowlisted", async () => {
    setup(true, null);
    vi.stubEnv(
      "ADMIN_TELEGRAM_LINKS_JSON",
      JSON.stringify({ [adminUuid]: 999 }),
    );
    expect((await POST(request({ action: "create" }))).status).toBe(403);
  });
});
