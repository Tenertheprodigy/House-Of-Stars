import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Bot, GrammyError } from "grammy";
import {
  BroadcastStore,
  adminIds,
} from "@house-of-stars/database/broadcast-runtime";
import { registerBroadcastCommands } from "./broadcast-commands.js";
import { startBroadcastWorker } from "./broadcast-worker.js";
import { z } from "zod";
import { createServiceRoleClient } from "@house-of-stars/database/runtime";
import { TelegramInitDataHmacVerifier } from "@house-of-stars/telegram/runtime";
import { botEnvSchema } from "@house-of-stars/shared/server-env-runtime";
import { createTelegramStarsInvoice } from "./payments/create-invoice.js";
import {
  createSupabasePaymentChargeStore,
  registerInvoiceHandlers,
} from "./payments/handlers.js";
import { startNotificationWorker } from "./notification-worker.js";

const workspaceRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
try {
  process.loadEnvFile(path.join(workspaceRoot, ".env"));
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}

const env = botEnvSchema.parse(process.env);
const bot = new Bot(env.TELEGRAM_BOT_TOKEN);
const broadcastStore = new BroadcastStore(
  createServiceRoleClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY),
);
const broadcastAdmins = adminIds();
const broadcastRate = z.coerce
  .number()
  .min(1)
  .max(20)
  .default(20)
  .parse(process.env.BROADCAST_RATE_PER_SECOND);
let essentialOperations = 0;
let shuttingDown = false;
let pollingState = "starting";
bot.use(async (ctx, next) => {
  essentialOperations++;
  try {
    await next();
  } finally {
    essentialOperations--;
    if (ctx.chat?.type === "private" && ctx.from && !ctx.from.is_bot) {
      try {
        if (ctx.myChatMember?.new_chat_member.status === "kicked") {
          const { error } = await broadcastStore.db
            .from("telegram_recipients")
            .update({ blocked: true })
            .eq("telegram_user_id", ctx.chat.id);
          if (error)
            console.error("telegram_recipient_block_update_failed", {
              code: error.code,
            });
        } else if (
          ctx.message ||
          ctx.callbackQuery ||
          ctx.myChatMember?.new_chat_member.status === "member"
        ) {
          await broadcastStore.register(
            ctx.from.id,
            "bot",
            true,
            new Date().toISOString(),
          );
        }
      } catch {
        console.error("telegram_recipient_registration_failed");
      }
    }
  }
});
bot.catch((error) => {
  console.error("telegram_update_failed", {
    updateId: error.ctx.update.update_id,
    code:
      error.error instanceof GrammyError
        ? error.error.error_code
        : "handler_error",
  });
});
const miniAppUrl = new URL(env.MINIAPP_URL);
const telegramCanOpenMiniApp = miniAppUrl.protocol === "https:";
const paymentChargeStore = createSupabasePaymentChargeStore({
  supabaseUrl: env.SUPABASE_URL,
  serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY,
});

registerInvoiceHandlers(bot, paymentChargeStore);

bot.command("start", async (context) => {
  if (!telegramCanOpenMiniApp) {
    await context.reply(
      "The Mini App needs a public HTTPS URL. Set MINIAPP_URL to your HTTPS development tunnel or deployed URL, then restart the bot.",
    );
    return;
  }
  await context.reply("Open the House of Stars Mini App.", {
    reply_markup: {
      inline_keyboard: [
        [{ text: "Open app", web_app: { url: env.MINIAPP_URL } }],
      ],
    },
  });
});
registerBroadcastCommands(
  bot,
  broadcastStore,
  broadcastAdmins,
  env.TELEGRAM_BOT_TOKEN,
  broadcastRate,
);

const invoiceRequestSchema = z
  .object({
    initData: z.string().min(1),
    purpose: z
      .enum(["stars_purchase", "quick_sell", "verified_sell"])
      .default("stars_purchase"),
    packId: z.string().trim().min(1).optional(),
    stars: z.coerce.number().int().positive().optional(),
    orderId: z.string().trim().max(128).optional(),
    nonce: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

async function handleInvoiceRequest(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (request.method !== "POST") {
    response.writeHead(405, { "content-type": "application/json" });
    response.end(
      JSON.stringify({ ok: false, error: "Only POST is supported" }),
    );
    return;
  }

  const rawBody = await new Promise<string>((resolve, reject) => {
    let data = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      data += String(chunk);
    });
    request.on("end", () => resolve(data));
    request.on("error", reject);
  });

  if (!rawBody) {
    response.writeHead(400, { "content-type": "application/json" });
    response.end(
      JSON.stringify({ ok: false, error: "Request body is required" }),
    );
    return;
  }

  let payload: z.infer<typeof invoiceRequestSchema>;
  try {
    payload = invoiceRequestSchema.parse(JSON.parse(rawBody));
  } catch {
    response.writeHead(400, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        ok: false,
        error: "Missing or invalid invoice request",
      }),
    );
    return;
  }

  const serviceRoleClient = createServiceRoleClient(
    env.SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
  );
  const verifier = new TelegramInitDataHmacVerifier({
    botToken: env.TELEGRAM_BOT_TOKEN,
    maxAgeSeconds: 300,
  });

  try {
    const telegramUser = await verifier.verify(payload.initData);
    const { data: account, error: accountError } = await serviceRoleClient
      .from("users")
      .select("id")
      .eq("telegram_user_id", Number(telegramUser.id))
      .maybeSingle();

    if (accountError) throw accountError;
    if (!account) {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          ok: false,
          error: "Telegram user not found in the House of Stars database",
        }),
      );
      return;
    }

    if (payload.purpose === "quick_sell") {
      const { data: quote, error: quoteError } = await serviceRoleClient
        .from("order_quotes")
        .select("id, stars_amount, expires_at, consumed_at")
        .eq("id", payload.orderId ?? "")
        .eq("user_id", account.id)
        .maybeSingle();

      if (quoteError) throw quoteError;
      if (
        !quote ||
        quote.consumed_at ||
        Date.parse(quote.expires_at) <= Date.now() ||
        Number(quote.stars_amount) !== payload.stars
      ) {
        response.writeHead(409, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            ok: false,
            error: "The Quick Sell quote is invalid, expired, or already used",
          }),
        );
        return;
      }
    }

    if (payload.purpose === "verified_sell") {
      const { data: order, error: orderError } = await serviceRoleClient
        .from("orders")
        .select("id, status, stars_amount")
        .eq("id", payload.orderId ?? "")
        .eq("user_id", account.id)
        .maybeSingle();

      if (orderError) throw orderError;
      if (
        !order ||
        order.status !== "draft" ||
        Number(order.stars_amount) !== payload.stars
      ) {
        response.writeHead(409, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            ok: false,
            error:
              "The verified sale order is invalid, not in draft, or already paid",
          }),
        );
        return;
      }
    }

    const invoiceLink = await createTelegramStarsInvoice({
      bot,
      userId: account.id,
      packId: payload.packId,
      stars: payload.stars,
      purpose: payload.purpose,
      orderId: payload.orderId,
      nonce: payload.nonce,
    });

    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, invoiceLink }));
  } catch (error) {
    const description =
      error instanceof Error ? error.message : "Failed to create invoice";
    const statusCode =
      /^Telegram.*failed|invalid|missing|expired|signature/i.test(description)
        ? 401
        : 502;
    response.writeHead(statusCode, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: false, error: description }));
  }
}

const server = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://localhost");

  if (request.method === "OPTIONS") {
    response.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "86400",
    });
    response.end();
    return;
  }

  response.setHeader("Access-Control-Allow-Origin", "*");
  response.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  response.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (url.pathname === "/health" && request.method === "GET") {
    response.writeHead(pollingState === "running" ? 200 : 503, {
      "content-type": "application/json",
    });
    response.end(
      JSON.stringify({
        status: pollingState === "running" ? "ok" : "degraded",
        polling: pollingState,
        service: "bot",
        timestamp: new Date().toISOString(),
      }),
    );
    return;
  }

  if (url.pathname === "/invoices") {
    essentialOperations++;
    void handleInvoiceRequest(request, response).finally(() => {
      essentialOperations--;
    });
    return;
  }

  response.writeHead(404).end();
});

server.listen(env.BOT_PORT, () =>
  console.info(`Bot health server listening on ${env.BOT_PORT}`),
);
let stopNotificationWorker: (() => void) | undefined;
async function runPolling(): Promise<void> {
  let attempt = 0;
  while (!shuttingDown) {
    try {
      await bot.init();
      if (
        process.env.TELEGRAM_EXPECTED_BOT_ID &&
        String(bot.botInfo.id) !== process.env.TELEGRAM_EXPECTED_BOT_ID
      ) {
        pollingState = "identity_mismatch";
        console.error("telegram_identity_mismatch");
        return;
      }
      const webhook = await bot.api.getWebhookInfo();
      if (webhook.url) {
        pollingState = "webhook_conflict";
        console.error("telegram_webhook_conflict");
        return;
      }
      const menu = await bot.api.getChatMenuButton();
      if (menu.type === "default" && telegramCanOpenMiniApp)
        await bot.api.setChatMenuButton({
          menu_button: {
            type: "web_app",
            text: "Open app",
            web_app: { url: env.MINIAPP_URL },
          },
        });
      console.info("telegram_identity_verified", {
        botId: bot.botInfo.id,
        username: bot.botInfo.username,
      });
      await bot.start({
        allowed_updates: [
          "message",
          "callback_query",
          "pre_checkout_query",
          "my_chat_member",
        ],
        onStart: () => {
          pollingState = "running";
          attempt = 0;
          stopNotificationWorker ??= startNotificationWorker({
            bot,
            supabaseUrl: env.SUPABASE_URL,
            serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY,
            miniAppUrl: env.MINIAPP_URL,
          });
          console.info("telegram_polling_started");
        },
      });
    } catch (error) {
      const code = error instanceof GrammyError ? error.error_code : null;
      pollingState = "disconnected";
      console.error("telegram_polling_failed", { code, attempt });
      if (code === 401 || code === 409) {
        pollingState = code === 409 ? "polling_conflict" : "invalid_token";
        return;
      }
    }
    if (!shuttingDown)
      await new Promise((resolve) =>
        setTimeout(
          resolve,
          Math.min(30000, 1000 * 2 ** Math.min(++attempt, 5)),
        ),
      );
  }
}
void runPolling();
const stopBroadcastWorker = startBroadcastWorker(
  broadcastStore,
  env.TELEGRAM_BOT_TOKEN,
  broadcastRate,
  () => essentialOperations > 0 || pollingState !== "running",
);

function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  pollingState = "stopping";
  stopNotificationWorker?.();
  void Promise.all([
    stopBroadcastWorker(),
    bot.isRunning() ? bot.stop() : Promise.resolve(),
  ]).finally(() => server.close(() => process.exit(0)));
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
