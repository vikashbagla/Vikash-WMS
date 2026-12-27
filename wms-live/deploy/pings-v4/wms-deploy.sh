#!/bin/bash
# wms-deploy.sh — the one-off deploy job (Pings and Checks Review v4, C26; installed to /usr/local/bin by install.sh).
#
# Started by wms-deploy.path when wms-fyers drops a request file in /run/wms-deploy (a deploy request row in the database,
# migration 239). For each request, oldest first:
#   1. runs the existing deploy script (/usr/local/bin/wms-live-autodeploy.sh): fetch `dev` once, fast-forward, and restart
#      wms-live / wms-scalp-ws if their code changed (unchanged rules);
#   2. writes result-<id>.json next to the request (head commit, which service folders changed, ok / error) and removes
#      the request. wms-fyers reports the result to the database; wms-fyers / wms-mosl restart themselves on it if their
#      own code changed (never mid-chase); wms-mosl-prices restarts itself when its files change (as today).
# Runs as the wms user (same as the old timer job). No clock.
set -uo pipefail
DIR=/run/wms-deploy
REPO=/opt/Vikash-WMS
cd "$REPO" || exit 1
shopt -s nullglob
for REQ in "$DIR"/request-*.json; do
  ID=$(basename "$REQ" .json); ID=${ID#request-}
  BEFORE=$(git rev-parse HEAD 2>/dev/null || echo "")
  OUT=$(/usr/local/bin/wms-live-autodeploy.sh 2>&1); CODE=$?
  AFTER=$(git rev-parse HEAD 2>/dev/null || echo "")
  CHANGED=""
  if [ -n "$BEFORE" ] && [ "$BEFORE" != "$AFTER" ]; then
    CHANGED=$(git diff --name-only "$BEFORE" "$AFTER" | cut -d/ -f1 | sort -u | grep -E '^wms-(fyers|mosl|mosl-prices|live)$' | paste -sd, -)
  fi
  RESTARTED=""
  echo "$OUT" | grep -q "Restarting wms-live service" && RESTARTED="wms-live"
  echo "$OUT" | grep -q "Restarting wms-scalp-ws service" && RESTARTED="${RESTARTED:+$RESTARTED,}wms-scalp-ws"
  TAIL=$(echo "$OUT" | tail -n 5 | tr '\n' ' ' | sed 's/\\/\\\\/g; s/"/\\"/g' | cut -c1-400)
  OK=false; [ "$CODE" -eq 0 ] && OK=true
  printf '{"id":%s,"ok":%s,"head":"%s","before":"%s","changed":"%s","restarted":"%s","exit":%s,"log":"%s","at":"%s"}\n' \
    "$ID" "$OK" "$AFTER" "$BEFORE" "$CHANGED" "$RESTARTED" "$CODE" "$TAIL" "$(date -u +%FT%TZ)" > "$DIR/result-$ID.json.tmp"
  mv "$DIR/result-$ID.json.tmp" "$DIR/result-$ID.json"
  rm -f "$REQ"
  echo "[wms-deploy] request $ID: ok=$OK head=$AFTER changed=${CHANGED:-none} restarted=${RESTARTED:-none}"
done
exit 0
