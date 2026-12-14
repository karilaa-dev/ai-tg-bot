#!/usr/bin/env bash
set -euo pipefail

# Precompile the CPU renderer once. Chat commands only compile the user's
# video against these read-only libraries, without Cargo or a network fetch.
root=/opt/fframes
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
export CARGO_HOME="$work/cargo" FFMPEG_BINARIES_CACHE="$work/ffmpeg"
target="$(uname -m)-unknown-linux-gnu"
rust=1.100.1
version=1.4.4

case "$target" in
  x86_64-*)
    rustc_sha=e8e8f0a79da23a7526aea34f2da59e96ea8f51e4ef5e5a3831f71f41e63a495e
    std_sha=27c6ff8ce7d6a968dc98c74e0c214a92a1e7b61d7c2b027189040bc649a4bdc1
    cargo_sha=f0a81f7ea2e3238e85fadb3b9f5bc03111ed368697a04dd350567f6ed836d638
    media_sha=b291e91a779e8446895d0a818db574f3f61ea94da415bfa8e43c8f7acedb348d
    encoder_sha=52b8143b33a5fa0b54e2f3c4b5e29b2cd5be92eea89d35775eb23ea42e54bd9b
    ;;
  aarch64-*)
    rustc_sha=1c195c642704e29d908f784e4df6b3fd90bc792f8ac8a1b222b1dfa36c8f9e40
    std_sha=0d3133492cb063e54073458f05dc59d7ec05a944f6942f47854b6aef74b6ec26
    cargo_sha=c1996df187de68a3b637a211424ad17988c78eed483199067333081f38989ee9
    media_sha=ec94e93327f1664d848c1b5f94c36787ab350ee1b361d6ebff47be8fdc33e539
    encoder_sha=ce1ee4c716151d6d15bcc3351ef7ab442c2a74c25f9f701c1dc20dcd9af2e8fd
    ;;
  *) echo "Unsupported fframes target: $target" >&2; exit 1 ;;
esac

fetch() {
  curl -fsSL --retry 3 "$1" -o "$2"
  printf '%s  %s\n' "$3" "$2" | sha256sum -c -
}

install_rust_component() {
  local package="$1-$rust-$target"
  fetch "https://static.rust-lang.org/dist/$package.tar.xz" "$package.tar.xz" "$2"
  tar -xf "$package.tar.xz"
  "$package/install.sh" --prefix="$3" --disable-ldconfig
  rm -rf "$package" "$package.tar.xz"
}
install_rust_component rustc "$rustc_sha" "$root"
install_rust_component rust-std "$std_sha" "$root"
install_rust_component cargo "$cargo_sha" "$work"
export PATH="$root/bin:$work/bin:$PATH"

# ffmpeg-sys-fframes links separate builds for the media macro and the video.
tag=binaries-9.0.0
mkdir -p "$FFMPEG_BINARIES_CACHE/$tag"
fetch_ffmpeg() {
  local archive="ffmpeg-$target-avcodec-avdevice-avfilter-avformat-$1.tar.gz"
  fetch "https://github.com/dmtrKovalenko/rust-ffmpeg-sys/releases/download/$tag/$archive" \
    "$FFMPEG_BINARIES_CACHE/$tag/$archive" "$2"
}
fetch_ffmpeg swresample-swscale "$media_sha"
fetch_ffmpeg gpl-swresample-swscale-x264 "$encoder_sha"

# Both upstream Linux archives require x264 ABI 163. Keep it private so
# /usr/bin/ffmpeg continues using the distribution's own codec libraries.
x264=5db6aa6cab1b146e07b60cc1736a01f21da01154
fetch "https://codeload.github.com/mirror/x264/tar.gz/$x264" x264.tar.gz \
  e55e5ab8bec0897ef83ddf71b2c8969ea377a9cd4cb097ba5dca115a23e18ef9
tar -xf x264.tar.gz
(
  cd "x264-$x264"
  ./configure --enable-static --enable-pic --disable-cli --prefix="$root"
  make -s -j2 install-lib-static
  install -Dm644 COPYING "$root/licenses/x264/COPYING"
)

# Use the upstream crate's Cargo.lock so the entire dependency tree is pinned.
fetch "https://static.crates.io/crates/fframes/fframes-$version.crate" fframes.crate \
  a79150301564552d48ba227699ccbcc1e748b935e415d4395efd4a3015e967e2
tar -xf fframes.crate
cd "fframes-$version"
revision=$(jq -r .git.sha1 .cargo_vcs_info.json)
fetch "https://raw.githubusercontent.com/dmtrKovalenko/fframes/$revision/LICENSE.txt" "$root/LICENSE.txt" \
  648577feb8515d23cb9c762aafcb295397bc2f3a88f0dc3358c9eafc64c48d33
cargo build --release --locked --lib -j 2 --message-format=json-render-diagnostics \
  --features cli,compile-time-svgtree,build-portable,h264,libav-agree-gpl,captions,lottie,3d > artifacts.json
# Keep release libraries and proc macros. Build-only dependencies include
# another complete FFmpeg archive that is already linked into the media macro.
mkdir -p "$root/deps"
jq -r 'select(.reason == "compiler-artifact" and (.profile.opt_level == "3" or .target.kind == ["proc-macro"]))
  | .filenames[] | select(endswith(".rlib") or endswith(".so"))' artifacts.json |
  xargs -d '\n' cp -t "$root/deps"
strip --strip-debug "$root"/deps/libffmpeg_sys_fframes-*.rlib
cp -R src "$root/"
# Both svgr! and include_media_dir! resolve the crate name from a manifest.
printf '[dependencies]\nfframes = "=%s"\n' "$version" > "$root/Cargo.toml"
