#!/bin/bash
# One-time installer for wms-fyers (Build Plan step 2.6). Run ONCE on the Droplet as a sudoer:
#   sudo bash /opt/Vikash-WMS/wms-fyers/deploy/install.sh
# It starts in SHADOW mode: watch and log only — it never sends an order and never writes the database.
# Undo:  sudo systemctl disable --now wms-fyers && sudo rm /etc/systemd/system/wms-fyers.service && sudo systemctl daemon-reload
set -euo pipefail
[ "$EUID" -eq 0 ] || { echo "Run: sudo bash $0"; exit 1; }
DIR="$(cd "$(dirname "$0")/.." && pwd)"
echo "[wms-fyers] installing packages (exact versions)"
sudo -u wms bash -c "cd '$DIR' && npm ci --omit=dev --no-audit --no-fund"
echo "[wms-fyers] tests"
sudo -u wms bash -c "cd '$DIR' && npm test --silent" | tail -3
install -d -o wms -g wms -m 0750 /var/log/wms-fyers
install -m 0644 -o root -g root "$DIR/deploy/wms-fyers.service" /etc/systemd/system/wms-fyers.service
systemctl daemon-reload
systemctl enable --now wms-fyers
sleep 3
systemctl --no-pager --lines=5 status wms-fyers || true
echo "[wms-fyers] health:"; curl -s 127.0.0.1:3010 | head -20
