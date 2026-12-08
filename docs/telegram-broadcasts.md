# Telegram announcements and historical recovery

This implementation extends the existing `house-of-stars-bot` service. It does not run another Bot API poller. Telegram commands and the dashboard use the same persistent drafts and queue. Announcements never enable paid broadcasting.

## Investigation results — 2026-12-08

- The payment handler subscribed to every `message` and returned without calling `next()` for ordinary messages. Because it ran before `/start`, it swallowed commands. The handler now passes non-payment messages onward. Automated tests cover `/start`, administrator commands, pre-checkout acceptance and successful payment recording.
- Read-only calls using the local environment returned bot ID **7337984260**, username **houseofstarsorderbot**, no configured webhook, zero pending updates, and the existing `web_app` menu labeled **Open app**. No polling, webhook mutation or Telegram messages were performed during this investigation.
- The configured database contained **79 users** and **6 sent order-notification records**. These are records, not six distinct subscribers. The broadcast registry was not present. Source migrations and live API column checks were inspected; no production SQL was applied.
- No legacy subscriber exports were found in this repository. The VPS filesystem, other databases and backups were not accessible from this workspace, so they have not been inventoried.
- The environment did not contain `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, or independently known historical bot-account message references. **Live MTProto recovery is unverified. No historical recipients have been recovered or imported.** The bot token alone is insufficient for this test.
- No SSH target or active VPS access was available. Production `/start` behavior after deployment remains to be smoke-tested. A passing HTTP server health check previously did not prove polling worked; health now distinguishes polling startup, conflicts and failure from readiness.

Telegram documents [messages.getMessages](https://core.telegram.org/method/messages.getMessages) for bots and users, but [messages.getDialogs](https://core.telegram.org/method/messages.getDialogs) for users only. The recovery tool never calls `getDialogs`. [Telethon's explanation of message IDs](https://docs.telethon.dev/en/v2/concepts/messages.html#message-identifiers) describes account-local private-message counters; these are not the other participant's message IDs. That documentation does not establish that this bot's old history is retained. The tool requires live matching evidence before scanning.

[Telegram's update documentation](https://core.telegram.org/api/updates) describes bot sessions sharing update state. Recovery sets `receive_updates=False`, `catch_up=False`, registers no event handlers, and never uses Bot API `getUpdates`. [Telethon documents this option](https://docs.telethon.dev/en/stable/modules/client.html). The Bot API pending queue is not used as an archive.

## Data and delivery behavior

`telegram_recipients` has unique numeric user/private-chat IDs, source memberships, interaction timestamps, recovery timestamp, eligibility, blocked/opt-out flags, and last delivery outcome. Historical discovery never creates financial users, balances or orders.

- Existing and future registered users with a Telegram ID are eligible for announcement attempts with source `supabase`, without requiring previous successful delivery. Blocked and opted-out recipients remain excluded.
- Private bot interactions register source `bot`. Signed Mini App init data registers source `miniapp` only when `allows_write_to_pm` is true.
- Verified recovery and legacy imports add sources `mtproto` and `legacy`. Imports merge sources and dates, preserving opt-outs and blocked flags. Only explicit `/subscribe` clears an opt-out. A new direct private interaction can clear an outdated blocked flag.
- Eligibility allows a delivery attempt; it does not guarantee Telegram will accept the message. Telegram-reported blocked or unreachable recipients are excluded from future announcements. Historical-only imports still require verified messaging evidence.
- Unsubscribing affects announcements only. The existing order-notification worker and payment handlers remain independent.

Tables and RPCs are restricted to the service role. Browser clients cannot query the registry. Dashboard requests require the existing administrator session, current database admin membership, and a Telegram identity included in `ADMIN_TELEGRAM_IDS`. The identity comes from the administrator's existing `public.users.telegram_user_id`, or, for email-only administrators, an explicit server-only `ADMIN_TELEGRAM_LINKS_JSON` mapping such as `{"ADMIN_USER_UUID":123456789}`. Use the UUID of the existing administrator in `public.admin_users`; the Telegram ID must also be allowlisted. This binding does not change financial accounts or grant administrator membership.

Draft revisions are persisted. A successful exact Telegram preview marks only that revision as previewed. Confirmation locks the draft and snapshots unique eligible recipients transactionally. Repeated confirmation is idempotent. Editing invalidates the preview. Only the initiating administrator can edit or control their campaign, from either interface.

The worker permits one in-flight announcement globally, with a database-backed throttle capped at 20/s and at least one second between announcement attempts to the same chat. This deliberately conservative implementation may deliver substantially slower than 20/s because it waits for each Telegram response. Payment activity and active order notifications take priority; the bot does not await the broadcast loop.

Telegram 429 responses defer the global queue using `retry_after`. Known pre-connection failures retry with bounded backoff, at most five attempts. Blocks disable future announcements. HTTP 5xx, timeouts, connection resets and expired worker claims are **uncertain**, not automatically retried, because Telegram may have accepted them. There is no claim of exactly-once delivery across network failures. Uncertain deliveries require operator review and never silently re-enter the queue. A shutdown drains the current send; an abrupt restart preserves pending work and classifies expired claims after 60 seconds.

Pause/cancel prevents new work; an already transmitted message cannot be recalled. Final summaries are sent to the initiating admin, with persisted status; an interrupted summary is uncertain rather than resent blindly. Status commands and the dashboard remain the authoritative report if a summary cannot be delivered.

## Deploy the database first

Apply all previously unapplied migrations in filename order using your established Supabase migration workflow. The new migration is:

`supabase/migrations/20261208000000_telegram_broadcasts.sql`

If using the SQL Editor, execute the **entire file once**, preferably inside `BEGIN;` / `COMMIT;`, and record its version in your normal deployment tracking. Do not rerun it after success. If using a configured direct PostgreSQL connection, the equivalent is:

```bash
cd /home/ubuntu/house-of-stars
# DATABASE_URL must already refer to the intended database; never commit it.
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 --single-transaction \
  -f supabase/migrations/20261208000000_telegram_broadcasts.sql
```

Do not use `supabase db reset` against production. The migration adds tables, functions and a user-registration trigger; it does not delete existing data.

For installations that already applied the initial broadcast migration, apply only
`supabase/migrations/20261208010000_broadcast_existing_users.sql` for the audience rule update.
It enables existing registered users and future account registrations without clearing blocks or opt-outs.
Refresh the dashboard afterward; this database-only update requires no Vercel redeploy or VPS restart.
Previously confirmed campaigns keep their original recipient snapshot; create a new announcement to use the expanded audience.

## VPS deployment

Use the existing service and its current user/environment arrangement. Node must support `process.loadEnvFile` (the project currently runs on modern Node; Node 24 was used for local validation). Do not run `pnpm dev`, `tsx src/index.ts`, or another `node dist/index.js` alongside systemd.

After the changes have been committed and published to your deployment branch:

```bash
cd /home/ubuntu/house-of-stars
git status --short
git rev-parse HEAD > /home/ubuntu/house-of-stars-previous-release.txt
git pull --ff-only
pnpm install --frozen-lockfile
pnpm --filter @house-of-stars/bot... build
```

Edit the existing environment file in place with `nano /home/ubuntu/house-of-stars/.env`; do not replace it from `.env.example`. Add/update only:

```dotenv
ADMIN_TELEGRAM_IDS=YOUR_NUMERIC_TELEGRAM_ID
TELEGRAM_EXPECTED_BOT_ID=7337984260
BROADCAST_RATE_PER_SECOND=20
```

Retain the existing token, Supabase credentials, `MINIAPP_URL=https://houseofstars.tech`, and `BOT_PORT=3002`. Set the file permissions for the existing service account (typically `chmod 600 .env` when the service runs as its owner). If the unit uses a separate environment file, update that same file. Never print its contents in logs.

```bash
node --env-file=.env scripts/telegram-diagnostics.mjs
node --env-file=.env scripts/broadcast-inspect.mjs
sudo systemctl restart house-of-stars-bot
sudo systemctl status house-of-stars-bot --no-pager
curl --fail http://127.0.0.1:3002/health
sudo journalctl -u house-of-stars-bot -n 100 --no-pager
```

Preserve the existing systemd architecture. Recommended unit settings are `Restart=on-failure`, `RestartSec=5`, and `TimeoutStopSec=45` or greater. Check existing values with `systemctl show house-of-stars-bot -p Restart -p RestartUSec -p TimeoutStopUSec`. A persistent identity/webhook/polling conflict deliberately leaves health degraded and stops retrying that conflict; investigate rather than starting another poller or deleting pending updates.

The startup check refuses a configured webhook. If a webhook is discovered on the actual VPS token, first identify its owner and deliberately migrate that deployment; the code never automatically deletes it. Preserve the Open app button; startup only creates one if Telegram reports the default menu.

Deploy the admin and Mini App builds through their existing hosting workflow. The **admin server** needs `ADMIN_TELEGRAM_IDS`, `TELEGRAM_BOT_TOKEN`, and its existing admin/Supabase secrets. Email-only administrators also need `ADMIN_TELEGRAM_LINKS_JSON` as described above. The **Mini App server** uses its existing secrets. MTProto credentials are never needed on either web deployment.

Smoke-test privately: `/start`, `/broadcast_stats`, `/broadcast`; compose an announcement, preview it, then **cancel it**. Test `/unsubscribe` and `/subscribe` with your own account. Do not confirm a real campaign as a deployment test. An unauthorized account and group chat must not access management. The Open app menu should remain unchanged.

## Administrator workflow

Commands: `/broadcast`, `/broadcast_status [uuid]`, `/broadcast_stats`, `/broadcast_history`, `/broadcast_cancel [uuid]`, `/broadcast_pause [uuid]`, `/broadcast_resume [uuid]`.

Send one text message, photo, video, GIF or document. Formatting, entities, captions and reusable Telegram file IDs are retained. Albums and other unsupported message types are rejected explicitly. Optional URL buttons can be entered one per line as `Label | https://example.com`; `OPEN` adds the House of Stars button and `NONE` omits buttons. The dashboard supports multiple buttons on the same row. Only HTTPS URL buttons are accepted.

Preview and test go exclusively to the authenticated admin's private chat. The preview shows total/eligible recipients, source counts, overlap, exclusions, opt-outs and an estimated minimum duration. Confirm is a separate action. Eligibility is rechecked before each actual send.

The dashboard is at `/broadcasts`, linked from the orders dashboard. It includes file attachments, formatting controls, button configuration, exact previews sent to your Telegram, confirmation, auto-refreshing progress, pause/cancel, history and paginated delivery reports. Choosing an attachment sends it to your own Telegram to obtain its reusable file ID. Browser uploads are bounded at 20 MB (10 MB for photos); hosting platforms may impose smaller request limits, so use bot composition for larger files. No tokens or MTProto secrets are exposed to the browser.

## Bounded MTProto proof and recovery

Run as the VPS service owner, with a private working directory. Obtain your own Telegram API ID/hash through Telegram's application-registration process. Add `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, and `TELEGRAM_RECOVERY_SESSION=/home/ubuntu/house-of-stars/.recovery/bot` to the protected server environment. Do not upload session files or put secrets into shell command arguments.

```bash
cd /home/ubuntu/house-of-stars
umask 077
mkdir -p .recovery
chmod 700 .recovery
python3 -m venv .recovery/venv
.recovery/venv/bin/python -m pip install -r scripts/recovery/requirements.txt
```

Supply `.recovery/known-messages.json` containing 2–20 **independently known bot-account MTProto message IDs**, their expected private human user IDs, and exact UTC dates. Include at least two different private conversations and a message older than the database integration date. Do not copy the user's own account message IDs or assume Bot API IDs are interchangeable. Example shape (replace these illustrative numbers with real evidence):

```json
[
  { "message_id": 100, "user_id": 123456, "date": "2023-01-05" },
  { "message_id": 900, "user_id": 789012, "date": "2025-02-10" }
]
```

The utility does not discover these boundary IDs by unbounded probing. If legitimate records cannot supply them, recovery remains unverified; do not invent boundaries. Historical exports or old application logs may contain bot-account references, but verify their semantics with the probe.

The Node launcher below loads the existing `.env` without requiring shell sourcing or displaying secrets:

```bash
node --env-file=.env scripts/run-recovery.mjs probe \
  --evidence .recovery/known-messages.json \
  --historical-before 2026-09-05 --proof .recovery/proof.json
```

Use the actual integration date if it differs. Probe only authenticates, checks identity, and reads those known messages. It writes a private proof artifact and **does not import recipients**. It must match private peers and dates and demonstrate cross-conversation IDs before reporting success. Failure or missing messages is not evidence of complete history loss; it means these references could not establish feasibility.

Only after a successful probe:

```bash
node --env-file=.env scripts/run-recovery.mjs recover \
  --proof .recovery/proof.json --checkpoint .recovery/progress.sqlite \
  --batch-size 50 --delay 2 --max-batches 20
```

Repeat the identical command to resume. Every run revalidates the proof against the authenticated bot. Batches only cover the inclusive min/max verified message interval, honor FloodWait, and commit checkpoints after idempotent imports. The tool uses a single recovery process; do not run simultaneous jobs against the same session/checkpoint. SQLite checkpoints retain only recipient IDs and first/last dates. Message contents are discarded. No test messages are sent to recovered users.

Even `interval_complete: true` means only the selected interval was scanned. Deleted/inaccessible messages, messages outside those boundaries and users without retained messages remain missing. Never describe this as complete historical coverage.

## Legacy subscriber import

Inventory legitimate old subscriber databases, exports, backups and bot application records on the VPS separately. Do not scrape Telegram directories or arbitrary users. Save one verified record per line in a protected JSONL file:

```json
{
  "telegram_user_id": 123456,
  "private_chat_id": 123456,
  "is_bot": false,
  "messaging_permission_verified": true,
  "last_interaction_at": "2023-01-05T12:00:00Z",
  "opted_out": false,
  "evidence": "old-subscriber-export:row-12"
}
```

An unverified permission field imports the record as ineligible. Existing opt-outs are preserved even when an imported row says false. Imported true opt-outs are honored.

```bash
node --env-file=.env scripts/run-recovery.mjs import --input .recovery/legacy.jsonl
node --env-file=.env scripts/run-recovery.mjs import --input .recovery/legacy.jsonl --apply
```

The first command validates without writing. Repeating `--apply` is safe for deduplication; interrupted imports can be replayed. Keep the original export as provenance outside the repository. Never import guessed IDs.

## Monitoring and rollback

```bash
sudo journalctl -u house-of-stars-bot -f --grep='broadcast_|telegram_'
node --env-file=.env scripts/broadcast-inspect.mjs
```

SQL Editor queries:

```sql
select public.telegram_recipient_stats();
select id, status, created_at, started_at, finished_at, summary_status
from public.telegram_broadcasts order by created_at desc limit 30;
-- Replace with a real campaign UUID:
select public.telegram_broadcast_report('00000000-0000-0000-0000-000000000000');
```

To stop announcements immediately, pause them through the bot/dashboard. For an operator-wide pause, run this in the SQL Editor (active network requests may finish):

```sql
update public.telegram_broadcasts set status='paused'
where status in ('queued','running');
```

For code rollback, first pause campaigns, then use the recorded release commit. Do not roll back or drop the new tables; preserving them retains opt-outs, queued work and delivery history.

```bash
cd /home/ubuntu/house-of-stars
sudo systemctl stop house-of-stars-bot
git switch --detach "$(cat /home/ubuntu/house-of-stars-previous-release.txt)"
pnpm install --frozen-lockfile
pnpm --filter @house-of-stars/bot... build
sudo systemctl start house-of-stars-bot
curl --fail http://127.0.0.1:3002/health
```

Restore web deployments through their existing rollback controls. Do not overwrite `.env`. An older bot may include the original command-routing bug; retain the small non-payment `next()` fix in any emergency rollback release if command access is needed. When upgrading again, explicitly review paused campaigns and uncertain deliveries before resuming.

## Verification

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
pnpm db:test
pnpm build
.recovery/venv/bin/python -m unittest discover -s scripts/recovery -p 'test_*.py'
```

Tests use mocked Telegram calls and ephemeral PostgreSQL. They do not send actual broadcasts. Live MTProto recovery and post-deployment VPS command behavior remain separate acceptance checks, as described above.
