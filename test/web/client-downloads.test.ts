import { expect, it, vi } from "vitest";
import { clientDownloadCatalog, publishedInstallers } from "../../src/web/client-downloads.js";
import { clientReleaseUrl, needsManualUpdate } from "../../src/web/client/chat/computer-installer.js";

const installer = { name: "ai-karilaa-windows-x64-setup.exe", size: 21, state: "uploaded" };
const release = { tag_name: "v0.0.12", draft: false, prerelease: false, assets: [installer] };

it("offers a manual DMG for Mac versions with the broken update verifier only", () => {
  for (const version of ["0.0.2", "0.0.5", "0.0.6"]) {
    expect(needsManualUpdate("macos", version)).toBe(true);
    expect(needsManualUpdate("windows", version)).toBe(false);
    expect(needsManualUpdate("linux", version)).toBe(false);
  }
  for (const version of ["0.0.1", "0.0.7", "0.0.10", "0.1.0", "0.0.5-beta", ""]) {
    expect(needsManualUpdate("macos", version)).toBe(false);
  }
});

it("pins manual updates to the reviewed stable release and fixed platform assets", () => {
  const root = "https://github.com/karilaa-dev/ai-karilaa-client/releases";
  expect(clientReleaseUrl("macos", "0.0.6")).toBe(root + "/download/v0.0.6/ai-karilaa-macos-arm64.dmg");
  expect(clientReleaseUrl("windows", "0.0.6")).toBe(root + "/download/v0.0.6/" + installer.name);
  expect(clientReleaseUrl("linux", "0.0.6")).toBe(root + "/tag/v0.0.6");
  for (const version of ["", "latest", "0.0.6#other", "../../latest", "https://example.org", "0.0.6/other"]) {
    expect(clientReleaseUrl("macos", version)).toBeUndefined();
  }
});

it("lists only finished installers from stable public desktop releases", () => {
  for (const tag_name of ["v0.0.11", "v0.0.012", "v0.0.12-beta", "0.0.12", ""]) {
    expect(publishedInstallers({ ...release, tag_name })).toEqual([]);
  }
  expect(publishedInstallers({ ...release, tag_name: "v0.1.0" })).toEqual([installer.name]);
  expect(publishedInstallers({ ...release, draft: true })).toEqual([]);
  expect(publishedInstallers({ ...release, prerelease: true })).toEqual([]);
  expect(publishedInstallers({ ...release, assets: [
    { ...installer, state: "open" }, { ...installer, size: 0 }, { ...installer, name: "ai-karilaa-windows-x64-setup-unsigned.exe" },
    { ...installer, name: "../setup" }, { ...installer, name: "ai-karilaa-linux-aarch64.tar.gz" }, installer,
  ] })).toEqual(["ai-karilaa-linux-aarch64.tar.gz", installer.name]);
});

it("shares one request across sessions and treats a missing release as unavailable", async () => {
  const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 404 }));
  try {
    const downloads = clientDownloadCatalog();
    expect(await Promise.all([downloads(), downloads()])).toEqual([[], []]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally { fetcher.mockRestore(); }
});
