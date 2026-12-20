#!/usr/bin/env bash
set -euo pipefail

# Upstream only ships Linux binaries for x86-64. Keep local ARM builds usable.
if [[ "$(uname -m)" != x86_64 ]]; then
  echo "Skipping Baku on $(uname -m)"
  exit 0
fi

version=0.7.5
sha256=6fb277ebde27c2454645a63e68ce93a7a7e7de82766e4c98cf35bc5a19a32ac5
archive="baku-$version-linux-x64.tar.zst"
tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

# Blender links these client libraries even when rendering on the CPU.
apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends libx11-6 libxext6 libsm6 libice6 libgl1
rm -rf /var/lib/apt/lists/*

curl -fsSL --retry 3 "https://anoma.ly/release/baku/files/$sha256/$archive" -o "$tmp_dir/$archive"
printf '%s  %s\n' "$sha256" "$tmp_dir/$archive" | sha256sum -c -
mkdir /opt/baku
tar --zstd --no-same-owner -xf "$tmp_dir/$archive" --strip-components=1 -C /opt/baku
install -m0755 "$(dirname "$0")/ba" /usr/local/bin/ba
[[ "$(ba --version)" == "ba $version "* ]]
