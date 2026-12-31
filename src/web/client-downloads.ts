import { clientUpdateRequired, stableVersion } from "./device-versions.js";

// Only offer installers from the public desktop release. CI artifacts can be unsigned.
const installerNames = new Set([
  "ai-karilaa-windows-x64-setup.exe",
  "ai-karilaa-macos-arm64.dmg",
  "ai-karilaa-linux-x86_64.tar.gz",
  "ai-karilaa-linux-aarch64.tar.gz",
]);

export function publishedInstallers(release: unknown): string[] {
  if (!release || typeof release !== "object" || !("assets" in release) || !Array.isArray(release.assets)
    || !("tag_name" in release) || typeof release.tag_name !== "string" || !release.tag_name.startsWith("v")
    || clientUpdateRequired(release.tag_name.slice(1))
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

async function stableRelease(repo: string, prefix: string) {
  try {
    const response = await fetch("https://api.github.com/repos/" + repo + "/releases/latest", {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "AI-KaRiLaA" },
      redirect: "error", signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return;
    const release = await response.json() as { draft: boolean; prerelease: boolean; tag_name: string };
    if (release.draft !== false || release.prerelease !== false || !release.tag_name.startsWith(prefix)) return;
    if (prefix === "v" && publishedInstallers(release).length !== installerNames.size) return;
    const version = release.tag_name.slice(prefix.length);
    if (stableVersion.test(version)) return version;
  } catch { /* A missing version disables the corresponding action. */ }
}

// Cache only release metadata. A client still resolves and verifies the
// installer itself. The API accepts no download URL, script or target version.
export function deviceVersionCatalog() {
  let cache: { until: number; result: Promise<{ client?: string; codex?: string }> } | undefined;
  return () => {
    if (!cache || Date.now() >= cache.until) {
      const result = Promise.all([
        stableRelease("karilaa-dev/ai-karilaa-client", "v"), stableRelease("openai/codex", "rust-v"),
      ]).then(([client, codex]) => ({ client, codex }));
      cache = { until: Date.now() + 300_000, result };
    }
    return cache.result;
  };
}
