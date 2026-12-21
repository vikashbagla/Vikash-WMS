#!/bin/bash
# Stops and removes the OLD MOSL relay unit (wms-mosl-relay) — MOSL Plan 4.5, 21-Dec-2026. Run ONCE on the Droplet:
#   sudo bash /opt/Vikash-WMS/wms-mosl/deploy/retire-relay.sh
# Touches ONLY wms-mosl-relay. The MOSL order service (wms-mosl), wms-live, wms-scalp-ws, wms-fyers and
# wms-mosl-prices are not touched. The daily MOSL login and the window's MOSL reads now run in wms-mosl.
set -euo pipefail
[ "$EUID" -eq 0 ] || { echo "Run: sudo bash $0"; exit 1; }
systemctl disable --now wms-mosl-relay.service 2>/dev/null || true
rm -f /etc/systemd/system/wms-mosl-relay.service
systemctl daemon-reload
systemctl reset-failed wms-mosl-relay.service 2>/dev/null || true
echo "[retire-relay] wms-mosl-relay removed. Status:"
for s in wms-live wms-scalp-ws wms-fyers wms-mosl wms-mosl-prices wms-mosl-relay; do
  printf '  %-16s %s\n' "$s" "$(systemctl is-active $s.service 2>/dev/null || true)"
done
