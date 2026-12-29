import type { DevicePlatform } from "./device-types.js";
export type { AllowedUser } from "../access/control.js";

/** The user is selected by the route. Keep paths and credentials private. */
export interface DeviceRegistration {
  id: string;
  name: string;
  platform: DevicePlatform;
  pairedAt: number;
}

export type AdminDevice = DeviceRegistration & (
  | { online: false }
  | { online: true; autoEnabled: boolean; fullEnabled: boolean; verified: boolean; clientVersion?: string; codexVersion?: string }
);

export type AdminSession =
  | { authenticated: false; loginAvailable: boolean; passkeyAvailable?: boolean }
  | { authenticated: true; userId: number; admin: boolean; passkeyAvailable?: boolean };

export interface CodexStatus {
  credentialStatus: "available" | "missing" | "invalid";
  login:
    | { status: "idle" | "success" | "cancelled" }
    | { status: "starting" }
    | { status: "pending"; userCode: string; verificationUri: string; expiresAt: number }
    | { status: "error" | "expired"; error: string };
}
