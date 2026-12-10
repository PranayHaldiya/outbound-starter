"""Offline checks of send.py with throwaway keys: python xchat/test_send.py (needs requirements.txt)."""

import base64
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import send  # noqa: E402

send.serve_features()
send.switches["v1_send"] = True  # read once per account and kept for five minutes
from chat_xdk import (  # noqa: E402
    Chat,
    ConversationKeyChangeParams,
    DecryptEventsParams,
    EncryptMessageParams,
    ImportKeysParams,
    SetIdentityParams,
)

ME, LEAD, OTHER = "111", "222", "333"


def field(number, value):
    data = value.encode()
    return b"\x0b" + number.to_bytes(2, "big") + len(data).to_bytes(4, "big") + data


def delivered(event_b64, sequence):
    return base64.b64encode(field(1, sequence) + base64.b64decode(event_b64)).decode()


def delivered_action(action, sender, conversation, sequence):
    signed = action["message_event_signature"]
    signature = (
        field(1, signed["signature"])
        + field(2, signed["public_key_version"])
        + field(3, signed["signature_version"])
        + b"\x00"
    )
    event = (
        field(1, sequence)
        + field(2, action["message_id"])
        + field(3, sender)
        + field(4, conversation)
        + b"\x0c\x00\x07"
        + base64.b64decode(action["encoded_message_event_detail"])
        + b"\x0c\x00\x09"
        + signature
        + b"\x00"
    )
    return base64.b64encode(event).decode()


class Party:
    def __init__(self, user, version="1764238717263"):
        self.user, self.version = user, version
        self.chat = Chat()
        public = self.chat.generate_keypairs().public_key
        self.blob = bytes(self.chat.export_keys())
        self.chat.set_identity(SetIdentityParams(user, version))
        self.record = {
            "identity_public_key_signature": public.identity_public_key_signature,
            "public_key": public.public_key,
            "public_key_version": version,
            "signing_public_key": public.signing_public_key,
            "user_id": user,
        }


class SendTest(unittest.TestCase):
    def setUp(self):
        self.me, self.lead = Party(ME), Party(LEAD)
        # As X does: the lead accepts, which makes the conversation's key, then writes.
        change = self.lead.chat.prepare_conversation_key_change(
            ConversationKeyChangeParams(
                [
                    {
                        "identity_public_key": p.record["public_key"],
                        "public_key_version": p.version,
                        "user_id": p.user,
                    }
                    for p in (self.me, self.lead)
                ]
            )
        )
        self.key = (bytes(change["conversation_key"]), change["conversation_key_version"])
        self.key_event = delivered_action(change["action_signatures"][0], LEAD, "111:222", "2100000000000000000")
        self.keys = {"me-x": {"key": self.me.blob, "user_id": ME, "version": self.me.version}}
        self.accounts = {"me-x": {"user_id": ME}, "other-x": {"user_id": OTHER}}
        self.state = tempfile.TemporaryDirectory()
        self.addCleanup(self.state.cleanup)
        send.STATE = Path(self.state.name)

    def written_by(self, party, text="sounds good, how does it work?"):
        payload = party.chat.encrypt_message(
            EncryptMessageParams("111:222", text, conversation_key=self.key[0], conversation_key_version=self.key[1])
        )
        return delivered(payload.event_b64, "2100000000000000001")

    def ask(self, **change):
        request = {
            "account": "me-x",
            "events": [self.written_by(self.lead)],
            "key_events": [self.key_event],
            "me": ME,
            "public_keys": {ME: [self.me.record], LEAD: [self.lead.record]},
            "text": "it's one MCP server, want a 2 min look? 🙂",
            "to": LEAD,
            "v1": True,
            **change,
        }
        return send.answer(json.dumps(request).encode(), self.accounts, self.keys)

    def open(self, reply):
        """What the lead's own app makes of it."""
        lead = Chat()
        lead.import_keys(ImportKeysParams(self.lead.blob, signing_key_version=self.lead.version))
        lead.set_identity(SetIdentityParams(LEAD, self.lead.version))
        lead.add_public_keys(
            {p.user: [{**p.record, "identity_public_key": p.record["public_key"]}] for p in (self.me, self.lead)}
        )
        wrapped = base64.b64encode(
            field(1, "2100000000000000002")
            + field(2, reply["message_id"])
            + field(3, ME)
            + field(4, "111:222")
            + b"\x0c\x00\x07\x0c\x00\x01"
            + base64.b64decode(reply["event"])
            + b"\x00\x0c\x00\x09"
            + base64.b64decode(reply["signature"])
            + b"\x00"
        ).decode()
        return lead.decrypt_events(DecryptEventsParams([self.key_event, wrapped]))

    def test_the_lead_reads_the_answer_and_its_signature_verifies(self):
        reply = self.ask()
        self.assertTrue(reply["ok"], reply)
        self.assertTrue(reply["v1"])
        result = self.open(reply)
        self.assertFalse(result["errors"], result["errors"])
        message = result["events"][-1]["event"]
        self.assertEqual(message["content"]["text"], "it's one MCP server, want a 2 min look? 🙂")
        self.assertEqual(message["sender_id"], ME)

    def test_the_older_format_reads_too(self):
        send.V1_WAIT_SECONDS, wait = 0, send.V1_WAIT_SECONDS
        self.addCleanup(setattr, send, "V1_WAIT_SECONDS", wait)
        reply = self.ask(v1=False)
        self.assertEqual(self.open(reply)["events"][-1]["event"]["sender_id"], ME)

    def test_refuses_someone_who_has_not_written(self):
        self.assertEqual(self.ask(events=[])["code"], "not_an_answer")
        self.assertEqual(self.ask(events=[self.written_by(self.me)])["code"], "not_an_answer")

    def test_refuses_a_message_from_them_that_does_not_verify(self):
        stranger = Party(LEAD)
        reply = self.ask(events=[self.written_by(stranger)])
        self.assertEqual(reply["code"], "not_an_answer")

    def test_refuses_a_conversation_without_its_key(self):
        self.assertIn(self.ask(key_events=[])["code"], ("no_key", "not_an_answer"))

    def test_refuses_when_either_key_was_reset(self):
        newer = {**self.lead.record, "public_key_version": "9999999999999"}
        reply = self.ask(public_keys={ME: [self.me.record], LEAD: [self.lead.record, newer]})
        self.assertEqual(reply["code"], "their_key_changed")
        mine = {**self.me.record, "public_key_version": "9999999999999"}
        reply = self.ask(public_keys={ME: [self.me.record, mine], LEAD: [self.lead.record]})
        self.assertEqual(reply["code"], "key_replaced")

    def test_refuses_other_accounts_groups_and_bad_texts(self):
        self.assertEqual(self.ask(account="other-x", me=OTHER)["code"], "no_sending_key")
        self.assertEqual(self.ask(account="nobody")["code"], "bad_request")
        for change in ({"me": OTHER}, {"to": "g123"}, {"to": ME}, {"text": " "}, {"text": "x" * 2001}, {"to": None}):
            self.assertEqual(self.ask(**change)["code"], "bad_request", change)
        self.assertEqual(self.ask(to=OTHER)["code"], "no_public_key")

    def test_stops_at_the_daily_limit(self):
        for _ in range(send.DAILY_LIMIT):
            self.assertTrue(self.ask()["ok"])
        self.assertEqual(self.ask()["code"], "daily_limit")

    def test_takes_only_a_whole_key(self):
        with tempfile.TemporaryDirectory() as folder:
            os.chmod(folder, 0o700)
            Path(folder, "accounts.json").write_text(
                json.dumps({"me-x": {"key_version": self.me.version, "user_id": ME}})
            )
            send.ACCOUNTS_FILE, send.CREDENTIALS = Path(folder, "accounts.json"), Path(folder)
            Path(folder, "xchat-send-me-x").write_bytes(self.me.blob[:32])
            with self.assertRaises(SystemExit):
                send.load_keys()
            Path(folder, "xchat-send-me-x").write_bytes(self.me.blob)
            self.assertIn("me-x", send.load_keys()[1])


if __name__ == "__main__":
    unittest.main()
