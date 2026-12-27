const PDF_INSPECTOR_VERSION = "1.27.2";

const OPENSCAD_VERSION = "2026.09.29";
const OPENSCAD_SOURCE_REVISION = "be3ab1d231e30256f8b638108a08fdd7e72be1fd";
const OPENSCAD_NODE_SHA256 = "c04082eab7e7f504069ffa69fc9c67ea819cdb69bea0de8e8d0be03d5bcbdd1b";
const OPENSCAD_LICENSE_SHA256 = "1805a29c3bccbc0428ce0048a1dfdeb9b1867677410e99c89c3c30932ae8c7d5";
const POVRAY_VERSION = "3.7.0.10";

const IMAGEMAGICK_VERSION = "7.1.2-39";
const IMAGEMAGICK_COMMIT = "78c281cbc555634425fc09879061b6529f5201c7";
const IMAGEMAGICK_SOURCE_SHA256 = "c54333403a451e3c15256a32439d514a1d4ddd2626ef4f022c5791cfaabcabcf";

export const TOOLBOX_APT_PACKAGES = [
  "autoconf",
  "automake",
  "build-essential",
  "bzip2",
  "ca-certificates",
  "clang",
  "coreutils",
  "curl",
  "dnsutils",
  "fd-find",
  "file",
  "findutils",
  "fonts-dejavu-core",
  "fonts-noto-color-emoji",
  "gawk",
  "git",
  "gnupg",
  "gzip",
  "iproute2",
  "jq",
  "less",
  "libasound2t64",
  "libatk-bridge2.0-0t64",
  "libgbm1",
  "libnss3",
  "libxcomposite1",
  "libxdamage1",
  "libxrandr2",
  "libfontconfig1-dev",
  "libfreetype6-dev",
  "libgcc-s1",
  "libheif-dev",
  "libjpeg-dev",
  "libpng-dev",
  "librsvg2-dev",
  "libstdc++6",
  "libtiff-dev",
  "libtool",
  "libwebp-dev",
  "libxml2-dev",
  "nasm",
  "openssh-client",
  "patch",
  "pkg-config",
  "procps",
  "poppler-utils",
  "povray",
  "python3-pip",
  "python3-venv",
  "ripgrep",
  "sqlite3",
  "tar",
  "tree",
  "unzip",
  "wget",
  "xz-utils",
  "zip",
  "zstd",
] as const;

export function installOpenScadCommand(): string {
  return `set -euo pipefail
tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT
curl -fsSL "https://files.openscad.org/snapshots/OpenSCAD-${OPENSCAD_VERSION}-WebAssembly-node.zip" -o "$tmp_dir/openscad-node.zip"
printf '%s  %s\n' '${OPENSCAD_NODE_SHA256}' "$tmp_dir/openscad-node.zip" | sha256sum -c -
unzip -p "$tmp_dir/openscad-node.zip" openscad.js > "$tmp_dir/openscad.js"
install -Dm0755 "$tmp_dir/openscad.js" /usr/local/libexec/openscad/openscad.js
curl -fsSL "https://raw.githubusercontent.com/openscad/openscad/${OPENSCAD_SOURCE_REVISION}/COPYING" -o "$tmp_dir/COPYING"
printf '%s  %s\n' '${OPENSCAD_LICENSE_SHA256}' "$tmp_dir/COPYING" | sha256sum -c -
install -Dm0644 "$tmp_dir/COPYING" /usr/local/share/licenses/openscad/COPYING
openscad_version="$(openscad --version 2>&1 || true)"
grep -Fxq 'OpenSCAD version ${OPENSCAD_VERSION}' <<<"$openscad_version"
dpkg-query -W -f='\${Version}\n' povray | grep -F '${POVRAY_VERSION}'`;
}

export function installImageMagickCommand(): string {
  return `set -euo pipefail
tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT
curl -fsSL "https://codeload.github.com/ImageMagick/ImageMagick/tar.gz/${IMAGEMAGICK_COMMIT}" -o "$tmp_dir/imagemagick.tar.gz"
printf '%s  %s\n' '${IMAGEMAGICK_SOURCE_SHA256}' "$tmp_dir/imagemagick.tar.gz" | sha256sum -c -
mkdir "$tmp_dir/src"
tar -xzf "$tmp_dir/imagemagick.tar.gz" -C "$tmp_dir/src" --strip-components=1
cd "$tmp_dir/src"
./configure --prefix=/usr/local --disable-static --without-perl --with-fontconfig --with-freetype --with-heic --with-jpeg --with-png --with-rsvg --with-tiff --with-webp
make -j4
make install
ldconfig
magick -version | grep -F 'ImageMagick ${IMAGEMAGICK_VERSION}'`;
}

export function installPdfInspectorCommand(): string {
  return `set -euo pipefail
npm install -g --omit=dev --no-audit --no-fund '@firecrawl/pdf-inspector@${PDF_INSPECTOR_VERSION}'
[[ "$(pdf-inspector --version)" == '${PDF_INSPECTOR_VERSION}' ]]`;
}
