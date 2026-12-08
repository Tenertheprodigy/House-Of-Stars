// Read-only schema and aggregate count inspection; no recipient data is printed.
const base = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!base || !key) throw new Error("Supabase server configuration is required");
for (const [table, select, filter] of [
  ["users", "id,telegram_user_id", ""],
  ["notification_delivery", "id,order_id,status,sent_at", "&status=eq.sent"],
  [
    "telegram_recipients",
    "telegram_user_id,sources,messaging_eligible,opted_out,blocked",
    "",
  ],
]) {
  try {
    const response = await fetch(
      `${base}/rest/v1/${table}?select=${select}&limit=0${filter}`,
      {
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
          Prefer: "count=exact",
        },
        signal: AbortSignal.timeout(15000),
      },
    );
    const body = await response.json();
    console.log(
      JSON.stringify({
        table,
        status: response.status,
        ...(response.ok
          ? { count: response.headers.get("content-range")?.split("/").at(-1) }
          : { code: body.code }),
      }),
    );
  } catch (error) {
    console.log(JSON.stringify({ table, error: error.name }));
    process.exitCode = 1;
  }
}
