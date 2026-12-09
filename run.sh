#!/usr/bin/env bash
# Start the Sehat telemedicine server.
set -euo pipefail
cd "$(dirname "$0")"

if [ -d ".venv" ]; then
  # shellcheck disable=SC1091
  source .venv/bin/activate
fi

PYTHON="${PYTHON:-python3}"
echo "Starting Sehat on http://${HOST:-127.0.0.1}:${PORT:-5000}"
exec "$PYTHON" app.py
