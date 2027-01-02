import type { ChatSchedule } from "../scheduling/types.js";
import type { QuestionItem } from "../application/question.js";
import type { TurnDraft } from "../ai/types.js";
import type { WebMessage } from "../web/types.js";
import type { ToyThread } from "../web/chat-types.js";

export interface SavedLocation {
  id: string; revision: number; at: number; name: string; note: string; dimension: string; position: [number, number, number];
}
export interface Notebook { locations: SavedLocation[]; journal: { text: string; revision: number; at?: number } }
export interface Profile { uuid: string; name: string; head?: string }
export interface ServerInfo {
  address: string; motd: string; icon?: string; version: string; protocol: number; online?: number; max?: number;
}
export interface DeviceLink { code: string; url: string; expiresAt: number }
export interface Task {
  id: string; title: string; state: "queued" | "running" | "waiting" | "done" | "stopped";
  completeOnConnect?: boolean; detail?: string; question?: { id: string; items: QuestionItem[]; ownerUuid?: string };
}
export interface BotFile { id: string; name: string; size: number; mimeType?: string }
export interface InventorySlot {
  slot: number; item: string; count: number; name?: string; damage?: number; maxDamage?: number; enchanted?: boolean;
}
export interface PlayerInventory { slots: InventorySlot[]; selected: number; at: number }
export interface Observation {
  position: [number, number, number]; dimension: string; health: number; food: number; used: number; at: number;
}
export type MessageDetails = Pick<WebMessage, "durationMs" | "toolActivity" | "openui" | "openuiLanguage" | "action"> & {
  files?: BotFile[];
  role?: WebMessage["role"];
};
export interface Activity extends MessageDetails {
  id: number; at: number; kind: "owner" | "bot" | "agent" | "task" | "action" | "system" | "chat" | "reply" | "file" | "status" | "death" | "compact";
  scheduled?: { id: string; title: string; time: number };
  snapshot?: Observation; inventoryBeforeDeath?: PlayerInventory;
  serverWhisper?: boolean;
  session?: string; actionId?: string; senderUuid?: string;
  recipientUuid?: string; recipientName?: string;
  channel?: "public" | "whisper" | "system"; delivery?: "attempted" | "confirmed" | "failed";
  text: string; actor?: string; task?: string;
}
type PlayerState = "offline" | "joining" | "online" | "disconnecting" | "recovering";
export interface Board {
  schedule?: ChatSchedule;
  tasks: Task[]; player: PlayerState; paused: boolean; started?: number;
  issue?: string; owner?: Profile; trustServerWhispers?: boolean;
  inventory?: PlayerInventory;
  last?: Observation; death?: Observation; progress?: { text: string; at: number; task?: string };
}
export interface LiveReply { draft: TurnDraft; startedAt: number }
export interface Snapshot {
  configured: boolean; profile?: Profile; server?: ServerInfo; link?: DeviceLink; issue?: string;
  replacement?: { key: string; profile: Profile };
  thread?: ToyThread; board?: Board; messages: Activity[]; files: BotFile[]; busy?: boolean;
  live?: LiveReply; terraLive?: LiveReply; terra?: Activity[]; compacting?: MessageDetails["action"]; responding?: boolean; autoLoadMaxBytes?: number;
}
export const openTask = (task: Task) => task.state !== "stopped" && task.state !== "done";
// An unanswered question survives logout, but needs no running player VM.
export const keepsPlayerOnline = (task: Task) => openTask(task) && !task.question;
export { MAX_FILE_BYTES as maxMinecraftFile } from "../files/limits.js";
export const protocol = 779;
