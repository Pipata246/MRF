#!/usr/bin/env bash
# Bootstrap NOVALIBER stream resolver on Ubuntu 22.04 / 24.04
set -euo pipefail

APP_DIR=/opt/mrf-stream
PORT="${PORT:-8787}"
SECRET="${MRF_STREAM_SECRET:-}"

if [[ -z "$SECRET" ]]; then
  echo "MRF_STREAM_SECRET is required" >&2
  exit 1
fi

export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y curl ca-certificates gnupg ffmpeg python3 python3-pip

if ! command -v node >/dev/null 2>&1; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y nodejs
fi

# yt-dlp (pipx/pip preferred over stale apt)
python3 -m pip install -U yt-dlp --break-system-packages 2>/dev/null \
  || python3 -m pip install -U yt-dlp

mkdir -p "$APP_DIR"
cp -f server.js package.json "$APP_DIR/"
PUBLIC_URL="${MRF_STREAM_PUBLIC_URL:-http://127.0.0.1:${PORT}}"
cat > "$APP_DIR/.env" <<EOF
PORT=${PORT}
MRF_STREAM_SECRET=${SECRET}
MRF_STREAM_PUBLIC_URL=${PUBLIC_URL}
EOF
chmod 600 "$APP_DIR/.env"

cp -f mrf-stream.service /etc/systemd/system/mrf-stream.service
systemctl daemon-reload
systemctl enable mrf-stream
systemctl restart mrf-stream

# Open firewall if ufw is active
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  ufw allow "${PORT}/tcp" || true
fi

sleep 1
systemctl --no-pager --full status mrf-stream || true
curl -fsS "http://127.0.0.1:${PORT}/health" || true
echo
echo "OK — stream on :${PORT}"
