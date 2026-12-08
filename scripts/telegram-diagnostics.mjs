// Read-only: never polls, removes webhooks, changes menus, or sends messages.
const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) throw new Error("TELEGRAM_BOT_TOKEN is required");
for (const method of ["getMe", "getWebhookInfo", "getChatMenuButton"]) {
  try {
    const response = await fetch(
      `https://api.telegram.org/bot${token}/${method}`,
      { signal: AbortSignal.timeout(15000) },
    );
    const body = await response.json();
    if (!body.ok) {
      console.log(JSON.stringify({ method, ok: false, code: body.error_code }));
      continue;
    }
    const r = body.result;
    console.log(
      JSON.stringify({
        method,
        ok: true,
        ...(method === "getMe"
          ? { id: r.id, username: r.username, isBot: r.is_bot }
          : method === "getWebhookInfo"
            ? {
                webhookConfigured: Boolean(r.url),
                pendingUpdates: r.pending_update_count,
                allowedUpdates: r.allowed_updates,
              }
            : { type: r.type, text: r.text }),
      }),
    );
  } catch (error) {
    console.log(JSON.stringify({ method, error: error.name }));
    process.exitCode = 1;
  }
}
