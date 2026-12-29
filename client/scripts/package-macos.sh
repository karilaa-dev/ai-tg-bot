#!/usr/bin/env bash
set +x
set -euo pipefail
# Only the signer receives the release inputs. In particular, do not expose
# them to build tools, dependencies, or the tests run by build-core.sh.
keys=(APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD)
export -n "${keys[@]}"
sign=false
if [[ $# == 1 && $1 == --sign ]]; then
  sign=true
  for name in "${keys[@]}"; do
    [[ -n ${!name:-} ]] || { echo "Missing $name for --sign." >&2; exit 1; }
  done
elif [[ $# != 0 ]]; then
  echo "Usage: package-macos.sh [--sign]" >&2
  exit 2
fi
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
sign_release() (
  export "${keys[@]}"
  exec python3 -I "$root/scripts/sign-macos.py" "$1"
)
app="$work/volume/AI KaRiLaA.app"
dmg="$work/ai-karilaa-macos-arm64.dmg"
if "$sign"; then
  sign_release "$app"
else
  codesign --force --sign - "$app"
fi
ln -s /Applications "$work/volume/Applications"
hdiutil create -ov -format UDZO -volname "AI KaRiLaA" -srcfolder "$work/volume" "$dmg"
if "$sign"; then sign_release "$dmg"; fi
mv -f -- "$dmg" "$root/dist/"
