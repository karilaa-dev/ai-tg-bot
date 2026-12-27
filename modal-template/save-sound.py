"""Save native Sound results in the current chat, outside model-writable paths."""
from http.client import HTTPSConnection
import json
import os
from pathlib import Path
import re
import sys
import tempfile
from urllib.parse import urlsplit

OUTPUT = Path("/home/user/sound")


def save(link):
    if link["type"] != "resource_link" or not link["uri"].startswith("sediment://"):
        raise ValueError()
    name, size = link["name"], link["size"]
    extensions, limit = {
        "audio/wav": ("wav", 116_000_000),
        "application/octet-stream": ("dat|latents", 10 * 1024 * 1024),
    }[link["mimeType"]]
    if type(size) is not int or not 0 < size <= limit or not re.fullmatch(
            rf"[a-zA-Z0-9_-][a-zA-Z0-9_.-]{{0,200}}\.({extensions})", name):
        raise ValueError()
    url = urlsplit(link["_meta"]["openai/downloadUrl"])
    if url.scheme != "https" or not re.fullmatch(r"sdmnt[a-z0-9]+\.oaiusercontent\.com", url.netloc):
        raise ValueError()

    target = OUTPUT / name
    if target.exists():
        if target.stat().st_size != size:
            raise ValueError()
        return
    # No redirects. Publish only complete files, so a concurrent reader can
    # safely start as soon as the advertised filename appears.
    connection = HTTPSConnection(url.netloc, timeout=60)
    try:
        connection.request("GET", url.path + ("?" + url.query if url.query else ""))
        with connection.getresponse() as response, tempfile.NamedTemporaryFile(dir=OUTPUT, delete=False) as tmp:
            try:
                if response.status != 200:
                    raise ValueError()
                while chunk := response.read(min(65536, size + 1)):
                    size -= len(chunk)
                    if size < 0:
                        raise ValueError()
                    tmp.write(chunk)
                if size:
                    raise ValueError()
                tmp.close()
                os.replace(tmp.name, target)
            finally:
                Path(tmp.name).unlink(missing_ok=True)
    finally:
        connection.close()


if __name__ == "__main__":
    failed = False
    for resource in json.load(sys.stdin):
        try:
            save(resource)
        except Exception:
            # Provider diagnostics can include the signed URL. Preserve any
            # usable WAV even if its continuation could not be retrieved.
            failed = True
    sys.exit(int(failed))
