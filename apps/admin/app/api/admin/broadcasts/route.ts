import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  BroadcastStore,
  adminIds,
  validatePayload,
  telegramRequest,
  TelegramDeliveryError,
} from "@house-of-stars/database/broadcast";
import { getAuthorizedAdmin } from "../../../../lib/admin-session";

export const runtime = "nodejs";
async function context(request: NextRequest) {
  const { admin, supabase } = await getAuthorizedAdmin(request);
  if (!admin) return null;
  const { data, error } = await supabase
    .from("users")
    .select("telegram_user_id")
    .eq("id", admin.sub)
    .single();
  if (error || !data) return null;
  // Email-only admin principals are separate from financial Telegram accounts.
  // Bind them explicitly in server configuration instead of changing user IDs.
  let configuredLinks: Record<string, number> = {};
  try {
    configuredLinks = z
      .record(z.uuid(), z.number().int().positive().safe())
      .parse(JSON.parse(process.env.ADMIN_TELEGRAM_LINKS_JSON || "{}"));
  } catch {
    console.error("Invalid ADMIN_TELEGRAM_LINKS_JSON configuration");
    return null;
  }
  const chatId = Number(data.telegram_user_id ?? configuredLinks[admin.sub]);
  if (!Number.isSafeInteger(chatId) || !adminIds().has(chatId)) return null;
  return {
    store: new BroadcastStore(supabase),
    owner: `telegram:${chatId}`,
    chatId,
  };
}
export async function GET(request: NextRequest) {
  const c = await context(request);
  if (!c)
    return NextResponse.json(
      { error: "An admin session and an authorized Telegram ID are required" },
      { status: 403 },
    );
  try {
    const stats = await c.store.stats();
    const broadcasts = await c.store.list(c.owner);
    const id = request.nextUrl.searchParams.get("id");
    if (id) {
      const b = await c.store.get(z.uuid().parse(id), c.owner);
      const page = z.coerce
        .number()
        .int()
        .min(0)
        .max(100000)
        .parse(request.nextUrl.searchParams.get("page") ?? 0);
      const { data, error } = await c.store.db
        .from("telegram_broadcast_deliveries")
        .select("recipient_id,status,attempts,result_code,finished_at", {
          count: "exact",
        })
        .eq("broadcast_id", id)
        .order("recipient_id")
        .range(page * 100, page * 100 + 99);
      if (error) throw new Error("Unable to load delivery report");
      return NextResponse.json({
        stats,
        broadcasts,
        broadcast: b,
        report: await c.store.report(id),
        deliveries: data,
        page,
      });
    }
    return NextResponse.json({ stats, broadcasts });
  } catch {
    return NextResponse.json(
      { error: "Unable to load broadcasts; verify database migrations" },
      { status: 500 },
    );
  }
}
const actionSchema = z
  .object({
    action: z.enum([
      "create",
      "save",
      "preview",
      "test",
      "confirm",
      "pause",
      "resume",
      "cancel",
    ]),
    id: z.uuid().optional(),
    revision: z.number().int().positive().optional(),
    payload: z.unknown().optional(),
  })
  .strict();
export async function POST(request: NextRequest) {
  const c = await context(request);
  if (!c)
    return NextResponse.json(
      { error: "Administrator access required" },
      { status: 403 },
    );
  try {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token)
      throw new Error("Telegram is not configured on the admin server");
    if (
      request.headers.get("content-type")?.startsWith("multipart/form-data")
    ) {
      // Sending a selected attachment to the authenticated admin obtains a
      // reusable file ID. No recipient ID is accepted from the browser.
      if (Number(request.headers.get("content-length")) > 21 * 1024 * 1024)
        throw new Error("Attachment is too large");
      const form = await request.formData();
      const file = form.get("file");
      const kind = z
        .enum(["photo", "video", "animation", "document"])
        .parse(form.get("kind"));
      if (
        !(file instanceof File) ||
        file.size > 20 * 1024 * 1024 ||
        file.size === 0
      )
        throw new Error("Choose a file up to 20 MB (photos up to 10 MB)");
      if (kind === "photo" && file.size > 10 * 1024 * 1024)
        throw new Error("Photos must be at most 10 MB");
      const upload = new FormData();
      upload.set("chat_id", String(c.chatId));
      upload.set(kind, file);
      upload.set("allow_paid_broadcast", "false");
      const method = {
        photo: "sendPhoto",
        video: "sendVideo",
        animation: "sendAnimation",
        document: "sendDocument",
      }[kind];
      const result = await telegramRequest<{
        photo?: { file_id: string }[];
        video?: { file_id: string };
        animation?: { file_id: string };
        document?: { file_id: string };
      }>(token, method, upload);
      const fileId =
        result.photo?.at(-1)?.file_id ??
        result.video?.file_id ??
        result.animation?.file_id ??
        result.document?.file_id;
      if (!fileId)
        throw new Error("Telegram did not return a reusable attachment");
      return NextResponse.json({ fileId });
    }
    const a = actionSchema.parse(await request.json());
    if (a.action === "create")
      return NextResponse.json({
        broadcast: await c.store.create(c.owner, c.chatId),
      });
    if (!a.id) throw new Error("Broadcast ID required");
    let b = await c.store.get(a.id, c.owner);
    if (a.action === "save") {
      if (a.revision !== b.revision)
        throw new Error("Draft changed; reload first");
      b = await c.store.edit(b, validatePayload(a.payload), "preview");
    } else if (a.action === "preview" || a.action === "test") {
      if (a.revision !== b.revision)
        throw new Error("Draft changed; save and preview again");
      await c.store.preview(b, token);
      b = await c.store.get(b.id, c.owner);
    } else if (a.action === "confirm") {
      if (!a.revision) throw new Error("Preview revision required");
      await c.store.confirm(b, a.revision);
      b = await c.store.get(b.id, c.owner);
    } else {
      await c.store.control(b, a.action);
      b = await c.store.get(b.id, c.owner);
    }
    return NextResponse.json({ broadcast: b });
  } catch (error) {
    const message =
      error instanceof z.ZodError
        ? "Invalid broadcast request"
        : error instanceof TelegramDeliveryError
          ? "Telegram could not send the preview. Open the bot privately and press Start, then retry."
          : error instanceof Error
            ? error.message
            : "Broadcast operation failed";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
