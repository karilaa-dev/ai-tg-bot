import type { DevicePlatform } from "../../device-types.js";
import { newerVersion, stableVersion } from "../../device-versions.js";

export const installerNames = {
  windows: "ai-karilaa-windows-x64-setup.exe",
  macos: "ai-karilaa-macos-arm64.dmg",
};
export const clientReleases = "https://github.com/karilaa-dev/ai-karilaa-client/releases";

// These Mac updaters pass the signing requirement to codesign as a filename.
export function needsManualUpdate(platform: DevicePlatform, installed: string) {
  return platform === "macos" && stableVersion.test(installed)
    && !newerVersion("0.0.2", installed) && !newerVersion(installed, "0.0.6");
}

// Pin the download to the release the user reviewed. We don't know the Linux CPU.
export function clientReleaseUrl(platform: DevicePlatform, version: string) {
  if (!stableVersion.test(version)) return;
  if (platform === "linux") return `${clientReleases}/tag/v${version}`;
  if (platform === "macos" || platform === "windows") {
    return `${clientReleases}/download/v${version}/${installerNames[platform]}`;
  }
}
