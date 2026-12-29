import type { DevicePlatform } from "./device-types.js";
export type { AllowedUser } from "../access/control.js";

/** Admins can see who paired a computer, but never its paths or credentials. */
export interface DeviceRegistration {
  id: string;
  name: string;
  platform: DevicePlatform;
  ownerId: number;
  ownerName: string | null;
  ownerUsername: string | null;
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
