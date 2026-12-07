#!/usr/bin/env bash
# go-live.sh — switch the installed wms-fyers service from SHADOW to LIVE mode (Build Plan v2 step 3.8).
# Run ONLY after: migrations 184 + 185 applied, wms-fyers-gate deployed, the wms-live-cmd-poll split deployed,
# and the owner's go / no-go (3.7). Live mode works NEW-FORMAT rows only (Scalp); MS007 and the order window
# stay on wms-live. The shadow keeps running inside the same process (one price socket).
# Undo at any time: sudo bash /opt/Vikash-WMS/wms-fyers/deploy/back-to-shadow.sh
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run with sudo"; exit 1; }
mkdir -p /etc/systemd/system/wms-fyers.service.d
cat > /etc/systemd/system/wms-fyers.service.d/live.conf <<'CONF'
[Service]
Environment=WMS_FYERS_MODE=live
CONF
systemctl daemon-reload
systemctl restart wms-fyers
sleep 6
systemctl --no-pager --lines=0 status wms-fyers || true
echo "--- health ---"; curl -s 127.0.0.1:3010 | head -c 1200; echo
