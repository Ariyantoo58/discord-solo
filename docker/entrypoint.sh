#!/bin/sh
# Discord Solo container entrypoint (B2, 2026-11-24). Replaces `xvfb-run node ...`: xvfb-run's shell kept node as a
# plain child and died on SIGTERM without passing it on, so every stop SIGKILLed node and Chrome (no clean shutdown,
# a stale Chrome profile lock). Now: Xvfb runs in the background, then this shell is REPLACED by node (exec), so tini
# (PID 1) delivers SIGTERM straight to node, which closes Chrome cleanly (src/main.js -> app.close()).
set -eu

DISPLAY_NUM="${XVFB_DISPLAY:-99}"
SCREEN="${XVFB_SCREEN:-1280x800x24}"

# A container restart keeps /tmp: a previous (killed) Xvfb's lock would make the new one refuse to start. This script
# runs once at container start, before anything else, so such a lock is always stale.
rm -f "/tmp/.X${DISPLAY_NUM}-lock" "/tmp/.X11-unix/X${DISPLAY_NUM}"

Xvfb ":${DISPLAY_NUM}" -screen 0 "${SCREEN}" -nolisten tcp >/tmp/xvfb.log 2>&1 &
export DISPLAY=":${DISPLAY_NUM}"

# Wait (max ~10 s) for the X socket, so Chrome never starts before its display exists.
i=0
while [ ! -S "/tmp/.X11-unix/X${DISPLAY_NUM}" ] && [ "$i" -lt 100 ]; do
  i=$((i + 1))
  sleep 0.1
done
if [ ! -S "/tmp/.X11-unix/X${DISPLAY_NUM}" ]; then
  echo "entrypoint: Xvfb did not start (see /tmp/xvfb.log)" >&2
  cat /tmp/xvfb.log >&2 || true
  exit 1
fi

exec "$@"
