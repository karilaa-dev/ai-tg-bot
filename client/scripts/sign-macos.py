"""Sign, notarize and staple one release artifact from package-macos.sh.

rcodesign 0.29.0 accepts PEM and unified App Store Connect JSON from
/dev/stdin. Keep credentials in memory and off the runner's keychain.
"""

import base64
import binascii
import json
import os
from pathlib import Path
import plistlib
import re
import subprocess
import sys
import time


def run(*args, data=None, pass_fds=(), timeout=300, check=True):
    # Signer and notary diagnostics can include identity data or upload URLs.
    # Print our own status and errors, never their output or the environment.
    result = subprocess.run(args, input=data, pass_fds=pass_fds, capture_output=True, timeout=timeout)
    if check and result.returncode:
        raise SystemExit(f"{Path(args[0]).name} failed during {args[1]} (exit {result.returncode}).")
    return result


def signing_identity(p12, password):
    # Select the certificate associated with the key. rcodesign automatically
    # supplies the Apple G2 chain. Its direct P12 reader can select the last
    # certificate in a multi-certificate archive instead of the leaf.
    openssl = Path("/opt/homebrew/opt/openssl@3/bin/openssl")
    if not openssl.exists():
        openssl = "openssl"
    if len(password) > 1023 or b"\n" in password or b"\r" in password:
        raise SystemExit("Expected a single-line PKCS#12 password.")
    for extra in [(), ("-legacy",)]:
        read_fd, write_fd = os.pipe()
        with os.fdopen(read_fd, "rb"):
            with os.fdopen(write_fd, "wb") as stream:
                stream.write(password + b"\n")
            result = run(openssl, "pkcs12", *extra, "-clcerts", "-nodes", "-passin", f"fd:{read_fd}",
                         data=p12, pass_fds=(read_fd,), check=False)
        if not result.returncode:
            pem = result.stdout
            if pem.count(b"-----BEGIN CERTIFICATE-----") == 1 and pem.count(b"-----BEGIN PRIVATE KEY-----") == 1:
                return pem
    raise SystemExit("Could not extract one Developer ID Application identity from the PKCS#12 archive.")


def credentials():
    # Remove all five variables before starting any child process.
    try:
        pem = os.environ.pop("APPLE_API_KEY").strip().splitlines()
        key_id = os.environ.pop("APPLE_API_KEY_ID").strip()
        issuer = os.environ.pop("APPLE_API_ISSUER").strip()
        certificate = os.environ.pop("APPLE_CERTIFICATE")
        password = os.environ.pop("APPLE_CERTIFICATE_PASSWORD").encode()
        p12 = base64.b64decode("".join(certificate.split()), validate=True)
        if (not key_id or not issuer or len(pem) < 3 or pem[0] != "-----BEGIN PRIVATE KEY-----"
                or pem[-1] != "-----END PRIVATE KEY-----"):
            raise ValueError()
        der = "".join(pem[1:-1])
        base64.b64decode(der, validate=True)
    except (KeyError, ValueError, binascii.Error):
        raise SystemExit("Missing or malformed Apple signing credentials.") from None
    api = json.dumps({"key_id": key_id, "issuer_id": issuer, "private_key": der}).encode()
    return signing_identity(p12, password), api


def sign(path, identity, *options):
    print(f"Signing {path.name}", flush=True)
    run("rcodesign", "sign", "--config-file", "/dev/null", "--pem-file", "/dev/stdin",
        "--timestamp-url", "http://timestamp.apple.com/ts01", *options, path, data=identity)


def verify(path):
    nested = ["--deep"] if path.suffix == ".app" else []
    run("codesign", "--verify", "--strict", "--all-architectures", *nested, path)
    info = run("codesign", "--display", "--verbose=4", path).stderr
    if (b"Authority=Developer ID Application:" not in info or b"Timestamp=" not in info
            or (path.suffix != ".dmg" and not re.search(rb"flags=[^\n]*\bruntime\b", info))):
        raise SystemExit(f"Missing Developer ID, timestamp or hardened runtime on {path.name}.")


def sign_app(app, identity):
    contents = app / "Contents"
    metadata = plistlib.loads((contents / "Info.plist").read_bytes())
    main = contents / "MacOS" / metadata["CFBundleExecutable"]
    if not main.is_file() or main.is_symlink():
        raise SystemExit("Missing application executable.")
    # Resources/core includes the Blood client, Go adapter, Codex and its
    # helpers. Include new Mach-O binaries and libraries regardless of suffix.
    native = []
    for path in sorted(contents.rglob("*")):
        if path == main or path.is_symlink() or not path.is_file():
            continue
        if b"Mach-O" in run("file", "-b", path).stdout:
            name = re.sub(r"[^A-Za-z0-9.-]", "-", str(path.relative_to(contents)))
            identifier = metadata["CFBundleIdentifier"] + "." + name
            sign(path, identity, "--for-notarization", "--binary-identifier", identifier)
            native.append(path)
    if not {"ka-client", "ka-io", "codex"}.issubset({path.name for path in native}):
        raise SystemExit("Missing native client executables.")
    # Seal resources last, leaving the already signed nested binaries intact.
    sign(app, identity, "--for-notarization", "--shallow")
    for path in native:
        verify(path)


def notarize(path, api):
    print(f"Submitting {path.name} to Apple's notary service", flush=True)
    # rcodesign archives directories and checks for Accepted when --wait is set.
    run("rcodesign", "notary-submit", "--config-file", "/dev/null", "--api-key-file", "/dev/stdin",
        "--wait", "--max-wait-seconds", "1800", path, data=api, timeout=2100)
    # The ticket may take a short time to become available after acceptance.
    for delay in (0, 10, 30):
        time.sleep(delay)
        if not run("xcrun", "stapler", "staple", path, check=False).returncode:
            break
    else:
        raise SystemExit(f"Could not staple {path.name}.")
    run("xcrun", "stapler", "validate", path)
    verify(path)
    if path.suffix == ".app":
        run("spctl", "--assess", "--type", "execute", path)
    else:
        run("hdiutil", "verify", path)
        run("spctl", "--assess", "--type", "open", "--context", "context:primary-signature", path)
    print(f"Verified signed and notarized {path.name}", flush=True)


def main():
    if len(sys.argv) != 2 or Path(sys.argv[1]).suffix not in (".app", ".dmg"):
        raise SystemExit("Expected an app bundle or disk image.")
    path = Path(sys.argv[1]).absolute()
    os.environ["LC_ALL"] = "C"
    identity, api = credentials()
    if path.suffix == ".app":
        sign_app(path, identity)
    else:
        sign(path, identity, "--binary-identifier", "app.karilaa.ai.client.dmg")
    verify(path)
    notarize(path, api)


if __name__ == "__main__":
    try:
        main()
    except (OSError, subprocess.TimeoutExpired):
        raise SystemExit("A macOS release tool was unavailable, timed out or could not read the package.") from None
