// Only offer installers from the public desktop release. CI artifacts can be unsigned.
const installerNames = new Set([
  "ai-karilaa-windows-x64-setup.exe",
  "ai-karilaa-macos-arm64.dmg",
  "ai-karilaa-linux-x86_64.tar.gz",
  "ai-karilaa-linux-aarch64.tar.gz",
]);

export function publishedInstallers(release: unknown): string[] {
  if (!release || typeof release !== "object" || !("assets" in release) || !Array.isArray(release.assets)
    || !("draft" in release) || release.draft !== false || !("prerelease" in release) || release.prerelease !== false) return [];
  return release.assets.flatMap(asset => asset?.state === "uploaded" && asset.size > 0 && installerNames.has(asset.name) ? [asset.name] : []);
}

export function clientDownloadCatalog() {
  let until = 0;
  let pending: Promise<string[]>;
  return () => {
    if (Date.now() >= until) {
      until = Date.now() + 300_000;
      pending = fetch("https://api.github.com/repos/karilaa-dev/ai-karilaa-client/releases/latest", {
        headers: { Accept: "application/vnd.github+json", "User-Agent": "AI-KaRiLaA" },
        signal: AbortSignal.timeout(5_000), redirect: "error",
      }).then(async response => {
        if (response.status === 404) return [];
        if (!response.ok) throw new Error("Release catalog unavailable");
        return publishedInstallers(await response.json());
      }).catch(error => {
        until = Date.now() + 60_000;
        throw error;
      });
    }
    return pending;
  };
}
