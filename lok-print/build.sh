#!/usr/bin/env bash
# Builds LOK Print for Windows (64-bit) into dist/. Usage: ./build.sh [version]
set -euo pipefail
cd "$(dirname "$0")"
VERSION="${1:-0.1.0}"
mkdir -p dist
GOTOOLCHAIN=local GOOS=windows GOARCH=amd64 CGO_ENABLED=0 \
  go build -trimpath -ldflags "-s -w -X main.Version=${VERSION}" -o dist/lokprint.exe .
cp install.bat uninstall.bat dist/
( cd dist && rm -f "LOK-Print-${VERSION}-windows.zip" && zip -q "LOK-Print-${VERSION}-windows.zip" lokprint.exe install.bat uninstall.bat )
ls -l dist
