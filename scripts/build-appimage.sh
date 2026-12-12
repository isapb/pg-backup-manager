#!/usr/bin/env bash
# Build an AppImage that runs on Ubuntu 22.04+, Debian 12+, Fedora 36+ and
# newer, by building inside an Ubuntu 22.04 container. Needs only Docker.
#
#   scripts/build-appimage.sh
#
# The AppImage lands in dist/appimage/. The first run downloads the build
# image's tools and takes a while; later runs reuse the
# "pgbm-appimage-work" volume (delete it with: docker volume rm pgbm-appimage-work).
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
image=pgbm-appimage-builder:jammy
out="$root/dist/appimage"
mkdir -p "$out"

docker build -t "$image" "$root/build/appimage"
docker run --rm \
    -v "$root:/src:ro" \
    -v pgbm-appimage-work:/work \
    -v "$out:/out" \
    -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
    "$image"

ls -lh "$out"
