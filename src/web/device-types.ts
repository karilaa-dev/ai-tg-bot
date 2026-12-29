export type DevicePlatform = "windows" | "macos" | "linux";
export type DeviceMode = "auto" | "full";

export interface ClientDevice {
  id: string;
  name: string;
  platform: DevicePlatform;
  online: boolean;
  autoEnabled: boolean;
  fullEnabled: boolean;
  defaultFolder: string;
  protocol?: 1 | 2;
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
  platform: DevicePlatform;
  folder: string;
  mode: DeviceMode;
  windowsSandbox?: "mxc" | "elevated";
}
