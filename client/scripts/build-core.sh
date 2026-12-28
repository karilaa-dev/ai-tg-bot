#!/usr/bin/env bash
set -euo pipefail
root=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
mkdir -p -- "${1:?Supply an output directory}"
out=$(cd -- "$1" && pwd -P)
cd "$root"
case "$(uname -s)-$(uname -m)" in
    Linux-x86_64) arch=linux-x64 ;;
    Linux-aarch64) arch=linux-arm64 ;;
    Darwin-arm64) arch=darwin-arm64 ;;
    *) echo 'Unsupported client platform.' >&2; exit 1 ;;
esac
vendor=("$root"/../node_modules/@openai/codex-"$arch"/vendor/*)
[[ -x "${vendor[0]}/bin/codex" && ${#vendor[@]} == 1 ]] || {
  echo 'Run bun install --frozen-lockfile in the project root first.' >&2; exit 1
}
blood load .
blood test
blood build --release -o "$out/ka-client"
(cd io && go build -mod=readonly -trimpath -o "$out/ka-io" .)
cp -R "${vendor[0]}"/bin/. "$out/"
for name in codex-path codex-resources codex-package.json; do
    if [[ -e "${vendor[0]}/$name" ]]; then cp -R "${vendor[0]}/$name" "$out/"; fi
done
(cd io && KARILAA_TEST_CLIENT="$out/ka-client" go test -count=1 ./...)
