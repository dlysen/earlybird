#!/bin/sh
# Phase 8: fetch reserve paths for launches before they leave the RPC's ~10-14 h log window.
# Schedule hourly in DSM (Control Panel → Task Scheduler → Create → Scheduled Task → User-defined
# script, user: admin, every hour):  sh /volume2/ClaudeOs/projects/earlybird/apps/replay/collect-hourly.sh
set -eu
cd "$(dirname "$0")"
mkdir -p ../../data/replay
LOG=../../data/replay/collect.log
PATH="$PATH:/usr/local/bin:/var/services/homes/admin/.local/bin"
{
  echo "=== $(date -u '+%Y-%m-%d %H:%M:%S') UTC"
  ../../node_modules/.bin/tsx --env-file-if-exists=../../.env src/collect.ts 2>&1 | grep -v '^\[collect\] .*/.* · ' || true
} >> "$LOG"
# keep the log short
tail -n 2000 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
