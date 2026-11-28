#!/bin/bash
SEC=$(grep MRF_STREAM_SECRET /opt/mrf-stream/.env | cut -d= -f2-)
# finalize any leftover .part if .mp3 missing and part is big
for p in /opt/mrf-stream/cache/*.mp3.part; do
  [ -f "$p" ] || continue
  sz=$(stat -c%s "$p" 2>/dev/null || echo 0)
  if [ "$sz" -gt 100000 ]; then
    mv -f "$p" "${p%.part}"
    echo "finalized $p"
  fi
done
echo "files:"; ls -la /opt/mrf-stream/cache | head -15
ID=2c5f4bf6fcacf1f9af712e48779081e2
T0=$(date +%s%3N)
R=$(curl -sS -H "Authorization: Bearer $SEC" 'http://127.0.0.1:8787/resolve?artist=Daft+Punk&title=Get+Lucky')
T1=$(date +%s%3N)
echo "$R" | head -c 240; echo
echo "resolve_ms=$((T1-T0))"
curl -sS -m 3 -o /dev/null -w "play_http=%{http_code} time=%{time_total}\n" "http://127.0.0.1:8787/play/$ID"
