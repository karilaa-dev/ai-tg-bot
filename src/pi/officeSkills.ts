import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Type } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

export const APPROVED_PI_SKILLS = [
  // docx-cli revision e528738ed22d1294be7938d7614525b4a585fa56
  {
    name: "docx-cli",
    relativePath: "skills/docx-cli/SKILL.md",
    sha256: "8c99c84467cf8020679b7a7d32ad1a4215c59993b44f1e7cb2ff5524c4ce7080",
  },
  {
    name: "pptxgenjs",
    relativePath: "skills/pptxgenjs/SKILL.md",
    sha256: "fb51fc6c1d5593c9b4385bebcc1c21b5df2216a2fdcfb259bb8020170ecc4126",
  },
  {
    name: "pptx-edit",
    relativePath: "skills/pptx-edit/SKILL.md",
    sha256: "379eedc917ed45e55a2e40a771f028cc4b4903d06da2faece408a8d2418a5b2b",
  },
  {
    name: "xlsx",
    relativePath: "skills/xlsx/SKILL.md",
    sha256: "cc04b30fe8ba83d53e6e549febbd8028e567964a83aebf3a3d45e5a7f2391488",
  },
  {
    name: "sandbox-files",
    relativePath: "skills/sandbox-files/SKILL.md",
    sha256: "ab70dc4669f0b2f9f35a6200a199feaed4b8628b263c3c66336811836729a544",
  },
  {
    name: "openscad",
    relativePath: "skills/openscad/SKILL.md",
    sha256: "6d6627a26ccc7e9410e6550bd9736f9a2f65bc85d4f926b78c3967590254e7cc",
  },
] as const;

const MAX_SKILL_READ_LINES = 2_000;

export function approvedSkillPaths(cwd = process.cwd()): string[] {
  return APPROVED_PI_SKILLS.map((skill) => path.resolve(cwd, skill.relativePath));
}

export function createApprovedSkillReadTool(cwd = process.cwd()): ToolDefinition {
  const roots = APPROVED_PI_SKILLS.map((skill) => path.dirname(path.resolve(cwd, skill.relativePath)));
  return {
    name: "read",
    label: "Read skill",
    description:
      "Read an approved skill by its advertised path. Follow any continuation offset for the remaining instructions. Use chat or sandbox tools for user files.",
    parameters: Type.Object({
      path: Type.String({ minLength: 1, maxLength: 4_096 }),
      offset: Type.Optional(Type.Integer({ minimum: 1 })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_SKILL_READ_LINES })),
    }, { additionalProperties: false }),
    async execute(_toolCallId, rawParams, signal) {
      const params = rawParams as { path: string; offset?: number; limit?: number };
      signal?.throwIfAborted();
      const resolvedRoots = await Promise.allSettled(roots.map((root) => fs.realpath(root)));
      const approvedRoots = resolvedRoots.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
      const requested = path.isAbsolute(params.path)
        ? params.path
        : path.resolve(cwd, params.path);
      const canonical = await fs.realpath(requested);
      if (!approvedRoots.some((root) => isSameOrDescendant(canonical, root))) {
        throw new Error("The read tool is restricted to approved installed skill files.");
      }
      const stat = await fs.stat(canonical);
      if (!stat.isFile()) throw new Error("The requested skill path is not a file.");
      const text = await fs.readFile(canonical, "utf8");
      signal?.throwIfAborted();
      const lines = text.split(/\r?\n/u);
      const offset = params.offset ?? 1;
      const limit = params.limit ?? MAX_SKILL_READ_LINES;
      const start = Math.min(lines.length, offset - 1);
      const selected = lines.slice(start, start + limit);
      const end = start + selected.length;
      const truncated = end < lines.length;
      const suffix = truncated
        ? `\n\n[Truncated: showing lines ${start + 1}-${end} of ${lines.length}. Continue with offset=${end + 1}.]`
        : "";
      return {
        content: [{ type: "text", text: `${selected.join("\n")}${suffix}` }],
        details: {
          path: canonical,
          start_line: selected.length ? start + 1 : null,
          end_line: selected.length ? end : null,
          total_lines: lines.length,
          truncated,
        },
      };
    },
  };
}

export async function validateApprovedSkills(cwd = process.cwd()): Promise<void> {
  for (const skill of APPROVED_PI_SKILLS) {
    const filePath = path.resolve(cwd, skill.relativePath);
    const bytes = await fs.readFile(filePath);
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== skill.sha256) {
      throw new Error(`Pinned ${skill.name} skill hash mismatch: expected ${skill.sha256}, got ${actual}.`);
    }
  }
}

function isSameOrDescendant(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}
