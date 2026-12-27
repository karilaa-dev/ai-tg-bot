#!/usr/bin/env bash
set -euo pipefail
tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

fetch() {
  curl -fsSL --retry 3 "$1" -o "$tmp_dir/$2"
  printf '%s  %s\n' "$3" "$tmp_dir/$2" | sha256sum -c -
}

# The Ubuntu base has no bundled Node or npm. Keep Node on the worker's test
# major, and use Chrome for Testing's headless shell without Snap or a desktop.
case "$(uname -m)" in
  x86_64)
    arch=x64
    chrome=linux64
    ffmpeg=linux64
    node_sha=e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17
    chrome_sha=5a72bbd73f9031eaca95a604d8e0c2a88286bf35109f2036928ca28c0152a430
    ffmpeg_sha=c499fa946d96d6aaa39cbbdb8f5ec95b9a0b0228b7b67ede80b82a987c910d80
    ;;
  aarch64|arm64)
    arch=arm64
    chrome=linux-arm64
    ffmpeg=linuxarm64
    node_sha=1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31
    chrome_sha=92677b97e77ff53aea4b4711b03521179adb880d199b90ba0b838e17273ec5e9
    ffmpeg_sha=f184783dc9f1ad77865bfa409570f02645e8dbf9fd0ece73062f1227f56e6cf8
    ;;
  *) echo "Unsupported toolbox architecture" >&2; exit 1 ;;
esac

node_version=24.24.0
fetch "https://nodejs.org/dist/v$node_version/node-v$node_version-linux-$arch.tar.xz" node.tar.xz "$node_sha"
tar -xJf "$tmp_dir/node.tar.xz" --strip-components=1 --no-same-owner -C /usr/local
[[ "$(node --version)" == "v$node_version" ]]
npm --version

chrome_version=161.0.8219.4
fetch "https://cdn.playwright.dev/builds/cft/$chrome_version/$chrome/chrome-headless-shell-$chrome.zip" chrome.zip "$chrome_sha"
unzip -q "$tmp_dir/chrome.zip" -d /opt
ln -s "/opt/chrome-headless-shell-$chrome/chrome-headless-shell" /usr/local/bin/chromium-headless-shell
chromium-headless-shell --version | grep -F "$chrome_version"

# Bloodshot supplies its own 8.1 shared libraries. Keep the general CLI independent.
fetch "https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-12-26-12-40/ffmpeg-n9.1-63-g97bfcd7fe3-$ffmpeg-gpl-9.1.tar.xz" ffmpeg.tar.xz "$ffmpeg_sha"
mkdir /opt/ffmpeg
tar -xJf "$tmp_dir/ffmpeg.tar.xz" --strip-components=1 --no-same-owner -C /opt/ffmpeg --wildcards \
  '*/bin/ffmpeg' '*/bin/ffprobe' '*/LICENSE*'
ln -s /opt/ffmpeg/bin/ffmpeg /opt/ffmpeg/bin/ffprobe /usr/local/bin/
ffmpeg -version | grep -F 'ffmpeg version n9.1'
ffprobe -version | grep -F 'ffprobe version n9.1'
