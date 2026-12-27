import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

it("publishes complete Sound files once and rejects redirects, invalid paths, hosts and lengths", () => {
  const test = `
from io import BytesIO
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

save = run_path("modal-template/save-sound.py")["save"]
url = "https://sdmnttest.oaiusercontent.com/file?sig=private"
link = dict(type="resource_link", uri="sediment://file_clip", name="sound-1s-abcdef123456.wav",
            mimeType="audio/wav", size=4, _meta={"openai/downloadUrl": url})
with TemporaryDirectory() as folder, patch.dict(save.__globals__, OUTPUT=Path(folder), HTTPSConnection=Mock()) as env:
    https = env["HTTPSConnection"]
    def response(status, data):
        stream = BytesIO(data)
        stream.status = status
        https.return_value.getresponse.return_value = stream
    def reject(**changes):
        try:
            save({**link, **changes})
        except ValueError:
            return
        raise AssertionError("unexpected success")
    reject(name="../clip.wav")
    reject(size=116_000_001)
    reject(_meta={"openai/downloadUrl": "https://sdmnttest.oaiusercontent.com.example.org/file"})
    https.assert_not_called()
    for code, data in [(302, b"test"), (200, b"abc"), (200, b"abcde")]:
        response(code, data)
        reject()
        assert not list(Path(folder).iterdir())
    response(200, b"test")
    save(link)
    https.return_value.request.assert_called_with("GET", "/file?sig=private")
    https.reset_mock()
    save(link)
    https.assert_not_called()
    assert (Path(folder) / link["name"]).read_bytes() == b"test"
    response(200, b"data")
    save({**link, "name": "state.dat", "mimeType": "application/octet-stream"})
    assert (Path(folder) / "state.dat").read_bytes() == b"data"
`;
  expect(execFileSync("python3", ["-I", "-c", test], { encoding: "utf8" })).toBe("");
});
