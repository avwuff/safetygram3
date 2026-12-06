#!/bin/sh
# Stop Safetygram, pull the latest code, then rebuild and start it.
set -e
cd "$(dirname "$0")"
docker compose down && git pull && docker compose up -d --build
