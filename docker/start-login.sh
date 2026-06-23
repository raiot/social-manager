#!/usr/bin/env sh
set -eu

mkdir -p /app/data/browser-profile /app/data/logs

Xvfb "${DISPLAY}" -screen 0 1440x1000x24 >/app/data/logs/xvfb.log 2>&1 &
fluxbox >/app/data/logs/fluxbox.log 2>&1 &
x11vnc -display "${DISPLAY}" -forever -shared -nopw -quiet >/app/data/logs/x11vnc.log 2>&1 &
websockify --web=/usr/share/novnc 6080 localhost:5900 >/app/data/logs/novnc.log 2>&1 &

echo "noVNC is available on http://localhost:6080/vnc.html"
echo "Open X, log in manually, then stop this service when the session is ready."

CHROME_BIN="$(find /ms-playwright -path '*/chrome-linux/chrome' -type f | head -n 1)"
if [ -z "${CHROME_BIN}" ]; then
  echo "Could not find Playwright Chromium binary under /ms-playwright" >&2
  exit 1
fi

exec "${CHROME_BIN}" \
  --user-data-dir=/app/data/browser-profile \
  --no-sandbox \
  --disable-dev-shm-usage \
  --no-first-run \
  --no-default-browser-check \
  --window-size=1360,900 \
  --start-maximized \
  https://x.com/login
