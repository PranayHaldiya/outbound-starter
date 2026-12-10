"""Reads X Chat messages for the outbound engine. It can decrypt and nothing else.

Runs as its own system user with no network, behind a local socket only the engine's user can open. Each
saved key is the 32-byte identity half of an X Chat key: it opens conversation keys and cannot sign, so
this process can't send. A key that could sign is refused at start.

One request per connection, as one JSON line:
  {"account": "me-x", "me": "<X user id>", "events": [b64...], "key_events": [b64...],
   "public_keys": {"<user id>": [record...]}}
The answer is one JSON line, with one entry per event, in order:
  {"ok": true, "readable": true, "events": [{"kind": "text", "text": "...", "at_ms": 1, "sender": "..."}]}
kind: text (decrypted), attachment (decrypted, no text), accept (they accepted the request),
read (read receipt), key (key change), plain (an unencrypted DM: its text is in the legacy DM API),
sealed (encrypted and not readable with the keys here), other.
"""

import json
import os
import socket
import sys
from pathlib import Path

from chat_xdk import Chat, DecryptEventsParams, ImportKeysParams, SetIdentityParams

MAX_REQUEST = 8 * 1024 * 1024
MAX_EVENTS = 500
IDLE_SECONDS = 600
KEY_BYTES = 32
ACCOUNTS_FILE = Path(os.environ.get("XCHAT_ACCOUNTS", "/etc/outbound-xchat/accounts.json"))
CREDENTIALS = Path(os.environ.get("CREDENTIALS_DIRECTORY", "/nonexistent"))


def load_keys():
    """The saved keys, by engine sender id. A key that can sign stops the service."""
    accounts = json.loads(ACCOUNTS_FILE.read_text())
    keys = {}
    for sender, account in accounts.items():
        path = CREDENTIALS / account["credential"]
        if not path.exists():
            print(f"{sender}: no saved key, events are classified only", flush=True)
            continue
        key = path.read_bytes()
        if len(key) != KEY_BYTES:
            sys.exit(f"{sender}: refusing a key of {len(key)} bytes; only a 32-byte decrypt key is allowed")
        chat = Chat()
        chat.import_keys(ImportKeysParams(key, signing_key_version=account["key_version"]))
        if chat.is_unlocked() or not chat.has_identity_key():
            sys.exit(f"{sender}: refusing a key that can sign or can't decrypt")
        keys[sender] = {"key": key, "user_id": account["user_id"], "version": account["key_version"]}
        print(f"{sender}: decrypt-only key loaded", flush=True)
    return accounts, keys


def open_chat(entry, request):
    chat = Chat()
    if entry:
        chat.import_keys(ImportKeysParams(entry["key"], signing_key_version=entry["version"]))
        chat.set_identity(SetIdentityParams(entry["user_id"], entry["version"]))
        chat.set_cache_keys(True)
    records = request.get("public_keys") or {}
    if records:
        chat.add_public_keys(
            {
                user: [{**r, "identity_public_key": r.get("identity_public_key") or r["public_key"]} for r in rows]
                for user, rows in records.items()
            }
        )
    return chat


def from_event(event):
    kind = event.get("type")
    base = {"at_ms": event.get("created_at_msec"), "sender": event.get("sender_id")}
    if kind == "ReadReceipt":
        return {"kind": "read", **base}
    if kind == "KeyChange":
        return {"kind": "key", **base}
    if kind != "Message":
        return {"kind": "other", "type": kind, **base}
    content = event.get("content") or {}
    if content.get("text"):
        return {"kind": "text", "text": content["text"], **base}
    if content.get("content_type") == "Text" and content.get("attachments"):
        return {"kind": "attachment", **base}
    if content.get("content_type") == "Unknown" and not event.get("should_notify"):
        return {"kind": "accept", **base}
    return {"kind": "other", "type": content.get("content_type"), **base}


def from_error(message):
    if "carries no signature" in message:
        return {"kind": "plain"}
    if "ReadReceipt" in message:
        return {"kind": "read"}
    if "KeyChange" in message:
        return {"kind": "key"}
    if any(m in message for m in ("no matching key found", "Decryption failed", "Message signature could not be verified")):
        return {"kind": "sealed"}
    return {"kind": "other", "error": message[:160]}


def answer(request, accounts, keys):
    sender = request.get("account")
    if sender not in accounts:
        return {"ok": False, "error": "unknown account"}
    if request.get("me") != accounts[sender]["user_id"]:
        return {"ok": False, "error": "that account belongs to another X user"}
    events = request.get("events") or []
    key_events = request.get("key_events") or []
    if len(events) + len(key_events) > MAX_EVENTS:
        return {"ok": False, "error": "too many events"}
    entry = keys.get(sender)
    chat = open_chat(entry, request)
    raw = [*key_events, *events]
    result = chat.decrypt_events(DecryptEventsParams(raw))
    by_raw = {e["original_b64"]: from_event(e["event"]) for e in result["events"]}
    errors = {int(i): str(m) for i, m in (result.get("errors") or {}).items()}
    out = []
    for i, b64 in enumerate(events, start=len(key_events)):
        if i in errors:
            out.append(from_error(errors[i]))
        else:
            out.append(by_raw.get(b64, {"kind": "other"}))
    return {"ok": True, "readable": entry is not None, "events": out}


def serve(listener, accounts, keys):
    listener.settimeout(IDLE_SECONDS)
    while True:
        try:
            conn, _ = listener.accept()
        except (TimeoutError, socket.timeout):
            return
        with conn:
            conn.settimeout(20)
            try:
                data = bytearray()
                while not data.endswith(b"\n") and len(data) <= MAX_REQUEST:
                    chunk = conn.recv(65536)
                    if not chunk:
                        break
                    data += chunk
                if len(data) > MAX_REQUEST:
                    reply = {"ok": False, "error": "request too large"}
                else:
                    reply = answer(json.loads(data), accounts, keys)
            except Exception as error:  # the socket must outlive one bad request
                reply = {"ok": False, "error": f"{type(error).__name__}: {str(error)[:200]}"}
            try:
                conn.sendall(json.dumps(reply).encode() + b"\n")
            except OSError:
                pass


def main():
    accounts, keys = load_keys()
    if os.environ.get("LISTEN_FDS") != "1":
        sys.exit("start this through its systemd socket")
    serve(socket.socket(fileno=3), accounts, keys)


if __name__ == "__main__":
    main()
