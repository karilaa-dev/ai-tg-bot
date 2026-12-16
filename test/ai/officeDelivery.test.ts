import { afterEach, describe, expect, it } from "vitest";
import { createDatabase, type AppDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { loadTestConfig } from "../../src/config.js";
import { OfficeValidation, officeFormat } from "../../src/office/validation.js";
import { OutgoingFiles } from "../../src/files/outgoingFiles.js";
import { sha256Hex } from "../../src/files/hash.js";
import { createCreateFileTool } from "../../src/ai/tools/createFile.js";
import { createPrepareResponseTool } from "../../src/ai/tools/prepareResponse.js";
import { createRenderOfficePreviewTool } from "../../src/ai/tools/renderOfficePreview.js";
import { workspaceRuntime } from "../helpers/workspaceRuntime.js";
let db: AppDatabase | undefined;
let outgoing: OutgoingFiles | undefined;
afterEach(async () => {
  await outgoing?.dispose();
  await db?.destroy();
  db = undefined;
  outgoing = undefined;
});
async function setup() {
  const config = loadTestConfig({ DB_URL: "sqlite::memory:" });
  db = createDatabase(config);
  await db.initialize();
  const repos = createRepos(db.db, db.search);
  const user = await repos.users.ensure({ tgId: 9301, firstName: "Office" });
  const thread = await repos.threads.create({
    userId: user.tg_id,
    topicId: null,
    title: "Office",
  });
  const runtime = workspaceRuntime();
  runtime.put("/deck.pptx", Buffer.from("office candidate"));
  const officeValidation = new OfficeValidation({
    runtime,
    config,
    userId: user.tg_id,
    threadId: thread.id,
  });
  outgoing = new OutgoingFiles({
    config,
    repos,
    user,
    thread,
    commandRuntime: runtime,
    officeValidation,
  });
  const input = {
    config,
    db,
    repos,
    user,
    thread,
    commandRuntime: runtime,
    officeValidation,
    outgoingFiles: outgoing,
    responseDraft: { text: "" },
  };
  async function approve() {
    const tool = createRenderOfficePreviewTool(input);
    const result = await tool.execute({ path: "/deck.pptx", pages: [1, 2] });
    if ("error" in result) throw new Error(result.error);
    await tool.toModelOutput!({
      toolCallId: "review",
      input: { path: "/deck.pptx" },
      output: result,
    });
    return officeValidation.validate(
      "/deck.pptx",
      result.source_sha256,
      [1, 2].map((page) => ({ page, status: "passed", issues: [] })),
    );
  }
  return { input, runtime, approve };
}
describe("Office delivery gate", () => {
  it("reviews, stores and queues only the prepared bytes while checking the original draft for edits", async () => {
    const { input, runtime, approve } = await setup();
    const draft = Buffer.from("office candidate");
    const clean = Buffer.from("deck without generator properties");
    runtime.setPreparedCopy(clean);
    const report = await approve();
    expect(report).toMatchObject({ source_sha256: sha256Hex(clean), approved: true });
    expect(report).not.toHaveProperty("input_sha256");
    expect(() => input.officeValidation.assertApproved(draft)).toThrow("validation required");
    expect(() => input.officeValidation.assertApproved(clean)).not.toThrow();
    expect(await input.outgoingFiles.workspace([{ path: "/deck.pptx", caption: "Results" }])).toMatchObject({ errors: [] });
    const file = input.outgoingFiles.items[0]!;
    expect(file.data).toEqual(clean);
    expect(file.caption).toBe("Results");
    expect((await input.repos.files.get(file.fileId))?.content_sha256).toBe(sha256Hex(clean));
    input.outgoingFiles.buffers.release(file);
    const stored = await input.repos.files.get(file.fileId);
    await input.outgoingFiles.buffers.load(file, async () =>
      (await input.outgoingFiles.fileResolver.resolveFile(stored!)).bytes,
    );
    expect(file.data).toEqual(clean);
    const sources = await input.repos.files.listSources(file.fileId);
    expect(sources.map(source => source.transport).sort()).toEqual(["local", "modal"]);
    for (const source of sources) expect(JSON.parse(source.locator_json).sha256).toBe(sha256Hex(clean));
    await input.outgoingFiles.verifyOfficeAttachments();
    expect(input.outgoingFiles.ready).toHaveLength(1);
    expect(runtime.files.get("/home/user/workspace/deck.pptx")).toEqual(draft);
    runtime.put("/deck.pptx", Buffer.from("revised"));
    await input.outgoingFiles.verifyOfficeAttachments();
    expect(input.outgoingFiles.ready).toHaveLength(0);
    expect(input.outgoingFiles.unresolved[0]?.error).toContain("changed after attachment");
  });

  it("rejects validation when either file hash differs from the report", async () => {
    const { input, runtime } = await setup();
    const execute = runtime.execute.getMockImplementation()!;
    runtime.setPreparedCopy(Buffer.from("review copy"));
    for (const field of ["input_sha256", "source_sha256"]) {
      runtime.execute.mockImplementationOnce(async request => {
        const result = await execute(request);
        return { ...result, stdout: JSON.stringify({ ...JSON.parse(result.stdout), [field]: "0".repeat(64) }) };
      });
      await expect(input.officeValidation.validate("/deck.pptx")).rejects.toThrow("changed during validation");
      expect((await input.outgoingFiles.workspace([{ path: "/deck.pptx" }])).errors).toHaveLength(1);
      expect(input.outgoingFiles.items).toHaveLength(0);
    }
  });

  it("keeps a failed metadata check blocked when another draft produced identical bytes", async () => {
    const { input, runtime, approve } = await setup();
    runtime.setPreparedCopy(Buffer.from("same export"));
    await approve();
    runtime.put("/deck.pptx", Buffer.from("new source"));
    runtime.setChecks([{ name: "office_metadata", status: "failed", issues: ["Generator remains"] }]);
    expect(await input.officeValidation.validate("/deck.pptx")).toMatchObject({
      review_state: "checks_blocked", approved: false,
    });
    expect((await input.outgoingFiles.workspace([{ path: "/deck.pptx" }])).errors).toHaveLength(1);
  });

  it("rejects a replaced preparation artifact and can rebuild it", async () => {
    const { input, runtime, approve } = await setup();
    runtime.setPreparedCopy(Buffer.from("clean"));
    await approve();
    const copy = [...runtime.files.keys()].find(key => key.endsWith("/delivery.pptx"))!;
    runtime.files.set(copy, Buffer.from("swapped"));
    const files = [{ path: "/deck.pptx" }];
    expect((await input.outgoingFiles.workspace(files)).errors[0]?.error).toContain("changed after review");
    expect(input.outgoingFiles.items).toHaveLength(0);
    await input.officeValidation.validate("/deck.pptx");
    expect((await input.outgoingFiles.workspace(files)).errors).toHaveLength(0);
    expect(input.outgoingFiles.items[0]?.data).toEqual(Buffer.from("clean"));
  });

  it("cannot approve a file when the metadata check is missing", async () => {
    const { runtime, input } = await setup();
    runtime.setChecks(["ooxml_package", "actual_file_render", "pptx_readability"]
      .map(name => ({ name, status: "passed", issues: [] })));
    expect(await input.officeValidation.validate("/deck.pptx")).toMatchObject({
      approved: false,
      review_state: "checks_blocked",
      checks: expect.arrayContaining([expect.objectContaining({ name: "office_metadata", status: "not_run" })]),
    });
  });

  it("reports the next review step for the exact bytes being delivered", async () => {
    const { input } = await setup();
    const validation = input.officeValidation;
    const path = "/deck.pptx";
    const initial = await validation.validate(path);
    const hash = initial.source_sha256;
    expect(initial.review_state).toBe("needs_preview");
    validation.markSeen(hash, [1, 2]);
    expect((await validation.validate(path)).review_state).toBe("needs_review");
    expect((await validation.validate(path, hash, [{ page: 2, status: "failed", issues: ["Clipped title"] }])).review_state)
      .toBe("changes_requested");
    await validation.validate(path, hash, [1, 2].map(page => ({ page, status: "passed", issues: [] })));
    validation.markSeen(hash, [1]);
    expect(await validation.validate(path)).toMatchObject({ approved: true, review_state: "approved" });
  });

  it("can finish with a blocker and retain failed drafts without attaching them", async () => {
    const { input, runtime } = await setup();
    const finish = createPrepareResponseTool(input);
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(
        await finish.execute({
          files: [{ path: "/deck.pptx", delivery: "auto" }],
        }),
      ).toMatchObject({ completed: false });
    }
    expect(
      await finish.execute({
        text: "The draft could not pass validation; it remains in the workspace.",
        retain_drafts: ["/deck.pptx"],
      }),
    ).toMatchObject({ completed: true, file_ids: [] });
    expect(
      (
        await runtime.readWorkspaceFile({
          userId: input.user.tg_id,
          threadId: input.thread.id,
          virtualPath: "/deck.pptx",
          maxBytes: 1000,
        })
      ).bytes.toString(),
    ).toBe("office candidate");
  });
  it("blocks create_file and prepare_response until every page is reviewed", async () => {
    const { input, approve } = await setup();
    expect(
      await createCreateFileTool(input).execute({
        path: "/deck.pptx",
        delivery: "auto",
      }),
    ).toHaveProperty("error");
    expect(
      await createPrepareResponseTool(input).execute({
        files: [{ path: "/deck.pptx", delivery: "auto" }],
      }),
    ).toMatchObject({ completed: false });
    expect(input.outgoingFiles.items).toHaveLength(0);
    expect((await approve()).approved).toBe(true);
    expect(
      await createPrepareResponseTool(input).execute({
        text: "Done",
        files: [{ path: "/deck.pptx", delivery: "auto" }],
      }),
    ).toMatchObject({ completed: true });
    expect(input.outgoingFiles.items[0]?.caption).toBeNull();
  });
  it("stages direct Office byte exports for review instead of bypassing the gate", async () => {
    const { input, runtime } = await setup();
    await expect(
      input.outgoingFiles.bytes(async () => ({
        name: "download.docx",
        bytes: Buffer.from("unvalidated"),
      })),
    ).rejects.toThrow("File staged at /office-imports/");
    expect(input.outgoingFiles.items).toHaveLength(0);
    expect(
      [...runtime.files.keys()].some((path) =>
        path.includes("/office-imports/"),
      ),
    ).toBe(true);
  });
  it("preserves a requested Office caption without adding internal check details", async () => {
    const { input, approve } = await setup();
    await approve();
    const caption = "Токио: транспорт, архитектура и городская среда.";
    await input.outgoingFiles.workspace([{ path: "/deck.pptx", caption }]);
    expect(input.outgoingFiles.items[0]?.caption).toBe(caption);
  });
  it.each([
    { name: "deck.docx" },
    { name: "deck.pdf", mime: "application/pdf" },
    {
      name: "deck.pptx",
      mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    },
  ])(
    "rejects approved bytes with contradictory delivery labels: $name $mime",
    async (labels) => {
      const { input, runtime, approve } = await setup();
      const bytes = Buffer.from("PK\x03\x04ppt/presentation.xml");
      runtime.put("/deck.pptx", bytes);
      await approve();
      const result = await input.outgoingFiles.workspace([
        { path: "/deck.pptx", ...labels },
      ]);
      expect(result.errors[0]?.error).toContain("format mismatch");
      await expect(
        input.outgoingFiles.bytes(async () => ({ bytes, ...labels })),
      ).rejects.toThrow("format mismatch");
      expect(input.outgoingFiles.items).toHaveLength(0);
      runtime.put("/renamed.docx", bytes);
      await expect(
        input.officeValidation.validate("/renamed.docx"),
      ).rejects.toThrow("format mismatch");
    },
  );
  it("accepts matching Office labels and rechecks labels changed after queuing", async () => {
    const { input, approve } = await setup();
    await approve();
    await input.outgoingFiles.workspace([
      {
        path: "/deck.pptx",
        name: "Renamed.PPTX",
        mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      },
    ]);
    expect(input.outgoingFiles.items).toHaveLength(1);
    input.outgoingFiles.items[0]!.name = "changed.pdf";
    await input.outgoingFiles.verifyOfficeAttachments();
    expect(input.outgoingFiles.items).toHaveLength(0);
    expect(input.outgoingFiles.unresolved[0]?.error).toContain(
      "format mismatch",
    );
  });
  it("invalidates changed bytes and removes the stale queued replacement", async () => {
    const { input, runtime, approve } = await setup();
    await approve();
    await input.outgoingFiles.workspace([{ path: "/deck.pptx" }]);
    const id = input.outgoingFiles.items[0]!.fileId;
    runtime.put("/deck.pptx", Buffer.from("changed candidate"));
    const result = await input.outgoingFiles.workspace([
      { path: "/deck.pptx" },
    ]);
    expect(result.errors).toHaveLength(1);
    expect(input.outgoingFiles.items).toHaveLength(0);
    expect(await input.repos.files.get(id)).toBeUndefined();
    expect(
      await createPrepareResponseTool(input).execute({ text: "Done" }),
    ).toMatchObject({ completed: false });
  });
  it("does not allow renamed Office packages or alternate MIME types to evade checks", () => {
    expect(
      officeFormat(
        "download.zip",
        undefined,
        Buffer.from("PK\x03\x04 word/document.xml"),
      ),
    ).toBe(".docx");
    expect(
      officeFormat(
        "download.bin",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        Buffer.alloc(0),
      ),
    ).toBe(".pptx");
    expect(
      officeFormat("note.txt", "text/plain", Buffer.from("word/document.xml")),
    ).toBeUndefined();
  });
  it("checks queued Office sources again even when prepare_response has no files", async () => {
    const { input, runtime, approve } = await setup();
    await approve();
    await input.outgoingFiles.workspace([{ path: "/deck.pptx" }]);
    runtime.put("/deck.pptx", Buffer.from("changed after queuing"));
    expect(
      await createPrepareResponseTool(input).execute({ text: "Done" }),
    ).toMatchObject({ completed: false });
    expect(input.outgoingFiles.items).toHaveLength(0);
  });
});
