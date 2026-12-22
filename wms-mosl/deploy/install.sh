#!/bin/bash
# One-time installer for wms-mosl (MOSL Order Build Plan v3, tracker 2.1.2). Run ONCE on the Droplet:
#   sudo bash /opt/Vikash-WMS/wms-mosl/deploy/install.sh
#
# What it does:
#   (The step that renamed the old MOSL relay unit was removed with the relay — MOSL Plan 4.5, 21-Dec-2026.)
#   1. Installs the packages for wms-mosl (exact versions, same as wms-fyers) and runs its tests.
#   2. Installs and starts the  wms-mosl  service — starter build: IDLE (no MOSL calls, no orders,
#      no database writes). Later code arrives by the auto-deploy; the service restarts itself on it.
#   wms-live, wms-scalp-ws and wms-fyers are not touched.
#
# Undo:
#   sudo systemctl disable --now wms-mosl && sudo rm /etc/systemd/system/wms-mosl.service
set -euo pipefail
[ "$EUID" -eq 0 ] || { echo "Run: sudo bash $0"; exit 1; }
DIR="$(cd "$(dirname "$0")/.." && pwd)"          # /opt/Vikash-WMS/wms-mosl
REPO="$(cd "$DIR/.." && pwd)"                    # /opt/Vikash-WMS
LIVE="$REPO/wms-live"

echo "[wms-mosl] checks"
test -f "$LIVE/.env"                     || { echo "$LIVE/.env not found"; exit 2; }
node --check "$DIR/service.js"           || { echo "syntax check failed — not installing"; exit 2; }

# 1. packages + tests
echo "[wms-mosl] installing packages (exact versions)"
sudo -u wms bash -c "cd '$DIR' && npm ci --omit=dev --no-audit --no-fund"
echo "[wms-mosl] tests"
sudo -u wms bash -c "cd '$DIR' && npm test --silent" | grep -E '^# (pass|fail)' || true

# 2. the service
install -d -o wms -g wms -m 0750 /var/log/wms-mosl
install -m 0644 -o root -g root "$DIR/deploy/wms-mosl.service" /etc/systemd/system/wms-mosl.service
systemctl daemon-reload
systemctl enable --now wms-mosl.service
sleep 3

echo
echo "[wms-mosl] status (all should say active):"
for s in wms-live wms-scalp-ws wms-fyers wms-mosl; do
  printf '  %-15s %s\n' "$s" "$(systemctl is-active $s.service 2>/dev/null || true)"
done
echo
echo "[wms-mosl] health:"; curl -s 127.0.0.1:3011; echo
echo "[wms-mosl] done."
