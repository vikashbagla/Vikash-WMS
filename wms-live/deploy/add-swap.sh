#!/bin/bash
# add-swap.sh — give the Droplet a 1 GB swap file (overflow memory on disk). Run ONCE:
#   sudo bash /opt/Vikash-WMS/wms-live/deploy/add-swap.sh
# Why (Live Prices Stream Plan v3, step 9.2, 17-Dec-2026): the Droplet has 961 MB of memory and no swap; if memory
# ever runs out, Linux stops a service outright. With swap, the least-used memory moves to disk instead.
# Free: uses 1 GB of the Droplet's own disk. Safe to run twice (does nothing the second time).
# Undo: sudo swapoff /swapfile && sudo rm /swapfile && sudo sed -i '/^\/swapfile /d' /etc/fstab && sudo rm -f /etc/sysctl.d/99-wms-swap.conf
set -euo pipefail
[ "$EUID" -eq 0 ] || { echo "Run: sudo bash $0"; exit 1; }
if swapon --show=NAME --noheadings | grep -q .; then echo "[swap] already on:"; swapon --show; free -h; exit 0; fi
FREE_MB=$(df -m --output=avail / | tail -1 | tr -d ' ')
[ "$FREE_MB" -ge 3072 ] || { echo "[swap] only ${FREE_MB} MB free on disk — need 3 GB; not adding swap"; exit 1; }
fallocate -l 1G /swapfile
chmod 600 /swapfile
mkswap /swapfile >/dev/null
swapon /swapfile
grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab      # keep it after a reboot
# Use swap only when memory is really short (default 60 would move memory to disk too eagerly).
echo 'vm.swappiness=10' > /etc/sysctl.d/99-wms-swap.conf
sysctl -q -p /etc/sysctl.d/99-wms-swap.conf
echo "[swap] ✓ 1 GB swap on (disk free before: ${FREE_MB} MB)"
swapon --show
free -h
