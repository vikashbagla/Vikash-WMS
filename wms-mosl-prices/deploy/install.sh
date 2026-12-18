#!/bin/bash
# One-time installer for wms-mosl-prices (MOSL live-price stream TEST). Run ONCE on the Droplet as user wms:
#   sudo bash /opt/Vikash-WMS/wms-mosl-prices/deploy/install.sh
# Needs first: migration 210 applied + Edge Function wms-mosl-prices deployed.
# It touches NO other service. Undo at any time:
#   sudo systemctl disable --now wms-mosl-prices && sudo rm /etc/systemd/system/wms-mosl-prices.service && sudo systemctl daemon-reload
set -euo pipefail
[ "$EUID" -eq 0 ] || { echo "Run: sudo bash $0"; exit 1; }
DIR="$(cd "$(dirname "$0")/.." && pwd)"
echo "[wms-mosl-prices] pulling latest dev"
sudo -u wms git -C "$(dirname "$DIR")" pull --ff-only -q origin dev || true
echo "[wms-mosl-prices] installing packages (exact versions)"
sudo -u wms bash -c "cd '$DIR' && npm ci --omit=dev --no-audit --no-fund"
echo "[wms-mosl-prices] tests"
sudo -u wms bash -c "cd '$DIR' && npm test --silent" | tail -3
install -m 0644 -o root -g root "$DIR/deploy/wms-mosl-prices.service" /etc/systemd/system/wms-mosl-prices.service
systemctl daemon-reload
systemctl enable wms-mosl-prices
systemctl restart wms-mosl-prices   # restart, so a re-run picks up new packages (17-Dec: enable --now left the old process running)
sleep 12
systemctl --no-pager --lines=8 status wms-mosl-prices || true
echo "[wms-mosl-prices] health:"; curl -s 127.0.0.1:3020 | head -30
echo "[wms-mosl-prices] ✓ installed"
