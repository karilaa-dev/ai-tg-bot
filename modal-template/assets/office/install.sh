#!/usr/bin/env bash
set -euo pipefail
bundle=$(cd -- "$(dirname -- "$0")" && pwd -P)
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y --no-install-recommends libreoffice-writer-nogui libreoffice-impress-nogui libreoffice-calc-nogui python3-uno fonts-crosextra-carlito fonts-crosextra-caladea fonts-liberation poppler-utils python3-venv
mkdir -p /opt/office/node /opt/office/licenses /opt/office/tests
cp "$bundle/package.json" "$bundle/package-lock.json" /opt/office/node/
npm ci --prefix /opt/office/node --omit=dev --ignore-scripts --no-audit --no-fund
python3 -m venv /opt/office/python
/opt/office/python/bin/pip install --require-hashes -r "$bundle/requirements.txt"
case $(uname -m) in
 x86_64) platform=x64; digest=e70f7d9373caa6ca95ff5667ace76746a9aab2a51287bfeffee299a7cc58d166 ;;
 aarch64|arm64) platform=arm64; digest=e8425f900d88efc153cfcfab43b97976e186617dfda0d67194b40f62a17d77e9 ;;
 *) printf 'Unsupported Office architecture\n' >&2; exit 1 ;;
esac
staging=$(mktemp -d)
trap 'rm -rf "$staging"' EXIT
curl -fsSL "https://github.com/kklimuk/docx-cli/releases/download/v0.29.0/docx-linux-$platform" -o "$staging/docx"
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
printf 'Office installed size (KiB): '
du -sk /opt/office /usr/lib/libreoffice /usr/share/libreoffice 2>/dev/null || true
