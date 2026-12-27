#!/usr/bin/env bash
set -euo pipefail
bundle=$(cd -- "$(dirname -- "$0")" && pwd -P)
root=/opt/bloodshot
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

fetch() {
  curl -fsSL --retry 3 "$1" -o "$work/$2"
  printf '%s  %s\n' "$3" "$work/$2" | sha256sum -c -
}

# Build the CLI and project helpers against the same private libraries.
version=0.1.1
fetch "https://github.com/anomalyco/bloodshot/releases/download/v$version/bloodshot-source-$version.tar.gz" src.tgz \
  07a71dce12b05cf6eaecdfd7b53761c0291294b045ffbea80108f553305e95ff
mkdir "$root"
cd "$root"
tar -xzf "$work/src.tgz" --strip-components=1 --no-same-owner
# The pinned installer verifies both the Blood 0.0.23 compiler and its package snapshot.
./scripts/bloodshot setup
mv .toolchain/blood-0.0.23-* /opt/blood
rm -rf /opt/blood/pkg assets perf
install -m0755 "$bundle/blood" /usr/local/bin/blood

if [[ $(uname -m) != x86_64 ]]; then
  echo "Installed Blood only. The pinned Bloodshot Linux libraries require x86-64."
  exit 0
fi

fetch https://github.com/gfx-rs/wgpu-native/releases/download/v29.0.1.1/wgpu-linux-x86_64-release.zip wgpu.zip \
  95a4d90c071005a98d03eab348beaa6b07e16eb00d1dcdb9f8348f75eb97ec5a
unzip -q "$work/wgpu.zip" 'include/*' 'lib/libwgpu_native.a' -d native
fetch https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-12-26-12-40/ffmpeg-n8.1.4-49-gaa9f7a5289-linux64-gpl-shared-8.1.tar.xz ffmpeg.tar.xz \
  67cb474f62952684de5796af1eec66d52cd90ef74b1499aed6e8f33e9b076cb1
tar -xJf "$work/ffmpeg.tar.xz" --strip-components=1 -C native --wildcards \
  '*/include/*' '*/lib/*.so*' '*/bin/ffmpeg' '*/bin/ffprobe' '*/LICENSE*'

# The CLI delegates JSON rendering and audio retiming to separate executables.
install -m0755 "$bundle/cc" native/cc
export BLOOD_CC="$root/native/cc" BLOOD_CACHE_DIR="$work/cache"
sed -i "s/0.0.0-local/$version/" src/cli/bloodshot.blood
blood build --opt 1 bloodshot.cli.main -o native/bin/bloodshot
blood build --opt 1 bloodshot.project_render.main -o native/bin/project_render
clang-19 -std=c23 -O3 scripts/project/varispeed.c -lm -o native/bin/project_varispeed
[[ "$(LD_LIBRARY_PATH="$root/native/lib" native/bin/bloodshot --version)" == "bloodshot $version" ]]
