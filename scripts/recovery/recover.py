"""Bounded, read-only Telegram history discovery. No Bot API polling or sends.

Only IDs, timestamps and provenance are persisted, never message text/media.
The recovery/import subcommands write to the recipient registry, not users.
"""
import argparse
import asyncio
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import sys
from datetime import datetime, timezone
from urllib.request import Request, urlopen
from urllib.error import HTTPError


def private_file(path, value):
    path = Path(path)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    temp = path.with_suffix(path.suffix + ".tmp")
    temp.write_text(json.dumps(value, indent=2), encoding="utf-8")
    os.chmod(temp, 0o600)
    temp.replace(path)


def positive_id(value):
    if isinstance(value, bool) or not str(value).isdigit() or not 0 < int(value) < 2**52:
        raise ValueError("Invalid private user ID")
    return int(value)


def register(user_id, source, timestamp=None, eligible=True, opted_out=None):
    url = os.environ["SUPABASE_URL"].rstrip("/") + "/rest/v1/rpc/register_telegram_recipient"
    key = os.environ["SUPABASE_SERVICE_ROLE_KEY"]
    body = json.dumps(dict(p_user_id=positive_id(user_id), p_source=source,
                           p_eligible=eligible, p_interaction_at=timestamp,
                           p_opt_out=opted_out)).encode()
    request = Request(url, data=body, headers={"apikey": key, "Authorization": "Bearer " + key,
                                              "Content-Type": "application/json"})
    # Registration is idempotent. An interrupted batch can safely replay it.
    try:
        with urlopen(request, timeout=30) as response:
            response.read()
    except HTTPError as error:
        raise RuntimeError("Recipient registration failed: HTTP " + str(error.code)) from None


def private_peers(result, bot_id):
    from telethon.tl import types
    users = {u.id: u for u in result.users if isinstance(u, types.User)}
    found = []
    for m in result.messages:
        if not isinstance(m, types.Message) or not isinstance(m.peer_id, types.PeerUser):
            continue
        sender = m.from_id.user_id if isinstance(m.from_id, types.PeerUser) else None
        peer = m.peer_id.user_id
        if peer == bot_id:
            peer = sender
        user = users.get(peer)
        if not user or peer == bot_id or user.bot or user.deleted:
            continue
        if sender not in (None, peer, bot_id):
            continue
        # A private peer in this authenticated bot's returned message is the
        # evidence. Never recover all users in the entities vector indiscriminately.
        found.append({"message_id": m.id, "user_id": peer, "date": m.date.isoformat()})
    return found


async def get_messages(client, ids):
    from telethon import errors, functions, types
    for attempt in range(6):
        try:
            return await client(functions.messages.GetMessagesRequest(
                id=[types.InputMessageID(i) for i in ids]))
        except errors.FloodWaitError as error:
            print(json.dumps({"event": "flood_wait", "seconds": error.seconds}))
            await asyncio.sleep(error.seconds + 1)
        except (OSError, asyncio.TimeoutError):
            if attempt == 5:
                raise
            await asyncio.sleep(min(60, 2**attempt))
    raise RuntimeError("Retry limit reached; resume later")


async def verify_evidence(client, bot_id, evidence, historical_before):
    if not isinstance(evidence, list) or not 2 <= len(evidence) <= 20:
        raise ValueError("Provide 2–20 known messages from at least two private conversations")
    ids = [positive_id(row["message_id"]) for row in evidence]
    if any(i > 2147483647 for i in ids) or len(set(ids)) != len(ids):
        raise ValueError("Use unique bot-account MTProto message IDs within int32 bounds")
    result = await get_messages(client, ids)
    peers = private_peers(result, bot_id)
    by_id = {row["message_id"]: row for row in peers}
    for expected in evidence:
        actual = by_id.get(int(expected["message_id"]))
        if not actual or actual["user_id"] != positive_id(expected["user_id"]):
            raise ValueError("Known message did not match its expected private peer; do not scan")
        if actual["date"][:10] != expected["date"]:
            raise ValueError("Known message date mismatch; do not scan")
    if len({row["user_id"] for row in peers}) < 2:
        raise ValueError("Cross-conversation message ID semantics not verified")
    if not any(row["date"][:10] < historical_before for row in peers):
        raise ValueError("No verified message predates the supplied database integration date")
    return min(ids), max(ids)


async def mtproto(args):
    from telethon import TelegramClient
    token = os.environ["TELEGRAM_BOT_TOKEN"]
    expected_id = positive_id(os.environ["TELEGRAM_EXPECTED_BOT_ID"])
    if int(token.split(":", 1)[0]) != expected_id:
        raise ValueError("Token does not match expected bot ID")
    session = Path(os.environ.get("TELEGRAM_RECOVERY_SESSION", ".recovery/bot"))
    session.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    os.chmod(session.parent, 0o700)
    client = TelegramClient(str(session), int(os.environ["TELEGRAM_API_ID"]),
                            os.environ["TELEGRAM_API_HASH"], receive_updates=False,
                            catch_up=False, flood_sleep_threshold=0, request_retries=0)
    client.session.save_entities = False
    try:
        await client.start(bot_token=token)
        me = await client.get_me()
        if not me.bot or me.id != expected_id:
            raise ValueError("Authenticated session is not the expected bot")
        print(json.dumps({"event": "identity_verified", "bot_id": me.id, "username": me.username}))
        if args.command == "probe":
            evidence = json.loads(Path(args.evidence).read_text(encoding="utf-8"))
            lower, upper = await verify_evidence(client, me.id, evidence, args.historical_before)
            proof = {"bot_id": me.id, "evidence": evidence, "historical_before": args.historical_before,
                     "lower": lower, "upper": upper, "verified_at": datetime.now(timezone.utc).isoformat(),
                     "coverage": "Only the verified inclusive interval; not complete bot history"}
            private_file(args.proof, proof)
            print(json.dumps({"event": "probe_passed", "known_messages": len(evidence), "lower": lower, "upper": upper}))
            return
        proof = json.loads(Path(args.proof).read_text(encoding="utf-8"))
        if proof["bot_id"] != me.id:
            raise ValueError("Proof belongs to a different bot")
        lower, upper = await verify_evidence(client, me.id, proof["evidence"], proof["historical_before"])
        if (lower, upper) != (proof["lower"], proof["upper"]):
            raise ValueError("Proof boundaries do not match known messages")
        if not 1 <= args.batch_size <= 100 or args.delay < 1 or not 1 <= args.max_batches <= 1000:
            raise ValueError("Use batches of 1–100 and at least one second between requests")
        fingerprint = hashlib.sha256(json.dumps(proof, sort_keys=True).encode()).hexdigest()
        checkpoint = Path(args.checkpoint)
        checkpoint.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with sqlite3.connect(checkpoint) as db:
            db.execute("create table if not exists progress (key text primary key, value text not null)")
            db.execute("create table if not exists recovered (user_id integer primary key, first_seen text, last_seen text)")
            old = db.execute("select value from progress where key='proof'").fetchone()
            if old and old[0] != fingerprint:
                raise ValueError("Checkpoint belongs to another proof; use a new checkpoint file")
            db.execute("insert or ignore into progress values ('proof',?)", (fingerprint,))
            row = db.execute("select value from progress where key='next'").fetchone()
            cursor = int(row[0]) if row else lower
            for _ in range(args.max_batches):
                if cursor > upper:
                    break
                end = min(upper + 1, cursor + args.batch_size)
                result = await get_messages(client, list(range(cursor, end)))
                peers = private_peers(result, me.id)
                for row in peers:
                    register(row["user_id"], "mtproto", row["date"])
                    db.execute("insert into recovered values (?,?,?) on conflict(user_id) do update set first_seen=min(first_seen,excluded.first_seen),last_seen=max(last_seen,excluded.last_seen)", (row["user_id"], row["date"], row["date"]))
                cursor = end
                db.execute("insert or replace into progress values ('next',?)", (str(cursor),))
                db.commit()
                print(json.dumps({"event": "checkpoint", "next": cursor, "unique_recovered": db.execute("select count(*) from recovered").fetchone()[0], "interval_complete": cursor > upper}))
                await asyncio.sleep(args.delay)
    finally:
        await client.disconnect()
        for path in session.parent.glob(session.name + "*"):
            if path.is_file():
                os.chmod(path, 0o600)


def import_legacy(args):
    count = 0
    for line in Path(args.input).read_text(encoding="utf-8").splitlines():
        row = json.loads(line)
        user_id = positive_id(row["telegram_user_id"])
        if positive_id(row["private_chat_id"]) != user_id or row.get("is_bot") is not False:
            raise ValueError("Only verified human private-chat records can be imported")
        if not isinstance(row.get("evidence"), str) or not row["evidence"].strip():
            raise ValueError("A legitimate legacy record reference is required")
        eligible = row.get("messaging_permission_verified") is True
        timestamp = row.get("last_interaction_at")
        if timestamp:
            datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
        if args.apply:
            register(user_id, "legacy", timestamp, eligible, True if row.get("opted_out") is True else None)
        count += 1
    print(json.dumps({"validated": count, "applied": args.apply, "deduplication": "registry primary key; opt-outs preserved"}))


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    probe = commands.add_parser("probe")
    probe.add_argument("--evidence", required=True)
    probe.add_argument("--historical-before", required=True, help="Database integration date YYYY-MM-DD")
    probe.add_argument("--proof", default=".recovery/proof.json")
    recover = commands.add_parser("recover")
    recover.add_argument("--proof", default=".recovery/proof.json")
    recover.add_argument("--checkpoint", default=".recovery/progress.sqlite")
    recover.add_argument("--batch-size", type=int, default=50)
    recover.add_argument("--delay", type=float, default=2)
    recover.add_argument("--max-batches", type=int, default=20)
    legacy = commands.add_parser("import")
    legacy.add_argument("--input", required=True)
    legacy.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    try:
        if args.command == "import":
            import_legacy(args)
        else:
            asyncio.run(mtproto(args))
    except KeyboardInterrupt:
        print("Interrupted; resume using the same proof and checkpoint.")
    except Exception as error:
        # Library exceptions may include authentication or request data.
        print(json.dumps({"event": "recovery_stopped", "error_type": type(error).__name__,
                          "reason": "Check required environment variables, known message IDs/peers/dates, proof boundaries, connectivity, and API permissions; no completeness claim made"}))
        sys.exit(1)


if __name__ == "__main__":
    main()
