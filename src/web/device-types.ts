export type DevicePlatform = "windows" | "macos" | "linux";
export type DeviceMode = "auto" | "full";
export const deviceIcons = ["laptop", "desktop", "server", "mini", "workstation"] as const;
export type DeviceIcon = typeof deviceIcons[number];

// Full access always requires a fresh grant. Only the initial reading
// delay depends on the platform of the selected computer.
export function fullAccessDelaySeconds(platform: DevicePlatform): number {
  return platform === "linux" ? 0 : 5;
}

export interface ClientDevice {
  id: string;
  name: string;
  icon?: DeviceIcon;
  platform: DevicePlatform;
  online: boolean;
  autoEnabled: boolean;
  fullEnabled: boolean;
  defaultFolder: string;
  connectionId?: string;
  verified?: boolean;
  clientVersion?: string;
  codexVersion?: string;
  clientUpdate?: boolean;
  codexUpdate?: boolean;
  busy?: boolean;
}

export interface DeviceTarget {
  deviceId: string;
  folder?: string;
  mode: DeviceMode;
  confirmation?: string;
}

export interface DeviceWorkspace {
  deviceId: string;
  name: string;
  icon?: DeviceIcon;
  platform: DevicePlatform;
  folder: string;
  mode: DeviceMode;
  defaultLocation?: true;
  windowsSandbox?: "mxc" | "elevated";
}
