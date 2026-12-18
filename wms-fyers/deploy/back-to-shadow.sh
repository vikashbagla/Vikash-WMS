#!/usr/bin/env bash
# back-to-shadow.sh — rollback: wms-fyers back to SHADOW mode (watch and log only, sends nothing).
# Use with the split switched off so every order goes to wms-live (Build Plan v2 §2.6).
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run with sudo"; exit 1; }
rm -f /etc/systemd/system/wms-fyers.service.d/live.conf
systemctl daemon-reload
systemctl restart wms-fyers
sleep 6
curl -s 127.0.0.1:3010 | head -c 600; echo
