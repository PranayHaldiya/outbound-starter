"""Signs approved X Chat answers for the outbound engine. Separate from the reader, which can't sign.

Runs as its own system user with no network, behind a local socket only the engine's user can open. It
holds the whole 64-byte X Chat key of a person who entered their PIN for sending, and returns the sealed,
signed message; the engine posts it through X's API with that person's own sign-in. What it refuses:
  - a person who hasn't written in that conversation (it only answers; their message must verify)
  - a conversation with no verified key, or one made for an older key than either side has now
  - another account's user id, a group, a long or empty text, more than DAILY_LIMIT answers a day

One request per connection, as one JSON line:
  {"account": "me-x", "me": "<X user id>", "to": "<X user id>", "text": "...", "v1": true,
   "events": [b64...], "key_events": [b64...], "public_keys": {"<user id>": [record...]}}
The answer is one JSON line:
  {"ok": true, "message_id": "...", "event": "<b64>", "signature": "<b64>", "xdk_version": "...", "v1": true}
  {"ok": false, "code": "no_key", "error": "..."}
Each answer is one log line: the account, the person's id and the message id, never the text.
"""

import http.server
import json
import os
import socket
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

MAX_REQUEST = 8 * 1024 * 1024
MAX_EVENTS = 500
MAX_TEXT = 2000
DAILY_LIMIT = 30
IDLE_SECONDS = 600
KEY_BYTES = 64
V1_SIGNATURE = 10
V1_WAIT_SECONDS = 3
ACCOUNTS_FILE = Path(os.environ.get("XCHAT_ACCOUNTS", "/etc/outbound-xchat/accounts.json"))
CREDENTIALS = Path(os.environ.get("CREDENTIALS_DIRECTORY", "/nonexistent"))
STATE = Path(os.environ.get("STATE_DIRECTORY", "/nonexistent"))

switches = {"v1_send": False}


class Features(http.server.BaseHTTPRequestHandler):
    """The kit asks X which message format to send. With no network, it asks here; the engine looked it up."""

    def do_GET(self):
        body = json.dumps({"features": switches}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


class Refused(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def serve_features():
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Features)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    os.environ["CHAT_XDK_API_BASE_URL"] = f"http://127.0.0.1:{server.server_port}"


def load_keys():
    """The saved keys, by engine sender id. Only a key that can both read and sign is taken."""
    from chat_xdk import Chat, ImportKeysParams

    accounts = json.loads(ACCOUNTS_FILE.read_text())
    keys = {}
    for sender, account in accounts.items():
        path = CREDENTIALS / f"xchat-send-{sender}"
        if not path.exists():
            continue
        key = path.read_bytes()
        if len(key) != KEY_BYTES:
            sys.exit(f"{sender}: refusing a key of {len(key)} bytes; a sending key is {KEY_BYTES}")
        chat = Chat()
        chat.import_keys(ImportKeysParams(key, signing_key_version=account["key_version"]))
        if not (chat.is_unlocked() and chat.has_identity_key()):
            sys.exit(f"{sender}: refusing a key that can't read and sign")
        keys[sender] = {"key": key, "user_id": account["user_id"], "version": account["key_version"]}
        print(f"{sender}: sending key loaded", flush=True)
    return accounts, keys


def newest(records):
    return max(records or [], key=lambda r: int(r["public_key_version"]), default=None)


def spend(sender):
    """Counts today's answers, on disk so a restart doesn't reset it. Counted before the text is sealed."""
    path = STATE / f"sent-{sender}.json"
    today = datetime.now(timezone.utc).date().isoformat()
    count = 0
    if path.exists():
        saved = json.loads(path.read_text())
        count = saved["count"] if saved.get("day") == today else 0
    if count >= DAILY_LIMIT:
        raise Refused("daily_limit", f"{count} answers already sealed today")
    fresh = path.with_suffix(".new")
    fresh.write_text(json.dumps({"day": today, "count": count + 1}))
    fresh.replace(path)


def check(request, accounts, keys):
    sender, to, text = request.get("account"), request.get("to"), request.get("text")
    if sender not in accounts:
        raise Refused("bad_request", "unknown account")
    if request.get("me") != accounts[sender]["user_id"]:
        raise Refused("bad_request", "that account belongs to another X user")
    if sender not in keys:
        raise Refused("no_sending_key", "this person hasn't entered their PIN for sending")
    if not (isinstance(to, str) and to.isdecimal() and to != request["me"]):
        raise Refused("bad_request", "answers go to one other person, by X user id")
    if not (isinstance(text, str) and text.strip()) or len(text) > MAX_TEXT:
        raise Refused("bad_request", f"an answer is 1 to {MAX_TEXT} characters")
    if len(request.get("events") or []) + len(request.get("key_events") or []) > MAX_EVENTS:
        raise Refused("bad_request", "too many events")
    return keys[sender]


def seal(request, accounts, keys):
    from chat_xdk import Chat, DecryptEventsParams, EncryptMessageParams, ImportKeysParams, SetIdentityParams

    entry = check(request, accounts, keys)
    me, to = entry["user_id"], request["to"]
    conversation = ":".join(sorted((me, to), key=int))
    records = request.get("public_keys") or {}
    mine, theirs = newest(records.get(me)), newest(records.get(to))
    if not (mine and theirs):
        raise Refused("no_public_key", "X lists no chat key for one of the two")
    if str(mine["public_key_version"]) != entry["version"]:
        raise Refused("key_replaced", "this account's chat key was reset in the X app; the PIN is needed again")
    switches["v1_send"] = request.get("v1") is True
    chat = Chat()
    chat.import_keys(ImportKeysParams(entry["key"], signing_key_version=entry["version"]))
    chat.set_identity(SetIdentityParams(me, entry["version"]))
    chat.set_cache_keys(True)
    chat.add_public_keys(
        {
            user: [{**r, "identity_public_key": r.get("identity_public_key") or r["public_key"]} for r in rows]
            for user, rows in records.items()
            if user in (me, to)
        }
    )
    raw = [*(request.get("key_events") or []), *(request.get("events") or [])]
    result = chat.decrypt_events(DecryptEventsParams(raw))
    wrote = [
        e["event"]
        for e in result["events"]
        if e["event"].get("type") == "Message"
        and e["event"].get("sender_id") == to
        and e["event"].get("conversation_id") == conversation
        and ((e["event"].get("content") or {}).get("text") or (e["event"].get("content") or {}).get("attachments"))
    ]
    if not wrote:
        raise Refused("not_an_answer", "they haven't written in this conversation, so there is nothing to answer")
    version = (result["conversation_keys"].get("latest_versions") or {}).get(conversation)
    if not version:
        raise Refused("no_key", "the conversation has no verified key")
    if int(theirs["public_key_version"]) > int(version):
        raise Refused("their_key_changed", "they reset their chat key after this conversation's key was made")
    spend(request["account"])
    # The kit reads the switch in the background; until it has, it seals in the older format X also takes.
    give_up = time.monotonic() + V1_WAIT_SECONDS
    while True:
        payload = chat.encrypt_message(EncryptMessageParams(conversation, request["text"]))
        is_v1 = int(payload.signature_info.signature_version) >= V1_SIGNATURE
        if is_v1 or not switches["v1_send"] or time.monotonic() > give_up:
            break
        time.sleep(0.05)
    if payload.conversation_key_version != version:
        raise Refused("no_key", "the kit chose another conversation key")
    print(f"{request['account']}: sealed {payload.message_id} for {to}", flush=True)
    return {
        "ok": True,
        "message_id": payload.message_id,
        "event": payload.encoded_message_create_event,
        "signature": payload.encoded_message_event_signature,
        "xdk_version": payload.xdk_version,
        "v1": is_v1,
    }


def answer(data, accounts, keys):
    try:
        return seal(json.loads(data), accounts, keys)
    except Refused as error:
        return {"ok": False, "code": error.code, "error": str(error)}
    except Exception as error:  # the socket must outlive one bad request
        return {"ok": False, "code": "error", "error": f"{type(error).__name__}: {str(error)[:200]}"}


def serve(listener, accounts, keys):
    listener.settimeout(IDLE_SECONDS)
    while True:
        try:
            conn, _ = listener.accept()
        except (TimeoutError, socket.timeout):
            return
        with conn:
            conn.settimeout(20)
            data = bytearray()
            try:
                while not data.endswith(b"\n") and len(data) <= MAX_REQUEST:
                    chunk = conn.recv(65536)
                    if not chunk:
                        break
                    data += chunk
                if len(data) > MAX_REQUEST:
                    reply = {"ok": False, "code": "bad_request", "error": "request too large"}
                else:
                    reply = answer(bytes(data), accounts, keys)
                conn.sendall(json.dumps(reply).encode() + b"\n")
            except OSError:
                pass


def main():
    serve_features()
    accounts, keys = load_keys()
    if os.environ.get("LISTEN_FDS") != "1":
        sys.exit("start this through its systemd socket")
    serve(socket.socket(fileno=3), accounts, keys)


if __name__ == "__main__":
    main()
