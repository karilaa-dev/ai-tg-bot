import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { skillReadCoverage } from "../../scripts/skillReadCoverage.js";
import {
  approvedSkillPaths,
  createApprovedSkillReadTool,
  validateApprovedSkills,
} from "../../src/pi/officeSkills.js";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe("approved Pi skills", () => {
  it("validates the installed guides and exposes the FFrames workflow through read", async () => {
    await validateApprovedSkills();
    const result = await createApprovedSkillReadTool().execute(
      "read-fframes", { path: "skills/fframes-video/SKILL.md" }, undefined, undefined, {} as never,
    );
    const guide = result.content[0]?.type === "text" ? result.content[0].text : "";
    expect(guide).toContain("fframes-run scene.rs strip");
    expect(guide).toContain("fframes-run scene.rs render");
    expect(guide).toContain("finish_response");
    expect(result.details).toMatchObject({ truncated: false });
  });

  it("requires successful reads covering every line of the FFrames guide in the intent check", async () => {
    const guide = await fs.realpath("skills/fframes-video/SKILL.md");
    const tool = createApprovedSkillReadTool();
    const read = async (offset: number, limit?: number) => {
      const { details } = await tool.execute("read", { path: guide, offset, limit }, undefined, undefined, {} as never);
      return { details, isError: false };
    };
    const first = await read(1, 1);
    const rest = await read(2);
    expect(skillReadCoverage(guide, [first])).toBe("partial");
    expect(skillReadCoverage(guide, [rest])).toBe("partial");
    expect(skillReadCoverage(guide, [first, first, await read(3)])).toBe("partial");
    expect(skillReadCoverage(guide, [first, { ...rest, isError: true }])).toBe("partial");
    expect(skillReadCoverage(guide, [first, rest])).toBe("complete");
    expect(skillReadCoverage(guide, [await read(1)])).toBe("complete");
    expect(skillReadCoverage("another guide", [first, rest])).toBe("none");
  });

  it("reads a complete advertised skill but rejects all other host files", async () => {
    const tool = createApprovedSkillReadTool();
    const skillPath = approvedSkillPaths()[0]!;
    const result = await tool.execute(
      "read-skill",
      { path: skillPath },
      undefined,
      undefined,
      {} as never,
    );
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";

    expect(text).toBe(await fs.readFile(skillPath, "utf8"));
    expect(result.details).toMatchObject({ truncated: false, start_line: 1 });
    const relative = await tool.execute("read-relative", { path: path.relative(process.cwd(), skillPath) }, undefined, undefined, {} as never);
    expect(relative.content).toEqual(result.content);

    await expect(tool.execute(
      "read-source",
      { path: path.resolve("package.json") },
      undefined,
      undefined,
      {} as never,
    )).rejects.toThrow("restricted to approved installed skill files");
    await expect(tool.execute(
      "read-license",
      { path: path.resolve("skills/sandbox-files/../../README.md") },
      undefined,
      undefined,
      {} as never,
    )).rejects.toThrow("restricted to approved installed skill files");
  });

  it("blocks symlinks that escape an approved skill directory", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "ai-tg-bot-office-skills-"));
    tempRoots.push(root);
    const docxRoot = path.join(root, "skills/docx-cli");
    const pptxRoot = path.join(root, "skills/pptxgenjs");
    await fs.mkdir(docxRoot, { recursive: true });
    await fs.mkdir(pptxRoot, { recursive: true });
    await fs.symlink(path.resolve("package.json"), path.join(docxRoot, "SKILL.md"));

    const tool = createApprovedSkillReadTool(root);
    await expect(tool.execute(
      "read-escape",
      { path: path.join(docxRoot, "SKILL.md") },
      undefined,
      undefined,
      {} as never,
    )).rejects.toThrow("restricted to approved installed skill files");
  });
});
