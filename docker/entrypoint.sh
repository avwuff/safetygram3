#!/bin/sh
# Fix ownership of the data folders, then run Safetygram as PUID:PGID.
#
# Docker creates missing bind-mount folders on the host as root, and anything
# created while the container ran as root (an older image, a manual
# `docker run`, `docker compose exec` as root…) stays root-owned. The app user
# can't write into those, so on every start we hand back anything under the
# data and media folders that isn't owned by PUID:PGID. Only mismatched entries
# are touched, so after the first fix this is just a quick directory walk.
#
# Set SAFETYGRAM_SKIP_CHOWN=1 to skip this (e.g. media on a share where you
# manage permissions yourself). If the container is started as a non-root user
# (compose `user:`), nothing is changed.
set -eu

if [ "$(id -u)" != "0" ]; then
  exec "$@"
fi

PUID="${PUID:-1000}"
PGID="${PGID:-1000}"
DATA_DIR="${SAFETYGRAM_DATA_DIR:-/data}"
MEDIA_DIR="${SAFETYGRAM_MEDIA_DIR:-/data/media}"

# fix_tree DIR [PRUNE]: chown everything under DIR not owned by PUID:PGID,
# skipping PRUNE (a nested mount handled separately).
fix_tree() {
  dir="$1"
  prune="${2:-}"
  mkdir -p "$dir"
  if [ -n "$prune" ]; then
    bad="$(find "$dir" -path "$prune" -prune -o \( ! -user "$PUID" -o ! -group "$PGID" \) -print | wc -l)"
  else
    bad="$(find "$dir" \( ! -user "$PUID" -o ! -group "$PGID" \) -print | wc -l)"
  fi
  [ "$bad" -gt 0 ] || return 0
  echo "safetygram: $bad item(s) under $dir not owned by $PUID:$PGID; fixing"
  if [ -n "$prune" ]; then
    find "$dir" -path "$prune" -prune -o \( ! -user "$PUID" -o ! -group "$PGID" \) -exec chown -h "$PUID:$PGID" {} + || failed=1
  else
    find "$dir" \( ! -user "$PUID" -o ! -group "$PGID" \) -exec chown -h "$PUID:$PGID" {} + || failed=1
  fi
  if [ "${failed:-0}" = 1 ]; then
    echo "safetygram: WARNING: could not change owner of some files under $dir (network share?)." >&2
    echo "safetygram: make sure uid $PUID / gid $PGID can write to it." >&2
  fi
}

if [ "${SAFETYGRAM_SKIP_CHOWN:-0}" != "1" ]; then
  case "$MEDIA_DIR" in
    "$DATA_DIR"/*) fix_tree "$DATA_DIR" "$MEDIA_DIR" ;;
    *) fix_tree "$DATA_DIR" ;;
  esac
  fix_tree "$MEDIA_DIR"
fi

exec setpriv --reuid="$PUID" --regid="$PGID" --clear-groups -- "$@"
