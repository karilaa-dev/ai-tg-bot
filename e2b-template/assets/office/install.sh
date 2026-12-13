#!/usr/bin/env bash
set -euo pipefail
bundle=$(cd -- "$(dirname -- "$0")" && pwd -P)
exec 9>/var/lock/ai-tg-bot-office-install.lock
flock -x 9
revision=$(cd "$bundle" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1)
if [[ -n ${1:-} ]] && [[ $revision != "$1" ]]; then
  printf 'Office upload revision mismatch\n' >&2
  exit 1
fi
# Only complete, verified uploads may replace the active bundle. Hold this lock
# through installation so rolling application versions cannot mix their files.
active_bundle=/usr/local/share/ai-tg-bot/office
if [[ $bundle != "$active_bundle" ]]; then
  previous_bundle=$(mktemp -d "${active_bundle}.previous.XXXXXX")
  rmdir "$previous_bundle"
  if [[ -e $active_bundle ]]; then mv -T "$active_bundle" "$previous_bundle"; fi
  if ! mv -T "$bundle" "$active_bundle"; then
    if [[ -e $previous_bundle ]]; then mv -T "$previous_bundle" "$active_bundle"; fi
    exit 1
  fi
  bundle=$active_bundle
  rm -rf -- "$previous_bundle"
fi
if [[ -f /opt/office/installed-revision ]] && [[ $(cat /opt/office/installed-revision) == "$revision" ]]; then
  /usr/local/bin/docx --version >/dev/null
  /opt/office/python/bin/python -c 'import docx, docxcompose, pptx, openpyxl, lxml, pypdf, office_package, office_content, office_uno'
  libreoffice --version >/dev/null
  exit 0
fi
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y --no-install-recommends libreoffice-writer-nogui libreoffice-impress-nogui libreoffice-calc-nogui python3-uno fonts-crosextra-carlito fonts-crosextra-caladea fonts-liberation poppler-utils python3-venv
mkdir -p /opt/office/node /opt/office/licenses /opt/office/tests
cp "$bundle/package.json" "$bundle/package-lock.json" /opt/office/node/
npm ci --prefix /opt/office/node --omit=dev --ignore-scripts --no-audit --no-fund
python3 -m venv /opt/office/python
/opt/office/python/bin/pip install --require-hashes -r "$bundle/requirements.txt"
case $(uname -m) in
 x86_64) platform=x64; digest=9429431c38bc2cebe67f689decc96bdb1043758887919fa7dbf447da003a2fa4 ;;
 aarch64|arm64) platform=arm64; digest=f8a8c86a64571c7f3926c058c81b8b1e7456123ba22ce542ae1ec6e4ae6a5918 ;;
 *) printf 'Unsupported Office architecture\n' >&2; exit 1 ;;
esac
staging=$(mktemp -d)
trap 'rm -rf "$staging"' EXIT
curl -fsSL "https://github.com/kklimuk/docx-cli/releases/download/v0.26.0/docx-linux-$platform" -o "$staging/docx"
printf '%s  %s\n' "$digest" "$staging/docx" | sha256sum -c -
install -m0755 "$staging/docx" /usr/local/bin/docx
cp -R "$bundle/licenses/." /opt/office/licenses/
site_packages=$(/opt/office/python/bin/python -c 'import sysconfig; print(sysconfig.get_path("purelib"))')
install -m0644 "$bundle/office_package.py" "$bundle/office_content.py" "$bundle/office_uno.py" "$site_packages/"
install -m0755 "$bundle/office-files.py" /usr/local/bin/office-files
install -m0755 "$bundle/office-python" /usr/local/bin/office-python
install -m0755 "$bundle/pptxgenjs-run" /usr/local/bin/pptxgenjs-run
install -m0644 "$bundle/pptx-helpers.cjs" /opt/office/node/pptx-helpers.cjs
install -m0644 "$bundle/example-deck.cjs" /opt/office/node/example-deck.cjs
install -m0644 "$bundle/example-report.py" /opt/office/example-report.py
install -m0755 "$bundle/contract.sh" /usr/local/bin/office-contract
install -m0644 "$bundle/office-regressions.py" /opt/office/tests/office-regressions.py
fc-cache -f
/usr/local/bin/office-contract
rm -f /usr/local/bin/officecli /usr/local/libexec/officecli-bin
rm -rf /usr/local/share/officecli
printf '%s' "$revision" > /opt/office/installed-revision
printf 'Office installed size (KiB): '
du -sk /opt/office /usr/lib/libreoffice /usr/share/libreoffice 2>/dev/null || true
