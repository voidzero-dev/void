#!/usr/bin/env bash
set -euo pipefail

# Warm the same runner's Docker cache while the SDK installs and builds.
# Match Wrangler's stdin Dockerfile and root context for both BuildManager sizes.
docker build --load --platform linux/amd64 --provenance=false -f - . \
  < platform/packages/api/container/Dockerfile &
image=$!

# Drain both builds even if one fails. Neither build needs deployment credentials.
status=0
vp install --frozen-lockfile && vp run build || status=$?
wait "$image" || status=$?
exit "$status"
