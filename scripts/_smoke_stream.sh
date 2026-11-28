#!/bin/bash
set -e
SEC=$(grep MRF_STREAM_SECRET /opt/mrf-stream/.env | cut -d= -f2-)
echo "resolve1..."
T0=$(date +%s%3N)
R1=$(curl -sS -H "Authorization: Bearer $SEC" 'http://127.0.0.1:8787/resolve?artist=Daft+Punk&title=Get+Lucky')
T1=$(date +%s%3N)
echo "$R1" | head -c 220
echo
echo "resolve1_ms=$((T1-T0))"
URL=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1]).get("url",""))' "$R1")
echo "warm $URL"
curl -sS -m 120 -H 'X-MRF-Warm: 1' "$URL" || true
echo
echo "resolve2..."
T2=$(date +%s%3N)
R2=$(curl -sS -H "Authorization: Bearer $SEC" 'http://127.0.0.1:8787/resolve?artist=Daft+Punk&title=Get+Lucky')
T3=$(date +%s%3N)
echo "$R2"
echo "resolve2_ms=$((T3-T2))"
ls -la /opt/mrf-stream/cache | head -20
