#!/usr/bin/env bash
set -euo pipefail
root=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
[[ "$(uname -s)-$(uname -m)" == Darwin-arm64 ]] || {
  echo "Build on an Apple Silicon Mac." >&2
  exit 1
}
mkdir -p "$root/dist"
work=$(mktemp -d "$root/dist/build.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
src="$root/platform/macos"
contents="$work/volume/AI KaRiLaA.app/Contents"
resources="$contents/Resources"
icons="$root/../src/web/pwa"
mkdir -p "$contents/MacOS" "$resources/core" "$work/Logo.iconset"
"$root/scripts/build-core.sh" "$resources/core"
cp "$src/Info.plist" "$contents/"
version=$(tr -d '\r\n' < "$root/VERSION")
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Expected a numeric client version." >&2; exit 1; }
plutil -replace CFBundleVersion -string "$version" "$contents/Info.plist"
plutil -replace CFBundleShortVersionString -string "$version" "$contents/Info.plist"
cp "$icons/icon-192.png" "$resources/Tray.png"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" "$icons/icon-512.png" --out "$work/Logo.iconset/icon_${size}x${size}.png" >/dev/null
  if (( size <= 256 )); then
    n=$((size * 2))
    sips -z "$n" "$n" "$icons/icon-512.png" --out "$work/Logo.iconset/icon_${size}x${size}@2x.png" >/dev/null
  fi
done
iconutil -c icns "$work/Logo.iconset" -o "$resources/Logo.icns"
export MACOSX_DEPLOYMENT_TARGET=15.0
xcrun clang -O2 -Wall -Wextra -Werror -c "$src/worker.c" -o "$work/worker.o"
xcrun swiftc -swift-version 5 -O -import-objc-header "$src/worker.h" "$src/main.swift" "$work/worker.o" \
    -framework AppKit -framework CoreImage -framework ServiceManagement -o "$contents/MacOS/AI KaRiLaA"
# This is an ad-hoc developer build. Distribution signing and notarization are separate.
codesign --force --sign - "$work/volume/AI KaRiLaA.app"
ln -s /Applications "$work/volume/Applications"
hdiutil create -ov -format UDZO -volname "AI KaRiLaA" -srcfolder "$work/volume" "$root/dist/ai-karilaa-macos-arm64.dmg"
