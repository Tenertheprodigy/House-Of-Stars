import { describe, it, expect, vi } from "vitest";
import { Bot } from "grammy";
import type { BroadcastStore } from "@house-of-stars/database/broadcast-runtime";
import { registerInvoiceHandlers } from "./payments/handlers.js";
import {
  registerBroadcastCommands,
  payloadFromMessage,
} from "./broadcast-commands.js";
import { createInvoicePayload } from "./payments/payload.js";

function setup() {
  const bot = new Bot("123:test", {
    botInfo: {
      id: 123,
      is_bot: true,
      first_name: "Test",
      username: "testbot",
      can_join_groups: true,
      can_read_all_group_messages: false,
      supports_inline_queries: false,
    } as NonNullable<ConstructorParameters<typeof Bot>[1]>["botInfo"],
  });
  const requests: Record<string, unknown>[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    requests.push({ method, ...payload });
    return {
      ok: true,
      result: { message_id: 1, date: 1, chat: { id: 1, type: "private" } },
    } as never;
  });
  const paymentStore = {
    hasCharge: vi.fn().mockResolvedValue(false),
    recordPaid: vi.fn(),
  };
  registerInvoiceHandlers(bot, paymentStore);
  bot.command("start", (ctx) => ctx.reply("Welcome"));
  const store = {
    create: vi.fn().mockResolvedValue({ id: "draft" }),
    register: vi.fn(),
    list: vi.fn().mockResolvedValue([]),
    get: vi.fn(),
    confirm: vi.fn(),
  };
  registerBroadcastCommands(
    bot,
    store as unknown as BroadcastStore,
    new Set([1]),
    "test-token",
    20,
  );
  return { bot, requests, store, paymentStore };
}
function update(text: string, id = 1, type = "private") {
  return {
    update_id: 1,
    message: {
      message_id: 1,
      date: 1,
      from: { id, is_bot: false, first_name: "User" },
      chat: { id, type },
      text,
      entities: [{ type: "bot_command", offset: 0, length: text.length }],
    },
  } as Parameters<Bot["handleUpdate"]>[0];
}
describe("bot command routing", () => {
  it("passes /start through payment middleware", async () => {
    const { bot, requests } = setup();
    await bot.handleUpdate(update("/start"));
    expect(requests[0]?.text).toBe("Welcome");
  });
  it("lets authorized private admins compose", async () => {
    const { bot, store } = setup();
    await bot.handleUpdate(update("/broadcast"));
    expect(store.create).toHaveBeenCalledWith("telegram:1", 1);
  });
  it.each([
    [2, "private"],
    [1, "group"],
  ])("rejects unauthorized or non-private commands", async (id, type) => {
    const { bot, store } = setup();
    await bot.handleUpdate(update("/broadcast", Number(id), String(type)));
    expect(store.create).not.toHaveBeenCalled();
  });
  it("rejects unauthorized confirmation callbacks before reading a draft", async () => {
    const { bot, store } = setup();
    await bot.handleUpdate({
      update_id: 2,
      callback_query: {
        id: "x",
        chat_instance: "x",
        from: { id: 2, is_bot: false, first_name: "Other" },
        data: "bc:send:00000000-0000-4000-8000-000000000001:1",
        message: {
          message_id: 2,
          date: 1,
          chat: { id: 2, type: "private", first_name: "Other" },
          text: "Confirm",
        },
      },
    });
    expect(store.get).not.toHaveBeenCalled();
    expect(store.confirm).not.toHaveBeenCalled();
  });
  it("keeps announcement unsubscribe separate from payments", async () => {
    const { bot, store, paymentStore } = setup();
    await bot.handleUpdate(update("/unsubscribe"));
    expect(store.register).toHaveBeenCalledWith(
      1,
      "bot",
      true,
      expect.any(String),
      true,
    );
    expect(paymentStore.recordPaid).not.toHaveBeenCalled();
  });
  it("preserves media captions and formatting", () => {
    const p = payloadFromMessage({
      message_id: 1,
      date: 1,
      from: { id: 1, is_bot: false, first_name: "User" },
      chat: { id: 1, type: "private", first_name: "User" },
      photo: [
        { file_id: "small", file_unique_id: "1", width: 10, height: 10 },
        { file_id: "large", file_unique_id: "2", width: 100, height: 100 },
      ],
      caption: "Hello",
      caption_entities: [{ type: "bold", offset: 0, length: 5 }],
    });
    expect(p.fileId).toBe("large");
    expect(p.entities).toEqual([{ type: "bold", offset: 0, length: 5 }]);
  });
  it("still accepts checkout and records successful payments", async () => {
    const { bot, paymentStore, requests } = setup();
    const invoice = createInvoicePayload({
      userId: "00000000-0000-4000-8000-000000000001",
      stars: 100,
      nonce: "n",
    });
    await bot.handleUpdate({
      update_id: 3,
      pre_checkout_query: {
        id: "q",
        from: { id: 1, is_bot: false, first_name: "User" },
        currency: "XTR",
        total_amount: 100,
        invoice_payload: invoice,
      },
    });
    expect(requests).toContainEqual(
      expect.objectContaining({ method: "answerPreCheckoutQuery", ok: true }),
    );
    await bot.handleUpdate({
      update_id: 4,
      message: {
        message_id: 4,
        date: 1,
        chat: { id: 1, type: "private", first_name: "User" },
        from: { id: 1, is_bot: false, first_name: "User" },
        successful_payment: {
          currency: "XTR",
          total_amount: 100,
          invoice_payload: invoice,
          telegram_payment_charge_id: "charge",
          provider_payment_charge_id: "provider",
        },
      },
    });
    expect(paymentStore.recordPaid).toHaveBeenCalledWith(
      expect.objectContaining({
        telegramPaymentChargeId: "charge",
        stars: 100,
      }),
    );
  });
});
