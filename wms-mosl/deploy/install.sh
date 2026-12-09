#!/bin/bash
# One-time installer for wms-mosl (MOSL Order Build Plan v3, tracker 2.1.2). Run ONCE on the Droplet:
#   sudo bash /opt/Vikash-WMS/wms-mosl/deploy/install.sh
#
# What it does:
#   1. Renames today's MOSL relay unit  wms-mosl  ->  wms-mosl-relay  (same code: wms-live/wms-mosl.js;
#      its 08:00 MOSL login and test campaign carry on unchanged). This frees the name for the new service.
#   2. Installs the packages for wms-mosl (exact versions, same as wms-fyers) and runs its tests.
#   3. Installs and starts the new  wms-mosl  service — starter build: IDLE (no MOSL calls, no orders,
#      no database writes). Later code arrives by the auto-deploy; the service restarts itself on it.
#   wms-live, wms-scalp-ws and wms-fyers are not touched.
#
# Undo:
#   sudo systemctl disable --now wms-mosl && sudo rm /etc/systemd/system/wms-mosl.service
#   sudo systemctl disable --now wms-mosl-relay && sudo rm /etc/systemd/system/wms-mosl-relay.service
#   sudo bash /opt/Vikash-WMS/wms-live/deploy/mosl/install.sh      # puts the relay back under its old name
set -euo pipefail
[ "$EUID" -eq 0 ] || { echo "Run: sudo bash $0"; exit 1; }
DIR="$(cd "$(dirname "$0")/.." && pwd)"          # /opt/Vikash-WMS/wms-mosl
REPO="$(cd "$DIR/.." && pwd)"                    # /opt/Vikash-WMS
LIVE="$REPO/wms-live"

echo "[wms-mosl] checks"
test -f "$LIVE/.env"                     || { echo "$LIVE/.env not found"; exit 2; }
test -f "$LIVE/wms-mosl.js"              || { echo "$LIVE/wms-mosl.js not found"; exit 2; }
test -f "$LIVE/deploy/wms-mosl-relay.service" || { echo "relay unit file not pulled yet — wait a minute and retry"; exit 2; }
node --check "$DIR/service.js"           || { echo "syntax check failed — not installing"; exit 2; }

# 1. relay: wms-mosl -> wms-mosl-relay (only if the old unit is the relay)
OLD=/etc/systemd/system/wms-mosl.service
if [ -f "$OLD" ] && grep -q "wms-mosl.js" "$OLD"; then
  echo "[wms-mosl] renaming the MOSL relay unit: wms-mosl -> wms-mosl-relay"
  systemctl disable --now wms-mosl.service
  rm -f "$OLD"
fi
if [ ! -f /etc/systemd/system/wms-mosl-relay.service ]; then
  install -m 0644 -o root -g root "$LIVE/deploy/wms-mosl-relay.service" /etc/systemd/system/wms-mosl-relay.service
  systemctl daemon-reload
  systemctl enable --now wms-mosl-relay.service
fi

# 2. packages + tests
echo "[wms-mosl] installing packages (exact versions)"
sudo -u wms bash -c "cd '$DIR' && npm ci --omit=dev --no-audit --no-fund"
echo "[wms-mosl] tests"
sudo -u wms bash -c "cd '$DIR' && npm test --silent" | grep -E '^# (pass|fail)' || true

# 3. the new service
install -d -o wms -g wms -m 0750 /var/log/wms-mosl
install -m 0644 -o root -g root "$DIR/deploy/wms-mosl.service" /etc/systemd/system/wms-mosl.service
systemctl daemon-reload
systemctl enable --now wms-mosl.service
sleep 3

echo
echo "[wms-mosl] status (all should say active):"
for s in wms-live wms-scalp-ws wms-fyers wms-mosl-relay wms-mosl; do
  printf '  %-15s %s\n' "$s" "$(systemctl is-active $s.service 2>/dev/null || true)"
done
echo
echo "[wms-mosl] health:"; curl -s 127.0.0.1:3011; echo
echo "[wms-mosl] done."
