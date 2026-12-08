import type { SupabaseClient } from "@supabase/supabase-js";

export type Entity = {
  type: string;
  offset: number;
  length: number;
  [key: string]: unknown;
};
export type Button = { text: string; url: string };
export type BroadcastPayload = {
  kind: "text" | "photo" | "video" | "animation" | "document";
  text: string;
  fileId?: string;
  entities: Entity[];
  buttons: Button[][];
  spoiler?: boolean;
  captionAbove?: boolean;
};
export type Broadcast = {
  id: string;
  owner: string;
  admin_chat_id: number;
  status: string;
  stage: "content" | "buttons" | "preview";
  payload: BroadcastPayload | null;
  revision: number;
  preview_revision: number | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  summary_status: string;
};
export type Stats = Record<string, number>;
export function adminIds(
  value = process.env.ADMIN_TELEGRAM_IDS ?? "",
): Set<number> {
  const ids = value.split(/[\s,]+/).filter(Boolean);
  if (
    ids.some(
      (id) =>
        !/^\d+$/.test(id) ||
        !Number.isSafeInteger(Number(id)) ||
        Number(id) <= 0,
    )
  )
    throw new Error("ADMIN_TELEGRAM_IDS must contain positive numeric IDs");
  return new Set(ids.map(Number));
}
export function isBroadcastAdmin(
  id: number | undefined,
  chatType: string | undefined,
  ids: Set<number>,
): boolean {
  return chatType === "private" && id !== undefined && ids.has(id);
}
export function validatePayload(input: unknown): BroadcastPayload {
  if (!input || typeof input !== "object")
    throw new Error("Announcement is required");
  const p = input as BroadcastPayload;
  if (!["text", "photo", "video", "animation", "document"].includes(p.kind))
    throw new Error("Unsupported message type");
  if (
    typeof p.text !== "string" ||
    p.text.length > (p.kind === "text" ? 4096 : 1024) ||
    (p.kind === "text" && !p.text.trim())
  )
    throw new Error(
      "Text must be 1–4096 characters; media captions at most 1024",
    );
  if (
    p.kind !== "text" &&
    (typeof p.fileId !== "string" || !/^[\w-]{1,1024}$/.test(p.fileId))
  )
    throw new Error("A Telegram file ID is required");
  const entities = p.entities ?? [];
  const supported = [
    "mention",
    "hashtag",
    "cashtag",
    "bot_command",
    "url",
    "email",
    "phone_number",
    "bold",
    "italic",
    "underline",
    "strikethrough",
    "spoiler",
    "blockquote",
    "expandable_blockquote",
    "code",
    "pre",
    "text_link",
    "text_mention",
    "custom_emoji",
  ];
  if (!Array.isArray(entities) || entities.length > 100)
    throw new Error("Too many formatting entities");
  for (const e of entities) {
    if (
      !e ||
      !supported.includes(e.type) ||
      !Number.isInteger(e.offset) ||
      !Number.isInteger(e.length) ||
      e.offset < 0 ||
      e.length <= 0 ||
      e.offset + e.length > p.text.length
    )
      throw new Error("Invalid formatting entity");
    if (e.type === "text_link") validateUrl(e.url);
    if (
      e.type === "text_mention" &&
      (!e.user ||
        typeof e.user !== "object" ||
        !Number.isSafeInteger((e.user as { id?: number }).id))
    )
      throw new Error("Invalid mentioned user");
    if (e.type === "custom_emoji" && typeof e.custom_emoji_id !== "string")
      throw new Error("Invalid emoji ID");
  }
  const buttons = p.buttons ?? [];
  if (
    !Array.isArray(buttons) ||
    buttons.length > 10 ||
    buttons.flat().length > 20
  )
    throw new Error("Use at most 20 buttons in 10 rows");
  for (const row of buttons) {
    if (!Array.isArray(row) || !row.length || row.length > 4)
      throw new Error("Use 1–4 buttons per row");
    for (const b of row) {
      if (
        !b ||
        typeof b.text !== "string" ||
        !b.text.trim() ||
        b.text.length > 64
      )
        throw new Error("Button labels must be 1–64 characters");
      validateUrl(b.url);
    }
  }
  return {
    kind: p.kind,
    text: p.text,
    ...(p.kind !== "text" ? { fileId: p.fileId } : {}),
    entities,
    buttons: buttons.map((row) =>
      row.map((b) => ({ text: b.text, url: b.url })),
    ),
    spoiler: p.spoiler === true,
    captionAbove: p.captionAbove === true,
  };
}
function validateUrl(value: unknown): void {
  if (typeof value !== "string" || value.length > 2048)
    throw new Error("Invalid button URL");
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new Error("Use a complete HTTPS button URL");
  }
  if (u.protocol !== "https:" || u.username || u.password)
    throw new Error("Use HTTPS URLs without embedded credentials");
}
export function deliveryRequest(
  payload: BroadcastPayload,
  chatId: number,
): { method: string; body: Record<string, unknown> } {
  const p = validatePayload(payload);
  const common = {
    chat_id: chatId,
    allow_paid_broadcast: false,
    reply_markup: { inline_keyboard: p.buttons },
  };
  if (p.kind === "text")
    return {
      method: "sendMessage",
      body: {
        ...common,
        text: p.text,
        entities: p.entities,
        link_preview_options: { is_disabled: true },
      },
    };
  const method = {
    photo: "sendPhoto",
    video: "sendVideo",
    animation: "sendAnimation",
    document: "sendDocument",
  }[p.kind];
  return {
    method,
    body: {
      ...common,
      [p.kind]: p.fileId,
      caption: p.text,
      caption_entities: p.entities,
      ...(p.kind !== "document"
        ? { has_spoiler: p.spoiler, show_caption_above_media: p.captionAbove }
        : {}),
    },
  };
}
export class TelegramDeliveryError extends Error {
  constructor(
    readonly code: number,
    readonly retryAfter = 0,
    readonly unreachable = false,
  ) {
    super(`Telegram request failed (${code})`);
  }
}
export async function telegramRequest<T = { message_id: number }>(
  token: string,
  method: string,
  body: Record<string, unknown> | FormData,
  fetcher: typeof fetch = fetch,
): Promise<T> {
  const response = await fetcher(
    `https://api.telegram.org/bot${token}/${method}`,
    {
      method: "POST",
      ...(body instanceof FormData
        ? { body }
        : {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
      signal: AbortSignal.timeout(20000),
    },
  );
  const result = (await response.json()) as {
    ok: boolean;
    result: T;
    error_code?: number;
    description?: string;
    parameters?: { retry_after?: number };
  };
  if (!result.ok)
    throw new TelegramDeliveryError(
      result.error_code ?? response.status,
      result.parameters?.retry_after ?? 0,
      /chat not found|user is deactivated|bot was blocked|bot can't initiate conversation/i.test(
        result.description ?? "",
      ),
    );
  return result.result;
}
export async function sendAnnouncement(
  token: string,
  payload: BroadcastPayload,
  chatId: number,
) {
  const { method, body } = deliveryRequest(payload, chatId);
  const result = await telegramRequest(token, method, body);
  if (!Number.isSafeInteger(result?.message_id) || result.message_id <= 0)
    throw new Error("Ambiguous Telegram response");
  return result;
}
export function deliveryFailure(
  error: unknown,
  attempts: number,
): { status: string; code: string; retryAfter: number } {
  if (error instanceof TelegramDeliveryError) {
    if (error.code === 429)
      return {
        status: attempts < 5 ? "pending" : "failed",
        code: "429",
        retryAfter: Math.max(1, error.retryAfter),
      };
    if (error.code === 403 || error.unreachable)
      return { status: "blocked", code: String(error.code), retryAfter: 0 };
    if (error.code >= 500)
      return { status: "uncertain", code: String(error.code), retryAfter: 0 };
    return { status: "failed", code: String(error.code), retryAfter: 0 };
  }
  // Only failures known to precede transmission may be retried. Timeouts/reset
  // and malformed successful responses could have delivered the message.
  const cause = (error as { cause?: { code?: string } })?.cause?.code;
  if (
    [
      "ENOTFOUND",
      "EAI_AGAIN",
      "ECONNREFUSED",
      "UND_ERR_CONNECT_TIMEOUT",
    ].includes(cause ?? "")
  )
    return {
      status: attempts < 5 ? "pending" : "failed",
      code: "connect_failed",
      retryAfter: Math.min(60, 2 ** attempts),
    };
  return { status: "uncertain", code: "transport_unknown", retryAfter: 0 };
}
export class BroadcastStore {
  constructor(readonly db: SupabaseClient) {}
  async rpc<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const { data, error } = await this.db.rpc(name, args);
    if (error) {
      console.error("broadcast_database_error", {
        operation: name,
        code: error.code,
      });
      throw new Error(
        "Broadcast database operation failed; check migrations and server logs",
      );
    }
    return data as T;
  }
  async create(owner: string, chatId: number): Promise<Broadcast> {
    const { data, error } = await this.db
      .from("telegram_broadcasts")
      .insert({ owner, admin_chat_id: chatId })
      .select()
      .single();
    if (error)
      throw new Error(
        error.code === "23505"
          ? "Finish or cancel your existing draft first"
          : "Unable to create broadcast draft",
      );
    return data as Broadcast;
  }
  async get(id: string, owner: string): Promise<Broadcast> {
    const { data, error } = await this.db
      .from("telegram_broadcasts")
      .select()
      .eq("id", id)
      .eq("owner", owner)
      .single();
    if (error || !data) throw new Error("Broadcast not found");
    return data as Broadcast;
  }
  async list(owner: string, draftOnly = false): Promise<Broadcast[]> {
    let q = this.db
      .from("telegram_broadcasts")
      .select()
      .eq("owner", owner)
      .order("created_at", { ascending: false })
      .limit(30);
    if (draftOnly) q = q.eq("status", "draft");
    const { data, error } = await q;
    if (error) throw new Error("Unable to load broadcasts");
    return data as Broadcast[];
  }
  async edit(
    b: Broadcast,
    payload: BroadcastPayload | null,
    stage: Broadcast["stage"],
  ): Promise<Broadcast> {
    const { data, error } = await this.db
      .from("telegram_broadcasts")
      .update({
        payload: payload ? validatePayload(payload) : null,
        stage,
        revision: b.revision + 1,
        preview_revision: null,
      })
      .eq("id", b.id)
      .eq("owner", b.owner)
      .eq("status", "draft")
      .eq("revision", b.revision)
      .select()
      .single();
    if (error || !data)
      throw new Error("Draft changed; reload it before editing");
    return data as Broadcast;
  }
  async preview(b: Broadcast, token: string): Promise<void> {
    if (!b.payload || b.status !== "draft")
      throw new Error("Compose a draft first");
    await sendAnnouncement(token, b.payload, b.admin_chat_id);
    const { data, error } = await this.db
      .from("telegram_broadcasts")
      .update({ preview_revision: b.revision, stage: "preview" })
      .eq("id", b.id)
      .eq("owner", b.owner)
      .eq("revision", b.revision)
      .eq("status", "draft")
      .select("id")
      .single();
    if (error || !data)
      throw new Error("Draft changed; preview the updated message");
  }
  async stats(): Promise<Stats> {
    return this.rpc("telegram_recipient_stats");
  }
  async report(id: string): Promise<Stats> {
    return this.rpc("telegram_broadcast_report", { p_id: id });
  }
  async confirm(b: Broadcast, revision: number): Promise<string> {
    return this.rpc("confirm_telegram_broadcast", {
      p_id: b.id,
      p_owner: b.owner,
      p_revision: revision,
    });
  }
  async control(b: Broadcast, action: string): Promise<void> {
    await this.rpc("control_telegram_broadcast", {
      p_id: b.id,
      p_owner: b.owner,
      p_action: action,
    });
  }
  async register(
    id: number,
    source: string,
    eligible: boolean,
    timestamp: string | null = null,
    optOut: boolean | null = null,
  ): Promise<void> {
    await this.rpc("register_telegram_recipient", {
      p_user_id: id,
      p_source: source,
      p_eligible: eligible,
      p_interaction_at: timestamp,
      p_opt_out: optOut,
    });
  }
}
export function statsText(stats: Stats, rate = 20): string {
  return `Unique recipients: ${stats.total}\nEligible: ${stats.eligible}\nExisting accounts: ${stats.existing}\nHistorical: ${stats.historical} (MTProto ${stats.mtproto}, legacy ${stats.legacy})\nOverlap: ${stats.overlap}\nExcluded: ${stats.excluded}; opted out: ${stats.opted_out}; blocked: ${stats.blocked}\nMinimum estimated duration: ${Math.ceil((stats.eligible ?? 0) / Math.min(20, Math.max(1, rate)))} seconds; retries and priority traffic may extend this.`;
}
export function reportText(
  b: Pick<Broadcast, "id" | "status" | "started_at" | "finished_at">,
  r: Stats,
): string {
  const seconds = b.started_at
    ? Math.max(
        0,
        Math.floor(
          ((b.finished_at ? Date.parse(b.finished_at) : Date.now()) -
            Date.parse(b.started_at)) /
            1000,
        ),
      )
    : 0;
  return `Broadcast ${b.id}\nStatus: ${b.status}\nTotal: ${r.total}; sent: ${r.sent}; pending: ${r.pending}; failed: ${r.failed}; blocked: ${r.blocked}; skipped: ${r.skipped}; uncertain: ${r.uncertain}\nElapsed: ${seconds}s`;
}
