export const stableVersion = /^(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})$/;

export function newerVersion(latest?: string, installed?: string): boolean {
  if (!latest || !installed || !stableVersion.test(latest) || !stableVersion.test(installed)) return false;
  const a = latest.split(".").map(Number);
  const b = installed.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i]! > b[i]!;
  }
  return false;
}

export const minimumClientVersion = "0.0.12";

export function clientUpdateRequired(installed?: string): boolean {
  return !installed || !stableVersion.test(installed) || newerVersion(minimumClientVersion, installed);
}
