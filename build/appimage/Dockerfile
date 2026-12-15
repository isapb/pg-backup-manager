# Build environment for a widely compatible AppImage.
#
# An AppImage runs on systems with the same or a newer glibc than the one it
# was built on. Ubuntu 22.04 (glibc 2.35) is the oldest release with the
# WebKitGTK 4.1 that Tauri 2 needs, so building here makes the AppImage run on
# Ubuntu 22.04+, Debian 12+, Fedora 36+, Mint 21+ and current rolling distros.
#
# Used by scripts/build-appimage.sh.
FROM ubuntu:22.04

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
        build-essential ca-certificates curl wget file pkg-config rsync xz-utils \
        libwebkit2gtk-4.1-dev libssl-dev libxdo-dev \
        libayatana-appindicator3-dev librsvg2-dev \
    && rm -rf /var/lib/apt/lists/*

# Node.js, from the official release tarball.
ARG NODE_VERSION=22.22.3
RUN curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
        | tar -xJ -C /usr/local --strip-components=1 \
    && node --version

# Rust, via rustup, in a system-wide location.
ENV RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo PATH=/opt/cargo/bin:$PATH
RUN curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable \
    && rustc --version

# linuxdeploy (used by the Tauri bundler) is itself an AppImage; containers
# have no FUSE, so let it extract itself instead of mounting.
ENV APPIMAGE_EXTRACT_AND_RUN=1

COPY build-inside.sh /usr/local/bin/build-inside.sh
ENTRYPOINT ["/usr/local/bin/build-inside.sh"]
