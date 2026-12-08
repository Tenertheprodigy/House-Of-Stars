import asyncio
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch, AsyncMock
import recover


class RecoveryTests(unittest.TestCase):
    def test_extracts_only_the_private_peer_not_unrelated_entities(self):
        try:
            from telethon.tl import types
        except ImportError:
            self.skipTest("Install pinned recovery requirements for MTProto type tests")
        from datetime import datetime, timezone
        now = datetime.now(timezone.utc)
        messages = [types.Message(id=1, peer_id=types.PeerUser(999), from_id=types.PeerUser(123), date=now, message="discarded"),
                    types.Message(id=2, peer_id=types.PeerUser(456), from_id=types.PeerUser(999), date=now, message="discarded"),
                    types.Message(id=3, peer_id=types.PeerChat(777), from_id=types.PeerUser(789), date=now, message="group"),
                    types.Message(id=4, peer_id=types.PeerUser(555), from_id=types.PeerUser(999), date=now, message="bot")]
        users = [types.User(id=123), types.User(id=456), types.User(id=789), types.User(id=555,bot=True)]
        rows = recover.private_peers(SimpleNamespace(messages=messages,users=users),999)
        self.assertEqual([r["user_id"] for r in rows],[123,456])
        self.assertTrue(all(set(r)=={"message_id","user_id","date"} for r in rows))

    def test_private_ids_only(self):
        for bad in [-100123, 0, "@someone", True, 2**53]:
            with self.assertRaises(ValueError):
                recover.positive_id(bad)

    def test_legacy_dry_run_and_preserved_opt_out(self):
        row = dict(telegram_user_id=123, private_chat_id=123, is_bot=False,
                   evidence="old-subscriber-db:row-12", messaging_permission_verified=True,
                   opted_out=True)
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "legacy.jsonl"
            path.write_text(json.dumps(row), encoding="utf-8")
            args = SimpleNamespace(input=str(path), apply=False)
            with patch.object(recover, "register") as register:
                recover.import_legacy(args)
                register.assert_not_called()
                args.apply = True
                recover.import_legacy(args)
                register.assert_called_once_with(123, "legacy", None, True, True)

    def test_reject_unproven_import(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "legacy.jsonl"
            path.write_text(json.dumps(dict(telegram_user_id=123, private_chat_id=123, is_bot=False)))
            with self.assertRaises(ValueError):
                recover.import_legacy(SimpleNamespace(input=str(path), apply=False))

    def test_probe_verifies_peers_dates_and_cross_chat_ids(self):
        evidence = [{"message_id": 10, "user_id": 123, "date": "2020-01-01"},
                    {"message_id": 100, "user_id": 456, "date": "2024-01-01"}]
        peers = [{**row, "date": row["date"] + "T00:00:00+00:00"} for row in evidence]
        with patch.object(recover, "get_messages", new=AsyncMock()), patch.object(recover, "private_peers", return_value=peers):
            self.assertEqual(asyncio.run(recover.verify_evidence(None, 999, evidence, "2025-01-01")), (10, 100))
            bad = [{**evidence[0], "user_id": 777}, evidence[1]]
            with self.assertRaises(ValueError):
                asyncio.run(recover.verify_evidence(None, 999, bad, "2025-01-01"))
            with self.assertRaises(ValueError):
                asyncio.run(recover.verify_evidence(None, 999, evidence, "2019-01-01"))


if __name__ == "__main__":
    unittest.main()
