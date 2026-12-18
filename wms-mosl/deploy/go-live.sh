#!/usr/bin/env bash
# go-live.sh — switch the installed wms-mosl service from IDLE to LIVE mode (MOSL Order Build Plan v3, 4.1).
# Run ONLY after: migrations 223 + 224 applied, wms-fyers-gate (with op `market`) and wms-live-heartbeat deployed.
# Live mode works the LIVE queue's MOSL rows through wms-fyers-gate; the weekly MOSL code refresh keeps running.
# Undo at any time: sudo bash /opt/Vikash-WMS/wms-mosl/deploy/back-to-idle.sh
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run with sudo"; exit 1; }
mkdir -p /etc/systemd/system/wms-mosl.service.d
cat > /etc/systemd/system/wms-mosl.service.d/live.conf <<'CONF'
[Service]
Environment=WMS_MOSL_MODE=live
CONF
systemctl daemon-reload
systemctl restart wms-mosl
sleep 8
systemctl --no-pager --lines=0 status wms-mosl || true
echo "--- health ---"; curl -s 127.0.0.1:3011 | head -c 1200; echo
