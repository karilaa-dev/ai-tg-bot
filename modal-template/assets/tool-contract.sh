#!/usr/bin/env bash
set -euo pipefail

required_commands=(
  bash sh tail ls cp mv rm mkdir find grep sed awk cat cmp cut id mktemp
  tar gzip bzip2 xz zip unzip zstd curl wget git ssh jq rg fd file tree less
  sqlite3 ps ip patch dig gcc g++ make gpg magick python python3 pip3 node npm
  blood ffmpeg ffprobe
  docx office-python pptxgenjs-run office-files libreoffice pdf-inspector pdfinfo pdftoppm openscad openscad-build povray
)

missing=()
for command_name in "${required_commands[@]}"; do
  if ! command -v "${command_name}" >/dev/null 2>&1; then
    missing+=("${command_name}")
  fi
done

if ((${#missing[@]} > 0)); then
  printf 'Missing required commands: %s\n' "${missing[*]}" >&2
  exit 1
fi

tmp_dir="$(mktemp -d)"
trap 'rm -rf "${tmp_dir}"' EXIT

python3 -m venv "${tmp_dir}/venv"
"${tmp_dir}/venv/bin/python" -c 'import json, pathlib, sqlite3, tarfile, zipfile'
"${tmp_dir}/venv/bin/python" -m pip --version >/dev/null
[[ "$(python -c 'import sys; print(sys.version_info[:2])')" == "$(python3 -c 'import sys; print(sys.version_info[:2])')" ]]
python /usr/local/share/ai-tg-bot/python/contract.py
python3 /usr/local/share/ai-tg-bot/python/contract.py

node --version >/dev/null
npm --version >/dev/null
openscad_version="$(openscad --version 2>&1 || true)"
grep -Fxq "OpenSCAD version 2026.09.29" <<<"$openscad_version"
dpkg-query -W -f='${Version}\n' povray | grep -Fq '3.7.0.10'
[[ "$(pdf-inspector --version)" == "1.27.2" ]]
office-contract

magick -size 2x2 xc:red "${tmp_dir}/image.png"
[[ "$(magick identify -format '%wx%h' "${tmp_dir}/image.png")" == "2x2" ]]
magick "${tmp_dir}/image.png" -resize 1x1 -strip "${tmp_dir}/image.jpg"
[[ "$(magick identify -format '%wx%h' "${tmp_dir}/image.jpg")" == "1x1" ]]

(
  export TMPDIR="$tmp_dir"
  cd "$tmp_dir"
  blood new hello
  cd hello
  # Inside Codex, /tmp/.git would put the temporary cache in the checkout.
  git init -q
  blood check
  blood test
  blood run
)

(
  [[ "$(uname -m)" == x86_64 ]] || exit 0
  export TMPDIR="$tmp_dir" XDG_CACHE_HOME="$tmp_dir/.cache"
  cd "$tmp_dir"
  examples=/usr/local/share/ai-tg-bot/bloodshot
  cp "$examples/example.json" "motion study.json"
  bloodshot project validate "motion study.json" --preflight
  bloodshot project render "motion study.json" --engine vulkan --codec h264 -o motion.mp4
  bloodshot sheet --in motion.mp4 --count 4 --tile-w 160 --out strip.png
  [[ "$(magick identify -format '%m' strip.png)" == PNG ]]
  cp "$examples/example.blood" "motion study.blood"
  bloodshot run "motion study.blood" --lint --json | jq -e '.clean and .frames == 90' >/dev/null
  bloodshot run "motion study.blood" --render film.mp4
  for movie in motion.mp4 film.mp4; do
    ffprobe -v error -select_streams v:0 -show_streams -of json "$movie" |
      jq -e '.streams[0] | .codec_name == "h264" and .pix_fmt == "yuv420p" and
        .width == 320 and .height == 180 and .nb_frames == "90"' >/dev/null
    # The gold dot moves from the left edge of its track to the right at 1.5 s.
    ffmpeg -nostdin -v error -xerror -i "$movie" -vf 'crop=320:2:0:110,format=gray' -f rawvideo - |
      python3 -c 'import sys
frames = sys.stdin.buffer.read()
assert len(frames) == 90 * 640
assert frames[30] > 140 > frames[290]
assert frames[45 * 640 + 30] < 140 < frames[45 * 640 + 290]'
  done
)

(
  [[ "$(uname -m)" == x86_64 ]] || exit 0
  cd "$tmp_dir"
  ba --version
  export BAKU_RUNTIME_DIR="$tmp_dir/baku"
  trap 'ba --session test session.shutdown >/dev/null' EXIT
  ba --session test script /usr/local/share/ai-tg-bot/baku/example.js --root "$PWD" |
    jq -e '.result.triangles > 0' >/dev/null
  [[ -s block.blend && "$(head -c 4 block.glb)" == glTF ]]
  [[ "$(magick identify -format '%m %w %h' block.png)" == "PNG 320 240" ]]
  magick block.png -format '%[fx:standard_deviation > 0.05]' info: | grep -qx 1
  ba --session test session.shutdown >/dev/null
  ba --session test session.open --path "$PWD/block.blend" | jq -e '.object_count == 3' >/dev/null
)

mkdir "${tmp_dir}/openscad"
cat > "${tmp_dir}/openscad/test.scad" <<'SCAD'
difference() {
  cube([20, 20, 10], center = true);
  cylinder(h = 12, d = 8, center = true, $fn = 48);
}
SCAD
openscad-build preview "${tmp_dir}/openscad/test.scad"
openscad-build final "${tmp_dir}/openscad/test.scad"
[[ -s "${tmp_dir}/openscad/test.preview.png" ]]
[[ -s "${tmp_dir}/openscad/test.final.png" ]]
[[ -s "${tmp_dir}/openscad/test.stl" ]]
[[ ! -e "${tmp_dir}/openscad/test.3mf" ]]
[[ "$(magick identify -quiet -format '%m %w %h' "${tmp_dir}/openscad/test.preview.png")" == "PNG 900 675" ]]
[[ "$(magick identify -quiet -format '%m %w %h' "${tmp_dir}/openscad/test.final.png")" == "PNG 1200 900" ]]
node - "${tmp_dir}/openscad/test.stl" <<'NODE'
const fs = require("node:fs");
const bytes = fs.readFileSync(process.argv[2]);
if (bytes.length < 84) throw new Error("STL is shorter than its binary header");
const triangles = bytes.readUInt32LE(80);
if (triangles < 1 || bytes.length !== 84 + triangles * 50) {
  throw new Error("STL does not have a valid binary triangle table");
}
if (bytes.length > 20 * 1024 * 1024) throw new Error("STL exceeds the bot delivery limit");
NODE

python3 - "${tmp_dir}/contract.pdf" <<'PY'
import sys

target = sys.argv[1]
stream = "BT\n/F1 18 Tf\n72 720 Td\n(PDF Inspector contract) Tj\nET"
objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n",
    "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    f"5 0 obj\n<< /Length {len(stream.encode())} >>\nstream\n{stream}\nendstream\nendobj\n",
]
pdf = "%PDF-1.4\n"
offsets = []
for obj in objects:
    offsets.append(len(pdf.encode()))
    pdf += obj
xref = len(pdf.encode())
pdf += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n"
pdf += "".join(f"{offset:010d} 00000 n \n" for offset in offsets)
pdf += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n"
with open(target, "wb") as handle:
    handle.write(pdf.encode())
PY

pdf-inspector detect "${tmp_dir}/contract.pdf" --json | jq -e '.pdfType == "TextBased" or .pdf_type == "text_based"' >/dev/null
pdf-inspector "${tmp_dir}/contract.pdf" -o "${tmp_dir}/contract.md"
grep -Fq 'PDF Inspector contract' "${tmp_dir}/contract.md"
pdfinfo "${tmp_dir}/contract.pdf" | grep -Eq '^Pages:[[:space:]]+1$'

python3 - "${tmp_dir}/scanned.pdf" <<'PY'
import sys, zlib

target = sys.argv[1]
width = height = 64
image = zlib.compress(bytes([255, 255, 255]) * width * height)
content = b"q\n612 0 0 792 0 0 cm\n/Im0 Do\nQ\n"
objects = [
    b"<< /Type /Catalog /Pages 2 0 R >>",
    b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>",
    f"<< /Type /XObject /Subtype /Image /Width {width} /Height {height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length {len(image)} >>\nstream\n".encode() + image + b"\nendstream",
    f"<< /Length {len(content)} >>\nstream\n".encode() + content + b"endstream",
]
pdf = bytearray(b"%PDF-1.4\n")
offsets = []
for index, obj in enumerate(objects, 1):
    offsets.append(len(pdf))
    pdf += f"{index} 0 obj\n".encode() + obj + b"\nendobj\n"
xref = len(pdf)
pdf += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode()
for offset in offsets:
    pdf += f"{offset:010d} 00000 n \n".encode()
pdf += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
with open(target, "wb") as handle:
    handle.write(pdf)
PY

pdf-inspector detect "${tmp_dir}/scanned.pdf" --json | jq -e '.pdfType == "Scanned"' >/dev/null
pdftoppm -f 1 -l 1 -singlefile -r 72 -jpeg "${tmp_dir}/scanned.pdf" "${tmp_dir}/contract-page"
[[ -s "${tmp_dir}/contract-page.jpg" ]]
[[ "$(magick identify -format '%m' "${tmp_dir}/contract-page.jpg")" == "JPEG" ]]

printf 'archive-ok' > "${tmp_dir}/archive-input"
(
  cd "${tmp_dir}"
  zip -q archive.zip archive-input
  unzip -tq archive.zip >/dev/null
)

printf 'zstd-round-trip' > "${tmp_dir}/zstd-input"
zstd -q "${tmp_dir}/zstd-input" -o "${tmp_dir}/zstd-input.zst"
zstd -q -d "${tmp_dir}/zstd-input.zst" -o "${tmp_dir}/zstd-output"
cmp "${tmp_dir}/zstd-input" "${tmp_dir}/zstd-output"

sqlite3 "${tmp_dir}/contract.db" 'create table checks(value); insert into checks values(1);'
[[ "$(sqlite3 "${tmp_dir}/contract.db" 'select value from checks;')" == 1 ]]

printf 'before\n' > "${tmp_dir}/patched.txt"
printf '%s\n' '--- patched.txt' '+++ patched.txt' '@@ -1 +1 @@' '-before' '+after' > "${tmp_dir}/change.patch"
(
  cd "${tmp_dir}"
  patch -s < change.patch
)
[[ "$(cat "${tmp_dir}/patched.txt")" == after ]]

printf 'int main(void) { return 0; }\n' > "${tmp_dir}/contract.c"
gcc "${tmp_dir}/contract.c" -o "${tmp_dir}/contract-c"
"${tmp_dir}/contract-c"

printf 'int main() { return 0; }\n' > "${tmp_dir}/contract.cpp"
g++ "${tmp_dir}/contract.cpp" -o "${tmp_dir}/contract-cpp"
"${tmp_dir}/contract-cpp"

source /etc/os-release
[[ "${ID}" == ubuntu && "${VERSION_ID}" == 26.10 ]]
[[ "$(id -u)" == 1000 ]]
[[ "$(id -g)" == 1000 ]]
[[ "$(id -un)" == user ]]
[[ "${HOME}" == /home/user ]]
[[ -w /home/user/workspace ]]

for forbidden_command in docker dockerd sshd chromium chromium-browser google-chrome playwright Xvfb xvfb-run; do
  if command -v "${forbidden_command}" >/dev/null 2>&1; then
    printf 'Forbidden command is installed: %s\n' "${forbidden_command}" >&2
    exit 1
  fi
done

printf 'ai-tg-bot Modal toolbox contract passed (Node.js %s, Python %s, uid=%s, gid=%s)\n' \
  "$(node --version)" \
  "$(python3 --version | cut -d' ' -f2)" \
  "$(id -u)" \
  "$(id -g)"
