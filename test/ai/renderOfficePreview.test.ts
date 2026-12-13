import { fixtureUuid } from "./uuid.js";
import { describe, it, expect } from "vitest";
import { workspaceRuntime } from "../helpers/workspaceRuntime.js";
import { loadTestConfig } from "../../src/config.js";
import { OfficeValidation } from "../../src/office/validation.js";
import { createRenderOfficePreviewTool } from "../../src/ai/tools/renderOfficePreview.js";
import type { ToolBuildInput } from "../../src/ai/tools/types.js";

export function officeTestSetup() {
  const runtime = workspaceRuntime();
  const bytes = Buffer.from("deck revision one");
  runtime.put("/deck.pptx", bytes);
  const config = loadTestConfig();
  const officeValidation = new OfficeValidation({
    runtime,
    config,
    userId: 1,
    threadId: fixtureUuid(2),
  });
  const input = {
    config,
    user: { tg_id: 1 },
    thread: { id: fixtureUuid(2) },
    commandRuntime: runtime,
    officeValidation,
  } as unknown as ToolBuildInput;
  return {
    runtime,
    bytes,
    officeValidation,
    tool: createRenderOfficePreviewTool(input),
  };
}
describe("actual Office previews", () => {
  it.each(["rejection", "exit", "timeout"])(
    "retries scratch cleanup after a %s without losing paths",
    async (failure) => {
      const { runtime, officeValidation } = officeTestSetup();
      await officeValidation.validate("/deck.pptx");
      const original = runtime.execute.getMockImplementation()!;
      const attempts: string[][] = [];
      runtime.execute.mockImplementation(async (request) => {
        if (request.command === "rm") {
          attempts.push(request.args);
          if (attempts.length === 1) {
            if (failure === "rejection")
              throw new Error("transport unavailable");
            return {
              ...(await original(request)),
              exitCode: failure === "exit" ? 1 : 0,
              timedOut: failure === "timeout",
            };
          }
        }
        return original(request);
      });
      await expect(officeValidation.dispose()).rejects.toThrow();
      await officeValidation.dispose();
      await officeValidation.dispose();
      expect(attempts).toHaveLength(2);
      expect(attempts[1]).toEqual(attempts[0]);
      expect(attempts[0]!.join(" ")).toContain("/.office-qa/");
    },
  );
  it("renders multiple pages without a browser, strips image bytes from details, and requires explicit visual review", async () => {
    const { tool, officeValidation } = officeTestSetup();
    const output = await tool.execute({ path: "/deck.pptx", pages: [1, 2] });
    if ("error" in output) throw new Error(output.error);
    expect(output.page_count).toBe(2);
    expect(output.images).toHaveLength(2);
    expect((await officeValidation.validate("/deck.pptx")).approved).toBe(
      false,
    );
    await expect(
      officeValidation.validate("/deck.pptx", output.source_sha256, [
        { page: 1, status: "passed", issues: [] },
      ]),
    ).rejects.toThrow("not been returned");
    const model = await tool.toModelOutput!({
      toolCallId: "preview",
      input: { path: "/deck.pptx", pages: [1, 2] },
      output,
    });
    expect(model).toMatchObject({ type: "content" });
    const details = await tool.toToolDetails!({
      toolCallId: "preview",
      input: { path: "/deck.pptx" },
      output,
    });
    expect(JSON.stringify(details)).not.toContain("image_base64");
    expect(officeValidation.pagesPassed(output.source_sha256, [1, 2])).toBe(false);
    await officeValidation.validate("/deck.pptx", output.source_sha256, [
      { page: 1, status: "passed", issues: [] },
      { page: 2, status: "failed", issues: ["Text is clipped"] },
    ]);
    expect(officeValidation.pagesPassed(output.source_sha256, [1])).toBe(true);
    expect(officeValidation.pagesPassed(output.source_sha256, [1, 2])).toBe(false);
    expect(officeValidation.pagesPassed("other-revision", [1])).toBe(false);
    const report = await officeValidation.validate(
      "/deck.pptx",
      output.source_sha256,
      [1, 2].map((page) => ({ page, status: "passed", issues: [] })),
    );
    expect(report.approved).toBe(true);
    expect(officeValidation.pagesPassed(output.source_sha256, [1, 2])).toBe(true);
    officeValidation.clear();
    expect(officeValidation.pagesPassed(output.source_sha256, [1, 2])).toBe(false);
  });
  it("reuses only passing reviews of this revision until reinspection, a change, or a new turn", async () => {
    const { tool, runtime, officeValidation } = officeTestSetup();
    const input = { path: "/deck.pptx", pages: [1, 2] };
    const first = await tool.execute(input);
    if ("error" in first) throw new Error(first.error);
    await tool.toModelOutput!({ toolCallId: "first", input, output: first });
    await officeValidation.validate(input.path, first.source_sha256, [
      { page: 1, status: "passed", issues: [] },
      { page: 2, status: "failed", issues: ["Title clipped"] },
    ]);
    const mixed = await tool.execute(input);
    expect(mixed).toMatchObject({ images: [{ page: 2 }], previously_passed_pages: [1] });
    const single = { path: input.path, page: 1 };
    runtime.execute.mockClear();
    const reused = await tool.execute(single);
    expect(runtime.execute).not.toHaveBeenCalled();
    expect(reused).toMatchObject({ images: [], previously_passed_pages: [1] });
    const model = await tool.toModelOutput!({ toolCallId: "again", input: single, output: reused });
    expect(JSON.stringify(model)).toContain("previously_passed_pages");
    expect(JSON.stringify(model)).not.toContain("image-data");
    expect(await tool.execute({ ...single, reinspect: true })).toMatchObject({ images: [{ page: 1 }] });
    expect((await officeValidation.validate(input.path)).approved).toBe(false);
    officeValidation.clear();
    const fresh = await tool.execute(single);
    expect(fresh).toMatchObject({ images: [{ page: 1 }] });
    await tool.toModelOutput!({ toolCallId: "fresh", input: single, output: fresh });
    await officeValidation.validate(input.path, first.source_sha256, [{ page: 1, status: "passed", issues: [] }]);
    runtime.put(input.path, Buffer.from("revised deck with an identical page image"));
    const revision = await tool.execute(single);
    expect(revision).toMatchObject({ images: [{ page: 1 }] });
    expect(revision).not.toHaveProperty("previously_passed_pages");
  });
  it("supports legacy single-page input and rejects missing pages", async () => {
    const { tool } = officeTestSetup();
    expect(await tool.execute({ path: "/deck.pptx", page: 2 })).toMatchObject({
      images: [{ page: 2 }],
    });
    expect(
      await tool.execute({ path: "/deck.pptx", pages: [3] }),
    ).toHaveProperty("error");
    expect(
      await tool.execute({ path: "/deck.pptx", pages: [1, 1] }),
    ).toHaveProperty("error");
    expect(
      await tool.inputSchema.safeParseAsync({
        path: "/deck.pptx",
        page: 1,
        pages: [1],
      }),
    ).toMatchObject({ success: false });
  });
  it("rejects stale reviews and failed structural checks", async () => {
    const { tool, runtime, officeValidation, bytes } = officeTestSetup();
    const output = await tool.execute({ path: "/deck.pptx", pages: [1, 2] });
    if ("error" in output) throw new Error(output.error);
    await tool.toModelOutput!({
      toolCallId: "preview",
      input: { path: "/deck.pptx" },
      output,
    });
    await officeValidation.validate(
      "/deck.pptx",
      output.source_sha256,
      [1, 2].map((page) => ({ page, status: "passed", issues: [] })),
    );
    expect(() => officeValidation.assertApproved(bytes)).not.toThrow();
    runtime.put("/deck.pptx", Buffer.from("changed deck"));
    runtime.setChecks([
      {
        name: "ooxml_package",
        status: "failed",
        issues: ["broken relationship"],
      },
    ]);
    await expect(
      officeValidation.validate("/deck.pptx", output.source_sha256, [
        { page: 1, status: "passed", issues: [] },
      ]),
    ).rejects.toThrow("stale");
    expect(() =>
      officeValidation.assertApproved(Buffer.from("changed deck")),
    ).toThrow("validation required");
    expect(
      (await officeValidation.validate("/deck.pptx")).checks[0]?.status,
    ).toBe("failed");
  });
  it("withholds approval for partial, failed, or unavailable reviews and checks", async () => {
    const { tool, runtime, officeValidation, bytes } = officeTestSetup();
    const output = await tool.execute({ path: "/deck.pptx", pages: [1, 2] });
    if ("error" in output) throw new Error(output.error);
    await tool.toModelOutput!({
      toolCallId: "preview",
      input: { path: "/deck.pptx" },
      output,
    });
    expect(
      (
        await officeValidation.validate("/deck.pptx", output.source_sha256, [
          { page: 1, status: "passed", issues: [] },
        ])
      ).approved,
    ).toBe(false);
    expect(
      (
        await officeValidation.validate("/deck.pptx", output.source_sha256, [
          { page: 2, status: "failed", issues: ["Clipped title"] },
        ])
      ).approved,
    ).toBe(false);
    expect(() => officeValidation.assertApproved(bytes)).toThrow(
      "validation required",
    );
    officeValidation.clear();
    runtime.setChecks([
      {
        name: "actual_file_render",
        status: "unavailable",
        issues: ["LibreOffice missing"],
      },
    ]);
    expect((await officeValidation.validate("/deck.pptx")).approved).toBe(
      false,
    );
  });
});
