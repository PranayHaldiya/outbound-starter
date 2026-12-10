# One PIN attempt for one X account. Saves the 32-byte reading half for the reader, and the whole key for the signer only with --send.
# Never retries, never registers keys. Usage: python -I unlock.py <pin file> <own.json> <sender id> [--send] [--selftest]
import sys, json, subprocess, base64
from chat_xdk import Chat, ImportKeysParams
raw = lambda s: base64.b64decode(s + "=" * (-len(s) % 4))[-64:]  # X stores SPKI DER, the kit returns the bare point
pin_file, staged, sender = sys.argv[1:4]
test, send = "--selftest" in sys.argv, "--send" in sys.argv
own = sorted(json.load(open(staged))["own"], key=lambda o: int(o["public_key_version"]))[-1]
pin = open(pin_file).read().strip("\r\n")
if not pin: sys.exit("empty PIN, nothing tried")
if test:
    c = Chat(); k = c.generate_keypairs().public_key
    own["public_key"], own["signing_public_key"] = k.public_key, k.signing_public_key
else:
    c = Chat(json.dumps(own["juicebox_config"]))
    try:
        c.unlock(pin)
    except Exception as e:
        print("UNLOCK FAILED:", type(e).__name__, str(e)[:200], "guesses left:", getattr(e, "guesses_remaining", None)); sys.exit(2)
blob = bytearray(c.export_keys())
pub = c.get_public_keys()
c.lock()
same = {"identity": raw(pub.identity) == raw(own["public_key"]), "signing": raw(pub.signing) == raw(own["signing_public_key"])}
print("unlocked; matches the keys registered with X:", same, "| bytes:", len(blob), "| version:", own["public_key_version"])
if not (all(same.values()) and len(blob) == 64): sys.exit(3)
def save(cred, data):
    if test: print(cred, "saved: True (test, nothing written)"); return
    r = subprocess.run(["sudo", "-n", "systemd-creds", "encrypt", "--name=" + cred, "-", "/etc/credstore.encrypted/" + cred], input=data, capture_output=True)
    print(cred, "saved:", r.returncode == 0, r.stderr.decode()[:200])
save("xchat-" + sender, bytes(blob[:32]))
if send: save("xchat-send-" + sender, bytes(blob))
for name, data in [("reading half", bytes(blob[:32]))] + ([("whole key", bytes(blob))] if send else []):
    d = Chat(); d.import_keys(ImportKeysParams(data, signing_key_version=own["public_key_version"]))
    print(name, "can sign:", d.is_unlocked(), "| can decrypt:", d.has_identity_key())
for i in range(len(blob)): blob[i] = 0
