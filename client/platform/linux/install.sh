#!/usr/bin/env bash
set -euo pipefail
umask 077

if (( EUID == 0 )); then
  echo 'Run this installer as your desktop user, without sudo.' >&2
  exit 1
fi
package=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
target=$HOME/.local/lib/ai-karilaa
units=${XDG_CONFIG_HOME:-"$HOME/.config"}/systemd/user
unit=ai-karilaa.service
[[ -x "$package/core/ka-client" && -f "$package/$unit" ]] || {
  echo 'Run install.sh from the extracted AI KaRiLaA Linux package.' >&2
  exit 1
}
systemctl --user show --property=Version --value >/dev/null || {
  echo 'Sign in to a desktop session with a systemd user manager first.' >&2
  exit 1
}

cat <<'NOTICE'
Connect this computer to AI KaRiLaA
Open New chat on your website, then choose Connect a computer.
Use a code from your own account only. That account will be able to run
commands and read files. Auto uses the Codex sandbox. Full access can
modify files anywhere your user can write, without individual prompts.
The client will run as your user whenever you sign in.
NOTICE
read -r -p 'Website URL (https://…): ' server
read -r -p "Computer name [$(hostname)]: " name
read -r -p "Default folder [$HOME/AI KaRiLaA]: " folder
name=${name:-$(hostname)}
folder=${folder:-"$HOME/AI KaRiLaA"}
[[ "$folder" == /* && "$folder" != / ]] || { echo 'Choose an absolute folder below /.' >&2; exit 1; }
read -r -s -p 'One-time code: ' code
printf '\n'
[[ -n "$server" && -n "$code" ]] || { echo 'The URL and code are required.' >&2; exit 1; }
if systemctl --user is-active --quiet "$unit"; then
  echo 'Installing will also disconnect the running client and stop its tasks.'
fi
read -r -p 'Allow access and start this client at login? [y/N] ' allow
[[ "$allow" =~ ^[Yy]([Ee][Ss])?$ ]] || exit 1

if [[ -e "$target/core" && ! -x "$target/core/ka-client" ]]; then
  echo 'The installation directory contains an unrecognized application.' >&2
  exit 1
fi
mkdir -p -- "$folder" "$target" "$units"
folder=$(cd -- "$folder" && pwd -P)
[[ -w "$folder" && -x "$folder" ]] || { echo 'Folder needs write access.' >&2; exit 1; }
stage=$(mktemp -d "$target/install.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
cp -R -- "$package/core" "$stage/core"
if ! printf '%s\n' "$server" "$code" "$name" "$folder" | (cd "$stage/core" && ./ka-client setup); then
  echo 'Pairing failed. Check the URL, folder and code, then run this installer again.' >&2
  exit 1
fi
unset code

if systemctl --user is-active --quiet "$unit"; then
  systemctl --user stop "$unit"
fi
if [[ -e "$target/core" ]]; then mv -- "$target/core" "$stage/previous"; fi
if ! mv -- "$stage/core" "$target/core"; then
  if [[ -e "$stage/previous" ]]; then mv -- "$stage/previous" "$target/core"; fi
  exit 1
fi
install -m 600 "$package/$unit" "$units/$unit"
systemctl --user daemon-reload
systemctl --user enable --now "$unit"
printf 'Installed. To disconnect, run systemctl --user stop %s\n' "$unit"
