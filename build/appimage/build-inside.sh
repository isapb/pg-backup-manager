#!/usr/bin/env bash
# Runs inside the build container (see Dockerfile).
#   /src   the repository, read-only
#   /work  a persistent volume: the copy that is built, node_modules, target/
#   /out   where the finished AppImage is written
set -euo pipefail

echo "==> Copying the source"
rsync -a --delete \
    --exclude '/.git/' --exclude '/target/' --exclude '/backups/' \
    --exclude 'node_modules/' --exclude '/app/dist/' \
    --filter 'protect /target/' --filter 'protect /app/node_modules/' --filter 'protect /node_modules/' \
    /src/ /work/

cd /work/app
echo "==> Installing frontend dependencies"
npm ci --no-audit --no-fund

echo "==> Building the AppImage"
npm run tauri build -- --bundles appimage

src=$(ls -t /work/target/release/bundle/appimage/*.AppImage | head -1)
name=$(basename "$src" .AppImage)
cp "$src" "/out/${name}_glibc2.35.AppImage"
if [ -n "${HOST_UID:-}" ]; then chown -R "$HOST_UID:${HOST_GID:-$HOST_UID}" /out; fi

echo "==> glibc needed: $(objdump -T /work/target/release/pg-backup-manager | grep -oE 'GLIBC_[0-9.]+' | sort -Vu | tail -1)"
echo "==> Done: /out/${name}_glibc2.35.AppImage"
