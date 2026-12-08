import type { Bot, Context } from "grammy";
import {
  type BroadcastStore,
  isBroadcastAdmin,
  validatePayload,
  statsText,
  reportText,
  type Broadcast,
  type BroadcastPayload,
  type Entity,
} from "@house-of-stars/database/broadcast-runtime";

export function payloadFromMessage(
  message: NonNullable<Context["message"]>,
): BroadcastPayload {
  if (message.media_group_id)
    throw new Error("Send a single attachment; albums are not supported");
  const kind = message.photo
    ? "photo"
    : message.video
      ? "video"
      : message.animation
        ? "animation"
        : message.document
          ? "document"
          : message.text
            ? "text"
            : null;
  if (!kind) throw new Error("Send text, a photo, video, GIF, or document");
  const fileId =
    message.photo?.at(-1)?.file_id ??
    message.video?.file_id ??
    message.animation?.file_id ??
    message.document?.file_id;
  return validatePayload({
    kind,
    text: message.text ?? message.caption ?? "",
    fileId,
    entities: (message.entities ??
      message.caption_entities ??
      []) as unknown as Entity[],
    buttons: [],
    spoiler: message.has_media_spoiler,
    captionAbove: message.show_caption_above_media,
  });
}
export function registerBroadcastCommands(
  bot: Bot,
  store: BroadcastStore,
  ids: Set<number>,
  token: string,
  rate: number,
): void {
  const allowed = (ctx: Context) =>
    isBroadcastAdmin(ctx.from?.id, ctx.chat?.type, ids);
  const owner = (ctx: Context) => `telegram:${ctx.from!.id}`;
  const guard = async (ctx: Context) => {
    if (allowed(ctx)) return true;
    if (ctx.callbackQuery)
      await ctx.answerCallbackQuery({ text: "Administrator access required" });
    else
      await ctx.reply(
        "Broadcast management is restricted to administrators in private chats.",
      );
    return false;
  };
  const run = (fn: (ctx: Context) => Promise<void>) => async (ctx: Context) => {
    if (!(await guard(ctx))) return;
    try {
      await fn(ctx);
    } catch (error) {
      await ctx.reply(
        error instanceof Error ? error.message : "Broadcast operation failed",
      );
    }
  };
  async function preview(ctx: Context, b: Broadcast) {
    await store.preview(b, token);
    await ctx.reply(statsText(await store.stats(), rate), {
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: "Send test to me",
              callback_data: `bc:test:${b.id}:${b.revision}`,
            },
          ],
          [
            {
              text: "Confirm broadcast",
              callback_data: `bc:send:${b.id}:${b.revision}`,
            },
          ],
          [
            {
              text: "Edit message",
              callback_data: `bc:edit:${b.id}:${b.revision}`,
            },
            {
              text: "Cancel broadcast",
              callback_data: `bc:cancel:${b.id}:${b.revision}`,
            },
          ],
        ],
      },
    });
  }
  bot.command(
    "broadcast",
    run(async (ctx) => {
      await store.create(owner(ctx), ctx.from!.id);
      await ctx.reply(
        "Send your announcement as text or one photo, video, GIF, or document. Formatting and captions will be preserved. Use /broadcast_cancel to discard it.",
      );
    }),
  );
  bot.command(
    "broadcast_stats",
    run(async (ctx) => {
      await ctx.reply(statsText(await store.stats(), rate));
    }),
  );
  bot.command(
    "broadcast_history",
    run(async (ctx) => {
      const list = await store.list(owner(ctx));
      await ctx.reply(
        list.map((b) => `${b.id} — ${b.status} — ${b.created_at}`).join("\n") ||
          "No broadcasts yet.",
      );
    }),
  );
  bot.command(
    "broadcast_status",
    run(async (ctx) => {
      const id = String(ctx.match ?? "").trim();
      const b = id
        ? await store.get(id, owner(ctx))
        : (await store.list(owner(ctx)))[0];
      if (!b) {
        await ctx.reply("No broadcasts yet.");
        return;
      }
      await ctx.reply(reportText(b, await store.report(b.id)), {
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: "Pause",
                callback_data: `bc:pause:${b.id}:${b.revision}`,
              },
              {
                text: "Resume",
                callback_data: `bc:resume:${b.id}:${b.revision}`,
              },
              {
                text: "Cancel",
                callback_data: `bc:cancel:${b.id}:${b.revision}`,
              },
            ],
          ],
        },
      });
    }),
  );
  for (const action of ["cancel", "pause", "resume"])
    bot.command(
      `broadcast_${action}`,
      run(async (ctx) => {
        const id = String(ctx.match ?? "").trim();
        const b = id
          ? await store.get(id, owner(ctx))
          : (await store.list(owner(ctx))).find(
              (b) => !["completed", "cancelled"].includes(b.status),
            );
        if (!b) {
          await ctx.reply("No active broadcast.");
          return;
        }
        await store.control(b, action);
        await ctx.reply(
          `Broadcast ${action} requested. An already in-flight message may still arrive.`,
        );
      }),
    );
  for (const command of ["subscribe", "unsubscribe"])
    bot.command(command, async (ctx) => {
      if (ctx.chat.type !== "private" || ctx.from?.is_bot) return;
      await store.register(
        ctx.from!.id,
        "bot",
        true,
        new Date().toISOString(),
        command === "unsubscribe",
      );
      await ctx.reply(
        command === "unsubscribe"
          ? "You are unsubscribed from announcements. Payment and order notifications remain enabled."
          : "You are subscribed to House of Stars announcements. Use /unsubscribe at any time.",
      );
    });
  bot.callbackQuery(
    /^bc:(test|send|edit|cancel|pause|resume):([\da-f-]{36}):(\d+)$/,
    run(async (ctx) => {
      const match = ctx.match as RegExpMatchArray;
      const action = match[1]!,
        b = await store.get(match[2]!, owner(ctx)),
        revision = Number(match[3]);
      await ctx.answerCallbackQuery();
      if (action === "send") {
        const status = await store.confirm(b, revision);
        await ctx.reply(
          `Broadcast ${status}. Use /broadcast_status for progress.`,
        );
      } else if (action === "test") {
        if (b.revision !== revision) throw new Error("Preview is outdated");
        await preview(ctx, b);
      } else if (action === "edit") {
        if (b.revision !== revision) throw new Error("Preview is outdated");
        await store.edit(b, null, "content");
        await ctx.reply("Send the replacement announcement.");
      } else {
        await store.control(b, action);
        await ctx.reply(`Broadcast ${action} requested.`);
      }
    }),
  );
  bot.on("message", async (ctx, next) => {
    if (!allowed(ctx) || ctx.message.text?.startsWith("/")) return next();
    try {
      const b = (await store.list(owner(ctx), true))[0];
      if (!b) return next();
      if (b.stage === "content") {
        await store.edit(b, payloadFromMessage(ctx.message), "buttons");
        await ctx.reply(
          "Optional buttons: send one Label | https://example.com per line (one button per row), send OPEN for an Open House of Stars button, or NONE for no buttons.",
        );
      } else if (b.stage === "buttons") {
        const text = ctx.message.text?.trim();
        if (!text)
          throw new Error("Send button definitions as text, OPEN, or NONE");
        const buttons =
          text === "NONE"
            ? []
            : text === "OPEN"
              ? [
                  [
                    {
                      text: "Open House of Stars",
                      url: "https://houseofstars.tech",
                    },
                  ],
                ]
              : text.split("\n").map((line) => {
                  const split = line.indexOf("|");
                  if (split < 1)
                    throw new Error("Use Label | https://example.com");
                  return [
                    {
                      text: line.slice(0, split).trim(),
                      url: line.slice(split + 1).trim(),
                    },
                  ];
                });
        const edited = await store.edit(
          b,
          validatePayload({ ...b.payload, buttons }),
          "preview",
        );
        await preview(ctx, edited);
      } else {
        await ctx.reply(
          "Use the preview controls to confirm, edit, or cancel.",
        );
      }
    } catch (error) {
      await ctx.reply(
        error instanceof Error ? error.message : "Unable to compose broadcast",
      );
    }
  });
}
