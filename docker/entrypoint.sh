#!/bin/sh
# Fix ownership of the data folders, then run Safetygram as PUID:PGID.
#
# Docker creates missing bind-mount folders on the host as root, which the
# unprivileged app user can't write to. If we're started as root, we take
# ownership of those folders and drop privileges. If the container is already
# started as a non-root user (compose `user:`), we just run.
set -eu

if [ "$(id -u)" != "0" ]; then
  exec "$@"
fi

PUID="${PUID:-1000}"
PGID="${PGID:-1000}"

fix_dir() {
  dir="$1"
  [ -n "$dir" ] || return 0
  mkdir -p "$dir"
  owner="$(stat -c '%u:%g' "$dir")"
  if [ "$owner" != "$PUID:$PGID" ]; then
    echo "safetygram: setting owner of $dir to $PUID:$PGID (was $owner)"
    # Recursive only when the folder itself is wrong (first start or changed
    # PUID); afterwards everything inside is created by the app user anyway.
    if ! chown -R "$PUID:$PGID" "$dir"; then
      echo "safetygram: WARNING: could not change owner of $dir (network share?)." >&2
      echo "safetygram: make sure uid $PUID can write to it." >&2
    fi
  fi
}

fix_dir "${SAFETYGRAM_DATA_DIR:-/data}"
fix_dir "${SAFETYGRAM_MEDIA_DIR:-/data/media}"

exec setpriv --reuid="$PUID" --regid="$PGID" --clear-groups -- "$@"
