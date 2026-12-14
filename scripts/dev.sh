#!/usr/bin/env bash
# Start MediaMTX + FastAPI backend + Vite frontend for development. Ctrl+C stops everything.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
[ -x "$ROOT/mediamtx/mediamtx" ] || "$ROOT/scripts/get-mediamtx.sh"
trap 'kill 0' EXIT INT TERM
(cd "$ROOT/mediamtx" && ./mediamtx mediamtx.yml) &
(cd "$ROOT/backend" && .venv/bin/uvicorn app.main:app --host 0.0.0.0 --port 8000 --reload) &
(cd "$ROOT/frontend" && npm run dev -- --host) &
wait
