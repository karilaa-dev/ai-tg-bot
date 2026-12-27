import { z } from "zod";
import { SANDBOX_WORKSPACE } from "../sandbox/paths.js";
import { arrayField, asRecord } from "../util/records.js";
import { RpcError, type CodexRpc } from "./rpc.js";
import { soundAccess } from "./sound.js";
import { videoAccess } from "./video.js";

// Enabling apps also opens the account-wide MCP resource catalog. Require
// the trusted image's resource guard before exposing either connector.
const appRequirements = z.object({
  requirements: z.object({
    allowManagedHooksOnly: z.literal(true),
    featureRequirements: z.object({
      hooks: z.literal(true), plugins: z.literal(false), remote_plugin: z.literal(false),
      recommended_plugins: z.literal(false), skill_mcp_dependency_install: z.literal(false),
    }),
    hooks: z.object({
      PreToolUse: z.tuple([z.object({
        matcher: z.literal("^(list_mcp_resources|list_mcp_resource_templates|read_mcp_resource)$"),
        hooks: z.tuple([z.object({
          type: z.literal("command"), async: z.literal(false), onFailure: z.literal("block"),
          command: z.literal("echo 'MCP resources are disabled for this chat.' >&2; exit 2"),
        })]),
      })]),
    }),
  }),
});

export async function hasAppIsolation(rpc: CodexRpc, signal: AbortSignal) {
  try {
    const policy = await rpc.request("configRequirements/read", {}, signal);
    return appRequirements.safeParse(policy).success;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof RpcError) return false;
    throw error;
  }
}

// Older images can have the video policy without the Sound file receiver.
async function hasSoundSkill(rpc: CodexRpc, signal: AbortSignal) {
  try {
    const catalog = await rpc.request("skills/list", { cwds: [SANDBOX_WORKSPACE] }, signal);
    const entry = asRecord(arrayField(catalog, "data")?.[0]);
    return arrayField(entry, "skills")?.some(value => {
      const skill = asRecord(value);
      return skill?.name === "generate-audio" && skill.enabled === true
        && skill.path === "/etc/codex/skills/generate-audio/SKILL.md";
    });
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof RpcError) return false;
    throw error;
  }
}

export async function appAccess(rpc: CodexRpc, signal: AbortSignal, canUseReadOnlyPath: Parameters<typeof videoAccess>[0]) {
  if (!await hasAppIsolation(rpc, signal)) return;
  const video = videoAccess(canUseReadOnlyPath);
  const sound = await hasSoundSkill(rpc, signal) ? soundAccess() : undefined;
  return { video, sound };
}

export type AppAccess = Awaited<ReturnType<typeof appAccess>>;
