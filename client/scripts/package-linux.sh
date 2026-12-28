#!/usr/bin/env bash
set -euo pipefail
root=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
[[ "$(uname -s)" == Linux ]] || { echo "Build on Linux." >&2; exit 1; }
name=ai-karilaa-linux-$(uname -m)
mkdir -p "$root/dist"
work=$(mktemp -d "$root/dist/build.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/$name/core"
"$root/scripts/build-core.sh" "$work/$name/core"
cp "$root/platform/linux/"{ai-karilaa.service,install.sh} "$work/$name/"
tar -C "$work" -czf "$root/dist/$name.tar.gz" "$name"
printf '%s\n' "$root/dist/$name.tar.gz"
