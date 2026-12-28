#!/usr/bin/env bash
# Offline checks. Stub the user service manager, executor and pairing endpoint.
set -euo pipefail
root=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
testdir=$(mktemp -d)
trap 'rm -rf -- "$testdir"' EXIT
export HOME="$testdir/Home with spaces"
export XDG_CONFIG_HOME="$HOME/.config"
export XDG_RUNTIME_DIR="$testdir"
export PATH="$testdir/bin:$PATH"
package="$testdir/AI KaRiLaA"
mkdir -p "$HOME" "$testdir/bin" "$package/core"
cp "$root/platform/linux/"{install.sh,ai-karilaa.service} "$package/"
cat > "$testdir/bin/systemctl" <<'STUB'
#!/usr/bin/env bash
set -eu
[[ $1 == --user ]]
echo "$*" >> "$HOME/calls"
[[ $2 != is-active ]]
STUB
cat > "$package/core/ka-client" <<'STUB'
#!/usr/bin/env bash
set -eu
[[ $# == 1 && $1 == setup ]]
mapfile -t input
[[ ${#input[@]} == 4 && ${input[0]} == https://example.invalid && ${input[1]} == fake-code &&
   ${input[2]} == "My computer" && ${input[3]} == "$HOME/My files" && -w "${input[3]}" ]]
STUB
chmod +x "$testdir/bin/systemctl" "$package/core/ka-client"
install_test() {
  printf '%s\n' https://example.invalid 'My computer' "$HOME/My files" "$1" "$2" | "$package/install.sh" > /dev/null
}
if install_test fake-code n; then echo 'Installed without consent' >&2; exit 1; fi
if install_test wrong-code y 2>/dev/null; then echo 'Installed with invalid code' >&2; exit 1; fi
[[ ! -e "$XDG_CONFIG_HOME/systemd/user/ai-karilaa.service" ]]
install_test fake-code y
service="$XDG_CONFIG_HOME/systemd/user/ai-karilaa.service"
cmp "$package/ai-karilaa.service" "$service"
[[ -x "$HOME/.local/lib/ai-karilaa/core/ka-client" ]]
grep -Fxq -- '--user enable --now ai-karilaa.service' "$HOME/calls"
if command -v systemd-analyze >/dev/null; then
  systemd-analyze --user verify "$service"
fi

# The macOS launch/termination code uses POSIX process groups, testable on Linux.
cat > "$testdir/group.c" <<'EOF_C'
#include "worker.h"
#include <assert.h>
#include <signal.h>
#include <unistd.h>
int main(int argc, char **argv) {
    assert(argc == 2);
    int pid = ka_launch(argv[1], 1);
    assert(pid > 0 && getpgid(pid) == pid);
    int status = -1;
    for (int i = 0; i < 100 && status < 0; ++i) {
        usleep(10000);
        status = ka_poll(pid);
    }
    assert(status == 42);
    pid = ka_launch(argv[1], 0);
    assert(pid > 0 && getpgid(pid) == pid);
    assert(ka_poll(pid) == -1);
    ka_stop(pid);
    assert(kill(pid, 0) == -1);
}
EOF_C
cat > "$testdir/executor" <<'STUB'
#!/usr/bin/env bash
[[ $1 == run ]] || exit 2
if [[ ${2:-} == --disable-auto ]]; then exit 42; fi
exec sleep 5
STUB
chmod +x "$testdir/executor"
cc -Wall -Werror -Wextra -I"$root/platform/macos" "$root/platform/macos/worker.c" "$testdir/group.c" -o "$testdir/group"
"$testdir/group" "$testdir/executor"
echo 'Installer and process-group checks passed.'
