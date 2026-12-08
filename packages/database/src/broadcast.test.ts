import { describe, it, expect, vi } from "vitest";
import {
  adminIds,
  isBroadcastAdmin,
  validatePayload,
  deliveryRequest,
  deliveryFailure,
  TelegramDeliveryError,
  telegramRequest,
  type BroadcastPayload,
} from "./broadcast";
const payload: BroadcastPayload = {
  kind: "text",
  text: "Hello 🌟",
  entities: [{ type: "bold", offset: 0, length: 5 }],
  buttons: [[{ text: "Open", url: "https://houseofstars.tech" }]],
};
describe("broadcast safety", () => {
  it("requires numeric allowlisted admins in private chats", () => {
    const ids = adminIds("123, 456");
    expect(isBroadcastAdmin(123, "private", ids)).toBe(true);
    expect(isBroadcastAdmin(123, "group", ids)).toBe(false);
    expect(isBroadcastAdmin(999, "private", ids)).toBe(false);
    expect(isBroadcastAdmin(undefined, "private", ids)).toBe(false);
    expect(() => adminIds("@admin")).toThrow();
  });
  it("preserves entities and URL rows without enabling paid broadcasting", () => {
    const request = deliveryRequest(payload, 123);
    expect(request.body.entities).toEqual(payload.entities);
    expect(request.body.reply_markup).toEqual({
      inline_keyboard: payload.buttons,
    });
    expect(request.body.allow_paid_broadcast).toBe(false);
    expect(request.body.chat_id).toBe(123);
  });
  it.each(["photo", "video", "animation", "document"] as const)(
    "reuses %s file IDs and captions",
    (kind) => {
      const request = deliveryRequest(
        { ...payload, kind, fileId: "abc_123" },
        123,
      );
      expect(request.body[kind]).toBe("abc_123");
      expect(request.body.caption).toBe(payload.text);
      expect(request.body.caption_entities).toEqual(payload.entities);
    },
  );
  it("validates message, caption, entity, and button boundaries", () => {
    expect(() =>
      validatePayload({ ...payload, text: "x".repeat(4097) }),
    ).toThrow();
    expect(() =>
      validatePayload({
        ...payload,
        kind: "photo",
        fileId: "abc",
        text: "x".repeat(1025),
      }),
    ).toThrow();
    expect(() =>
      validatePayload({
        ...payload,
        entities: [{ type: "bold", offset: 7, length: 10 }],
      }),
    ).toThrow();
    expect(() =>
      validatePayload({
        ...payload,
        buttons: [[{ text: "Click", url: "javascript:alert(1)" }]],
      }),
    ).toThrow();
    expect(() =>
      validatePayload({
        ...payload,
        kind: "photo",
        fileId: "https://host/file",
      }),
    ).toThrow();
  });
  it("honors flood waits and bounds retries", () => {
    expect(deliveryFailure(new TelegramDeliveryError(429, 42), 1)).toEqual({
      status: "pending",
      code: "429",
      retryAfter: 42,
    });
    expect(deliveryFailure(new TelegramDeliveryError(429, 42), 5).status).toBe(
      "failed",
    );
    expect(deliveryFailure(new TelegramDeliveryError(403), 1).status).toBe(
      "blocked",
    );
    expect(deliveryFailure({ cause: { code: "ECONNREFUSED" } }, 1).status).toBe(
      "pending",
    );
    expect(deliveryFailure({ cause: { code: "ECONNREFUSED" } }, 5).status).toBe(
      "failed",
    );
  });
  it("does not blindly retry ambiguous outcomes", () => {
    expect(
      deliveryFailure(new TelegramDeliveryError(400, 0, true), 1).status,
    ).toBe("blocked");
    expect(deliveryFailure(new Error("timeout"), 1).status).toBe("uncertain");
    expect(deliveryFailure(new TelegramDeliveryError(502), 1).status).toBe(
      "uncertain",
    );
    expect(deliveryFailure({ cause: { code: "ECONNRESET" } }, 1).status).toBe(
      "uncertain",
    );
  });
  it("never includes a provider response or token in surfaced Telegram errors", async () => {
    const fetcher = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: false,
          error_code: 429,
          description: "secret",
          parameters: { retry_after: 12 },
        }),
      ),
    );
    await expect(
      telegramRequest("test-token", "sendMessage", {}, fetcher),
    ).rejects.toEqual(new TelegramDeliveryError(429, 12));
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
