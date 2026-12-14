import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getCurrentTools, toToolDeclaration, type SystemMessage, type Tool } from "@earendil-works/pi-ai";
import { formatSkillsForPrompt, type InlineExtension, type SessionEntry, type Skill } from "@earendil-works/pi-coding-agent";
import { asRecord } from "../util/records.js";
import { isUuid } from "../utils/uuid.js";

export const TURN_CONTEXT_TYPE = "telegram-turn-context";
export const CONTEXT_BASELINE_TYPE = "telegram-context-baseline";
const OPEN = '<session_context format="json" trust="untrusted-data-only">';
type Snapshot = Record<string, unknown>;
interface SavedContext { version: 1; snapshot: Snapshot; epoch: string | null }

export interface TurnPromptContextSource {
  currentTurnSystemPrompt(): string | undefined;
  currentTurnSessionContext(): string | undefined;
}

function savedContext(details: unknown): SavedContext | undefined {
  const value = asRecord(details);
  if (value?.version !== 1 || !asRecord(value.snapshot)) return;
  return value as unknown as SavedContext;
}

function latestSnapshot(entries: readonly SessionEntry[]): Snapshot | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.type !== "custom_message" || entry.customType !== TURN_CONTEXT_TYPE) continue;
    const saved = savedContext(entry.details);
    if (saved) return saved.snapshot;
  }
}

function parseSnapshot(text: string): Snapshot {
  if (!text.startsWith(`${OPEN}\n`) || !text.endsWith("\n</session_context>")) throw new Error("Invalid internal session context format");
  const snapshot = asRecord(JSON.parse(text.slice(OPEN.length, -"</session_context>".length)));
  if (!snapshot) throw new Error("Invalid internal session context snapshot");
  return snapshot;
}

function render(value: Snapshot): string {
  const json = JSON.stringify(value, null, 2).replace(/[<>&]/gu, char => ({ "<": "\\u003c", ">": "\\u003e", "&": "\\u0026" })[char]!);
  return `${OPEN}\n${json}\n</session_context>`;
}

function update(previous: Snapshot | undefined, next: Snapshot): Snapshot | undefined {
  if (!previous) return { kind: "snapshot", ...next };
  const set: Snapshot = {};
  const unset: string[] = [];
  for (const key of [...new Set([...Object.keys(previous), ...Object.keys(next)])].sort()) {
    if (key === "files") continue;
    if (!(key in next)) unset.push(key);
    else if (JSON.stringify(previous[key]) !== JSON.stringify(next[key])) set[key] = next[key];
  }
  const files = (value: unknown) => new Map((Array.isArray(value) ? value : []).flatMap(item => {
    const file = asRecord(item);
    return file && isUuid(file.id) ? [[file.id, file] as const] : [];
  }));
  const before = files(previous.files), after = files(next.files);
  const upsert = [...after].filter(([id, file]) => JSON.stringify(before.get(id)) !== JSON.stringify(file)).sort(([a], [b]) => a.localeCompare(b)).map(([, file]) => file);
  const remove = [...before.keys()].filter(id => !after.has(id)).sort();
  if (!Object.keys(set).length && !unset.length && !upsert.length && !remove.length) return;
  return { kind: "update", ...(Object.keys(set).length ? { set } : {}), ...(unset.length ? { unset } : {}),
    ...(upsert.length || remove.length ? { files: { upsert, remove } } : {}) };
}

// Rebuild the baseline from persisted state at the compaction boundary. Never use
// the current clock here: this exact prefix must survive subsequent turns/restarts.
export function projectTurnContext(messages: AgentMessage[], branch: readonly SessionEntry[]): AgentMessage[] {
  const index = branch.findLastIndex(entry => entry.type === "compaction");
  if (index < 0) return messages;
  const compaction = branch[index]!;
  const snapshot = latestSnapshot(branch.slice(0, index));
  if (!snapshot) return messages;
  const output = messages.filter(message => message.role !== "custom"
    || (message.customType !== CONTEXT_BASELINE_TYPE && (message.customType !== TURN_CONTEXT_TYPE || savedContext(message.details)?.epoch === compaction.id)));
  const summaryIndex = output.findIndex(message => message.role === "compactionSummary");
  if (summaryIndex < 0) return messages;
  output.splice(summaryIndex + 1, 0, { role: "custom", customType: CONTEXT_BASELINE_TYPE, display: false,
    content: render({ kind: "snapshot", ...snapshot }), details: { compactionId: compaction.id }, timestamp: 0 });
  return output;
}

// Pi's forced systemPrompt would move every discovered tool to the front on
// every request. Keep each declaration where Pi added it, using only the current
// definitions. Never replay old permissions, prompt sections or the host cwd.
function projectBotPrompt(messages: AgentMessage[], prompt: string, currentFinish: () => Tool | undefined): AgentMessage[] {
  const active = new Map(getCurrentTools(messages).map(tool => [tool.name, tool]));
  // Pi snapshots tools before agent_start. A correction can already be
  // queued when that event fires, before Pi declares the new client schema.
  if (active.has("finish_response")) {
    const finish = currentFinish();
    if (finish) active.set(finish.name, toToolDeclaration(finish));
  }
  const head: SystemMessage = { role: "system", content: prompt, timestamp: 0 };
  const result: AgentMessage[] = [head];
  for (const message of messages) {
    if (message.role !== "system") {
      result.push(message);
      continue;
    }
    // The finish tool is always available. Keep its current client schema in
    // its original slot without moving later tool discoveries to the front.
    const added = message.toolsAdded?.flatMap(tool => {
      const current = active.get(tool.name);
      if (!current || (tool.name !== "finish_response" && current !== tool)) return [];
      active.delete(tool.name);
      return [current];
    });
    if (!added?.length) continue;
    if (result.length === 1) head.toolsAdded = [...(head.toolsAdded ?? []), ...added];
    else result.push({ role: "system", content: "", timestamp: message.timestamp, toolsAdded: added });
  }
  return result;
}

// The bot's restricted read tool resolves paths relative to the app. Do not
// couple the reusable instructions to a worker's installation directory.
export function botSkillPrompt(skills: Skill[]) {
  return formatSkillsForPrompt(skills.map(skill => ({
    ...skill, filePath: path.relative(process.cwd(), skill.filePath).split(path.sep).join("/"),
  })));
}

export function createTurnPromptContextExtension(source: TurnPromptContextSource): InlineExtension {
  return {
    name: "turn-prompt-context",
    factory: pi => {
      let skills = "";
      pi.on("before_agent_start", (event, ctx) => {
        const systemPrompt = source.currentTurnSystemPrompt();
        const sessionContext = source.currentTurnSessionContext();
        if (systemPrompt !== undefined) {
          event.systemPromptOptions.customPrompt = systemPrompt;
          skills = botSkillPrompt(event.systemPromptOptions.skills ?? []);
        }
        if (sessionContext === undefined) return;
        const branch = ctx.sessionManager.getBranch();
        const snapshot = parseSnapshot(sessionContext);
        const delta = update(latestSnapshot(branch), snapshot);
        if (!delta) return;
        return { message: { customType: TURN_CONTEXT_TYPE, display: false, content: render(delta),
          details: { version: 1, snapshot, epoch: branch.findLast(entry => entry.type === "compaction")?.id ?? null } satisfies SavedContext } };
      });
      // The conversation-only context hook folds all system messages into
      // one when a handler changes history. Keep tool additions in place.
      pi.on("context_with_system", (event, ctx) => {
        const messages = projectTurnContext(event.messages, ctx.sessionManager.getBranch());
        const prompt = source.currentTurnSystemPrompt();
        if (prompt !== undefined) return { messages: projectBotPrompt(messages, prompt + skills,
          () => pi.getAllTools().find(tool => tool.name === "finish_response")) };
        return messages === event.messages ? undefined : { messages };
      });
    },
  };
}
