#!/usr/bin/env bash
# Installs or updates the X Chat reader, and the answer signer once a sending key is saved. Run it as the
# engine's user after xchat/setup (it asks sudo for the system parts). Needs xchat/accounts.json.
set -euo pipefail
cd "$(dirname "$0")"
[ -f accounts.json ] || { echo "copy accounts.example.json to accounts.json and fill it in first"; exit 1; }
user="$(id -un)"
sudo install -d -m 0755 /opt/outbound-xchat /etc/outbound-xchat
[ -x /opt/outbound-xchat/venv/bin/python ] || sudo /usr/bin/python3 -m venv /opt/outbound-xchat/venv
sudo /opt/outbound-xchat/venv/bin/python -m pip install -q --disable-pip-version-check --require-hashes --only-binary :all: -r requirements.txt
sudo install -m 0644 service.py send.py /opt/outbound-xchat/
sudo install -m 0644 accounts.json /etc/outbound-xchat/accounts.json
for unit in outbound-xchat.socket outbound-xchat.service outbound-xchat-send.socket outbound-xchat-send.service; do
  sed "s/YOUR_USER/$user/" "$unit" | sudo tee "/etc/systemd/system/$unit" >/dev/null
done
# One credential line per account: the reading half for the reader, the whole key for the signer.
read_lines=""; send_lines=""
for sender in $(python3 -c 'import json; print(" ".join(json.load(open("accounts.json"))))'); do
  read_lines+="LoadCredentialEncrypted=xchat-$sender:/etc/credstore.encrypted/xchat-$sender"$'\n'
  if sudo test -f "/etc/credstore.encrypted/xchat-send-$sender"; then
    send_lines+="LoadCredentialEncrypted=xchat-send-$sender:/etc/credstore.encrypted/xchat-send-$sender"$'\n'
  fi
done
sudo install -d /etc/systemd/system/outbound-xchat.service.d /etc/systemd/system/outbound-xchat-send.service.d
printf '[Service]\n%s' "$read_lines" | sudo tee /etc/systemd/system/outbound-xchat.service.d/keys.conf >/dev/null
printf '[Service]\n%s' "$send_lines" | sudo tee /etc/systemd/system/outbound-xchat-send.service.d/keys.conf >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable -q --now outbound-xchat.socket
sudo systemctl stop outbound-xchat.service
if [ -n "$send_lines" ]; then
  sudo systemctl enable -q --now outbound-xchat-send.socket
  sudo systemctl stop outbound-xchat-send.service
  echo "installed: reader and signer; each starts on its first request"
else
  echo "installed: reader only (no sending key saved); it starts on its first request"
fi
