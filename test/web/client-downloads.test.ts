import { expect, it, vi } from "vitest";
import { clientDownloadCatalog, publishedInstallers } from "../../src/web/client-downloads.js";

const installer = { name: "ai-karilaa-windows-x64-setup.exe", size: 21, state: "uploaded" };
const release = { draft: false, prerelease: false, assets: [installer] };

it("lists only finished installers from stable public desktop releases", () => {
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
