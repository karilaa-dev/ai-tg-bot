import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Type } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

export const APPROVED_PI_SKILLS = [
  // Adapted from docx-cli revision e528738ed22d1294be7938d7614525b4a585fa56.
  {
    name: "docx-cli",
    relativePath: "skills/docx-cli/SKILL.md",
    sha256: "a89663197fb37d5b2cacdda7ae260e4d60fb8d1be95af7ee5dffe8dc8af005e3",
  },
  {
    name: "pptxgenjs",
    relativePath: "skills/pptxgenjs/SKILL.md",
    sha256: "d4df7488cba8dfa156269894dd7d39dcb46f80c91db91fbaec9f10f2db14ff23",
  },
  {
    name: "pptx-edit",
    relativePath: "skills/pptx-edit/SKILL.md",
    sha256: "c983c05be3e6e5eebdbc72f85ca57d5d4f00941c637fa020db636a11c823bf3e",
  },
  {
    name: "xlsx",
    relativePath: "skills/xlsx/SKILL.md",
    sha256: "4f4cad0bd26ff38e3e969c1d8a7d7588fcca726503264c4b3048c2237cbea46a",
  },
  {
    name: "sandbox-files",
    relativePath: "skills/sandbox-files/SKILL.md",
    sha256: "bd1744bdfa0eb6ae29fb78e358fc9eb722aa14706180885e6e4ef46dc8370dd4",
  },
  {
    name: "openscad",
    relativePath: "skills/openscad/SKILL.md",
    sha256: "5f335e3641f792d24434249e7560fbebb806cfefeb1065728dea1f7703637322",
  },
  {
    name: "fframes-video",
    relativePath: "skills/fframes-video/SKILL.md",
    sha256: "2a8c27acb429c385b346db68cd9a7da2cf81900db5572d7f1d23d70ca459a7c3",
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
