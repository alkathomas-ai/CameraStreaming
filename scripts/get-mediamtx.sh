#!/usr/bin/env bash
# Download the MediaMTX binary into ./mediamtx/
set -euo pipefail
VERSION="${MEDIAMTX_VERSION:-v1.22.1}"
case "$(uname -m)" in
  x86_64) ARCH=amd64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  armv7l) ARCH=armv7 ;;
  *) echo "Unsupported arch $(uname -m)"; exit 1 ;;
esac
DIR="$(cd "$(dirname "$0")/.." && pwd)/mediamtx"
URL="https://github.com/bluenviron/mediamtx/releases/download/${VERSION}/mediamtx_${VERSION}_linux_${ARCH}.tar.gz"
echo "Downloading $URL"
TMP="$(mktemp -d)"
curl -fSL "$URL" | tar xz -C "$TMP"
install -m 755 "$TMP/mediamtx" "$DIR/mediamtx"
rm -rf "$TMP"
echo "Installed $DIR/mediamtx"
