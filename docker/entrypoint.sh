#!/bin/sh
# Run Safetygram as PUID:PGID.
#
# Docker creates missing bind-mount folders on the host as root, so the
# top-level data and media folders are created (and, if root-owned, handed to
# PUID:PGID) before dropping privileges. Nothing inside them is touched: if
# files there aren't writable, the app's startup check names them.
#
# If the container is started as a non-root user (compose `user:`), this just
# runs the command.
set -eu

if [ "$(id -u)" != "0" ]; then
  exec "$@"
fi

PUID="${PUID:-1000}"
PGID="${PGID:-1000}"

for dir in "${SAFETYGRAM_DATA_DIR:-/data}" "${SAFETYGRAM_MEDIA_DIR:-/data/media}"; do
  mkdir -p "$dir"
  if [ "$(stat -c %u "$dir")" = "0" ]; then
    chown "$PUID:$PGID" "$dir" 2>/dev/null || true
  fi
done

exec setpriv --reuid="$PUID" --regid="$PGID" --clear-groups -- "$@"
