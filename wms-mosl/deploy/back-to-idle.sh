#!/usr/bin/env bash
# back-to-idle.sh — switch wms-mosl back to IDLE (no orders; the weekly MOSL code refresh keeps running).
# MOSL rows written meanwhile are not picked up and close themselves after 2 minutes (STALE_NOT_PLACED).
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run with sudo"; exit 1; }
rm -f /etc/systemd/system/wms-mosl.service.d/live.conf
systemctl daemon-reload
systemctl restart wms-mosl
sleep 5
echo "--- health ---"; curl -s 127.0.0.1:3011 | head -c 600; echo
