"""Bootstrap the pinned compiler on a clean GitHub Actions runner."""
import hashlib
import os
from pathlib import Path
import platform
import subprocess
import sys
import tempfile

VERSION = "0.0.26"
ARCHIVES = {
    "linux": ("linux-x86_64.tar.gz", "48d8559540831112ae35d5699db990eec5176566eee8e3ac29505fd34e62c1e6"),
    "darwin": ("macos-arm64.tar.gz", "d057a989731a975d68da322a5cee546b72dff5a0553ae9a7df0bf3cdbe2bf028"),
    "win32": ("windows-x86_64.zip", "99ce754484151e748bb0a02d67c5e2889c25ba56f1b1a805a28bc4d96d3f3cbb"),
}
base = f"https://github.com/anomalyco/blood/releases/download/v{VERSION}"
directory = Path(tempfile.mkdtemp(dir=os.environ["RUNNER_TEMP"]))
root = directory / "toolchain"


def fetch(url, digest):
    dest = directory / url.rsplit("/", 1)[1]
    subprocess.run(["curl", "--fail", "--location", "--silent", "--show-error", "--retry", "3",
                    "--proto", "=https", "-o", str(dest), url], check=True)
    if hashlib.sha256(dest.read_bytes()).hexdigest() != digest:
        raise RuntimeError("Unexpected Blood compiler digest")
    return dest


suffix, checksum = ARCHIVES[sys.platform]
if sys.platform == "linux" and platform.machine() == "aarch64":
    suffix, checksum = "linux-arm64.tar.gz", "5dfb7513c951b806aa32caf6c2bfedefd07e509571634624f5f27062ad219870"
archive = fetch(f"{base}/blood-{VERSION}-{suffix}", checksum)
if sys.platform == "win32":
    installer = fetch(f"https://raw.githubusercontent.com/anomalyco/blood/v{VERSION}/tools/install/install.ps1",
                      "1c80c4dfb0140b60b75ca2821d3651321e045806b4325b7913be9db40be9d156")
    sums = fetch(f"{base}/SHA256SUMS.txt", "52d9e93dadad7a858957e3ec37fc831cbd6251f8b777c04eb5026dcd41285f61")
    subprocess.run(["pwsh", "-NoProfile", "-File", installer, "-Version", VERSION, "-InstallRoot", root,
                    "-NoPathUpdate", "-ArchivePath", archive, "-ChecksumsPath", sums, "-ExpectedSha256", checksum],
                   check=True)
    root /= "bin"
else:
    root.mkdir()
    subprocess.run(["tar", "-xzf", archive, "-C", root], check=True)
with open(os.environ["GITHUB_PATH"], "a", encoding="utf-8") as output:
    print(root, file=output)
