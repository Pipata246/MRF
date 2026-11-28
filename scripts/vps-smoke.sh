#!/bin/bash
set -e
cd /opt/mrf-stream
# load secret from systemd EnvironmentFile if present
ENVF=$(systemctl show mrf-stream -p EnvironmentFiles --value 2>/dev/null | tr -d "'" | awk '{print $1}')
if [ -n "$ENVF" ] && [ -f "$ENVF" ]; then
  # shellcheck disable=SC1090
  set -a; . "$ENVF"; set +a
fi
if [ -z "$MRF_STREAM_SECRET" ] && [ -f .env ]; then
  set -a; . ./.env; set +a
fi
echo "secret_len=${#MRF_STREAM_SECRET}"
echo "health=$(curl -s -m 3 http://127.0.0.1:8787/health)"
echo "--- search ---"
curl -s -m 18 -H "Authorization: Bearer $MRF_STREAM_SECRET" \
  "http://127.0.0.1:8787/search-source?q=weeknd&limit=3" | head -c 700
echo
echo "--- resolve ---"
curl -s -m 22 -H "Authorization: Bearer $MRF_STREAM_SECRET" \
  "http://127.0.0.1:8787/resolve?artist=The%20Weeknd&title=Blinding%20Lights&duration=200" | head -c 400
echo
free -h | head -2
systemctl is-active mrf-stream
