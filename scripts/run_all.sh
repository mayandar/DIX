#!/usr/bin/env bash
# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: Starts the five dix services and the dashboard (port 9000)
# in the background (Linux / macOS / WSL); logs go to logs/<service>.log.
# Stop with: kill $(cat logs/*.pid)
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p logs
for svc in dix-geo:9004 dix-ref:9001 dix-dmg:9002 dix-rpt:9003 dix-dsm:9005 dix-dash:9000; do
  name=${svc%%:*}; port=${svc##*:}
  nohup uv run "$name" > "logs/$name.log" 2>&1 &
  echo $! > "logs/$name.pid"
  echo "started $name on http://localhost:$port  (docs /docs, MCP /mcp, health /health)"
  [ "$name" = "dix-geo" ] && sleep 3
done
