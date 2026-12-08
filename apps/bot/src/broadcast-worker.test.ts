import { describe, it, expect, vi } from "vitest";
import {
  type BroadcastStore,
  TelegramDeliveryError,
} from "@house-of-stars/database/broadcast-runtime";
import { deliverClaim } from "./broadcast-worker.js";
const claim = {
  broadcast_id: "campaign",
  recipient_id: 123,
  token: "lease",
  attempts: 1,
  payload: { kind: "text" as const, text: "Hello", entities: [], buttons: [] },
};
function store(status = "running", optedOut = false) {
  const rpc = vi.fn().mockResolvedValue(null);
  const from = vi.fn((table: string) => ({
    select: () => ({
      eq: () => ({
        single: async () => ({
          data:
            table === "telegram_broadcasts"
              ? { status }
              : {
                  messaging_eligible: true,
                  blocked: false,
                  opted_out: optedOut,
                },
          error: null,
        }),
      }),
    }),
  }));
  return { value: { db: { from }, rpc } as unknown as BroadcastStore, rpc };
}
describe("persistent broadcast delivery", () => {
  it("rechecks opt-outs before sending", async () => {
    const s = store("running", true),
      sender = vi.fn();
    await deliverClaim(s.value, "token", claim, sender);
    expect(sender).not.toHaveBeenCalled();
    expect(s.rpc).toHaveBeenCalledWith(
      "finish_telegram_delivery",
      expect.objectContaining({ p_status: "skipped" }),
    );
  });
  it("does not send after cancellation", async () => {
    const s = store("cancelled"),
      sender = vi.fn();
    await deliverClaim(s.value, "token", claim, sender);
    expect(sender).not.toHaveBeenCalled();
  });
  it("returns a paused claimed item to pending", async () => {
    const s = store("paused"),
      sender = vi.fn();
    await deliverClaim(s.value, "token", claim, sender);
    expect(sender).not.toHaveBeenCalled();
    expect(s.rpc).toHaveBeenCalledWith(
      "finish_telegram_delivery",
      expect.objectContaining({ p_status: "pending" }),
    );
  });
  it("persists Telegram flood waits", async () => {
    const s = store(),
      sender = vi.fn().mockRejectedValue(new TelegramDeliveryError(429, 17));
    await deliverClaim(s.value, "token", claim, sender);
    expect(s.rpc).toHaveBeenCalledWith(
      "finish_telegram_delivery",
      expect.objectContaining({
        p_status: "pending",
        p_retry_after: 17,
        p_token: "lease",
      }),
    );
  });
  it("does not retry a successful send when saving its result fails", async () => {
    const s = store(),
      sender = vi.fn().mockResolvedValue({ message_id: 77 });
    s.rpc.mockRejectedValue(new Error("database offline"));
    await expect(deliverClaim(s.value, "token", claim, sender)).rejects.toThrow(
      "database offline",
    );
    expect(sender).toHaveBeenCalledTimes(1);
  });
  it("persists ambiguous network outcomes without a resend", async () => {
    const s = store(),
      sender = vi.fn().mockRejectedValue(new Error("timeout"));
    await deliverClaim(s.value, "token", claim, sender);
    expect(sender).toHaveBeenCalledTimes(1);
    expect(s.rpc).toHaveBeenCalledWith(
      "finish_telegram_delivery",
      expect.objectContaining({ p_status: "uncertain" }),
    );
  });
});
