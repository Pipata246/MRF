#!/bin/bash
cd /opt/mrf-stream
ENVF=$(systemctl show mrf-stream -p EnvironmentFiles --value 2>/dev/null | tr -d "'" | awk '{print $1}')
if [ -n "$ENVF" ] && [ -f "$ENVF" ]; then set -a; . "$ENVF"; set +a; fi
if [ -z "$MRF_STREAM_SECRET" ] && [ -f .env ]; then set -a; . ./.env; set +a; fi
echo start
date
CODE=$(curl -s -m 28 -o /tmp/res.json -w "%{http_code}" \
  -H "Authorization: Bearer $MRF_STREAM_SECRET" \
  -H "X-MRF-Stream-Secret: $MRF_STREAM_SECRET" \
  "http://127.0.0.1:8787/resolve?artist=The%20Weeknd&title=Blinding%20Lights&duration=200")
date
echo "http=$CODE"
wc -c /tmp/res.json 2>/dev/null || true
head -c 500 /tmp/res.json 2>/dev/null; echo
ps aux | grep -E 'yt-dlp|ffmpeg|node' | grep -v grep
free -h | head -2
