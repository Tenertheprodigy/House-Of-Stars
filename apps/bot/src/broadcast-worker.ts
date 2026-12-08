import {
  type BroadcastStore,
  deliveryFailure,
  sendAnnouncement,
  telegramRequest,
  reportText,
  type Broadcast,
  type BroadcastPayload,
  type Stats,
} from "@house-of-stars/database/broadcast-runtime";

type Claim = {
  broadcast_id: string;
  recipient_id: number;
  payload: BroadcastPayload;
  token: string;
  attempts: number;
};
export async function deliverClaim(
  store: BroadcastStore,
  token: string,
  c: Claim,
  sender = sendAnnouncement,
): Promise<void> {
  let result: {
    status: string;
    code: string | null;
    messageId?: number;
    retryAfter: number;
  };
  try {
    // Recheck after claiming so cancellations/preferences changed while waiting
    // are respected. A request already sent cannot be recalled.
    const [b, r] = await Promise.all([
      store.db
        .from("telegram_broadcasts")
        .select("status")
        .eq("id", c.broadcast_id)
        .single(),
      store.db
        .from("telegram_recipients")
        .select("messaging_eligible,blocked,opted_out")
        .eq("telegram_user_id", c.recipient_id)
        .single(),
    ]);
    if (b.error || r.error) throw new Error("preflight_failed");
    if (
      !["queued", "running"].includes(b.data.status) ||
      !r.data.messaging_eligible ||
      r.data.blocked ||
      r.data.opted_out
    ) {
      result = {
        status: b.data.status === "paused" ? "pending" : "skipped",
        code: "preflight",
        retryAfter: 1,
      };
    } else {
      const message = await sender(token, c.payload, c.recipient_id);
      result = {
        status: "sent",
        code: null,
        messageId: message.message_id,
        retryAfter: 0,
      };
    }
  } catch (error) {
    result = deliveryFailure(error, c.attempts);
  }
  // A persistence error after send is never retried as a Telegram request.
  // The expired claim will become uncertain on restart.
  await store.rpc("finish_telegram_delivery", {
    p_broadcast: c.broadcast_id,
    p_recipient: c.recipient_id,
    p_token: c.token,
    p_status: result.status,
    p_code: result.code,
    p_message_id: result.messageId ?? null,
    p_retry_after: result.retryAfter,
  });
  console.info("broadcast_delivery", {
    broadcastId: c.broadcast_id,
    status: result.status,
    code: result.code,
  });
}
export function startBroadcastWorker(
  store: BroadcastStore,
  token: string,
  rate: number,
  essentialBusy: () => boolean,
): () => Promise<void> {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> = Promise.resolve();
  async function tick(): Promise<void> {
    if (stopped) return;
    let delay = 1000;
    try {
      if (!essentialBusy()) {
        const notifications = await store.db
          .from("notification_delivery")
          .select("id", { count: "exact", head: true })
          .eq("status", "processing")
          .gte("claimed_at", new Date(Date.now() - 60000).toISOString());
        if (notifications.error) throw new Error("priority_check_failed");
        if (!notifications.count) {
          const claim = await store.rpc<Claim | null>(
            "claim_telegram_delivery",
            { p_rate: rate },
          );
          if (claim) {
            await deliverClaim(store, token, claim);
            delay = Math.ceil(1000 / rate);
          } else {
            const summary = await store.rpc<
              (Broadcast & { chat_id: number; report: Stats }) | null
            >("claim_telegram_broadcast_summary");
            if (summary) {
              let status = "sent";
              try {
                await telegramRequest(token, "sendMessage", {
                  chat_id: summary.chat_id,
                  text: reportText(summary, summary.report),
                  allow_paid_broadcast: false,
                });
              } catch {
                status = "uncertain";
              }
              const { error } = await store.db
                .from("telegram_broadcasts")
                .update({ summary_status: status })
                .eq("id", summary.id)
                .eq("summary_status", "sending");
              if (error)
                console.error("broadcast_summary_persistence_failed", {
                  code: error.code,
                });
            }
          }
        }
      }
    } catch {
      console.error("broadcast_worker_tick_failed");
      delay = 5000;
    }
    if (!stopped)
      timer = setTimeout(() => {
        running = tick();
      }, delay);
  }
  running = tick();
  return async () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    await running;
  };
}
