#!/bin/bash
cd /opt/mrf-stream
ENVF=$(systemctl show mrf-stream -p EnvironmentFiles --value 2>/dev/null | tr -d "'" | awk '{print $1}')
if [ -n "$ENVF" ] && [ -f "$ENVF" ]; then set -a; . "$ENVF"; set +a; fi
if [ -z "$MRF_STREAM_SECRET" ] && [ -f .env ]; then set -a; . ./.env; set +a; fi

echo "POST resolve test"
CODE=$(curl -s -m 20 -o /tmp/out.json -w "%{http_code}" \
  -H "Authorization: Bearer $MRF_STREAM_SECRET" \
  -H "X-MRF-Stream-Secret: $MRF_STREAM_SECRET" \
  "http://127.0.0.1:8787/search-source?q=weeknd&limit=3")
echo "http=$CODE bytes=$(wc -c </tmp/out.json)"
head -c 400 /tmp/out.json; echo
ps aux | grep -E 'node|yt-dlp' | grep -v grep
