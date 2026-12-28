#!/bin/bash
# install.sh — the Droplet part of the Pings and Checks Review v4 (owner's go 27-Dec-2026). Run ONCE, as root, with Vikash
# at the terminal (Live Services Tracker 6.8, the weekend Droplet session):
#
#     sudo bash /opt/Vikash-WMS/wms-live/deploy/pings-v4/install.sh
#
# What it does (each step is safe to run again):
#   C26 / C14  deploys on request — the deploy folder, the one-off deploy job and its path unit; wms-fyers may write the
#              request files; the 60-s GitHub check becomes once a day at 06:30 IST (a safety net only).
#   C30        automatic security updates install at 06:00 IST, never in market hours.
#   C35        every /var/log/wms-* folder keeps 90 days; the system log keeps at most 90 days.
# Then it restarts wms-fyers (to pick up its new folder permission) — run it outside market hours.
set -euo pipefail
[ "$EUID" -eq 0 ] || { echo "Run as root: sudo bash $0"; exit 1; }
SRC="$(cd "$(dirname "$0")" && pwd)"
REPO=/opt/Vikash-WMS
say() { echo "[pings-v4] $*"; }

# ── C26 / C14: deploys on request ──
install -m 0644 -o root -g root "$SRC/wms-deploy.tmpfiles.conf" /etc/tmpfiles.d/wms-deploy.conf
systemd-tmpfiles --create /etc/tmpfiles.d/wms-deploy.conf
install -m 0755 -o root -g root "$SRC/wms-deploy.sh" /usr/local/bin/wms-deploy.sh
install -m 0644 -o root -g root "$SRC/wms-deploy.service" /etc/systemd/system/wms-deploy.service
install -m 0644 -o root -g root "$SRC/wms-deploy.path" /etc/systemd/system/wms-deploy.path
install -m 0644 -o root -g root "$REPO/wms-fyers/deploy/wms-fyers.service" /etc/systemd/system/wms-fyers.service
mkdir -p /etc/systemd/system/wms-live-deploy.timer.d
install -m 0644 -o root -g root "$SRC/deploy-timer-daily.conf" /etc/systemd/system/wms-live-deploy.timer.d/override.conf
say "deploys on request installed"

# ── C30: security updates at 06:00 IST ──
mkdir -p /etc/systemd/system/apt-daily-upgrade.timer.d
install -m 0644 -o root -g root "$SRC/apt-upgrade-time.conf" /etc/systemd/system/apt-daily-upgrade.timer.d/override.conf
say "automatic updates moved to 06:00 IST"

# ── C35: 90 days of logs ──
install -m 0644 -o root -g root "$SRC/wms-logs.tmpfiles.conf" /etc/tmpfiles.d/wms-logs.conf
mkdir -p /etc/systemd/journald.conf.d
install -m 0644 -o root -g root "$SRC/journald-90d.conf" /etc/systemd/journald.conf.d/90-wms.conf
say "log housekeeping installed"

systemctl daemon-reload
systemctl enable --now wms-deploy.path
systemctl restart wms-live-deploy.timer apt-daily-upgrade.timer
systemctl restart systemd-journald
systemctl restart wms-fyers          # picks up its permission for /run/wms-deploy (and switches to deploys on request)
systemctl restart wms-mosl           # switches to deploys on request (C14)

# ── checks (all should print as described) ──
echo; say "CHECKS"
echo "1. deploy folder (expect: drwxrwx--- wms wms):"; ls -ld /run/wms-deploy
echo "2. path unit (expect: active (waiting)):"; systemctl is-active wms-deploy.path
echo "3. next GitHub check (expect: tomorrow 06:30 IST):"; systemctl list-timers wms-live-deploy.timer --no-pager | sed -n 2p
echo "4. next security update (expect: 06:00–06:10 IST):"; systemctl list-timers apt-daily-upgrade.timer --no-pager | sed -n 2p
echo "5. log rule (expect: the wms-* line):"; cat /etc/tmpfiles.d/wms-logs.conf | grep -v '^#'
echo "6. services (expect: active):"; systemctl is-active wms-fyers wms-mosl wms-mosl-prices wms-live wms-scalp-ws
say "done — Claude now sends a test deploy request and checks its result in the database"
