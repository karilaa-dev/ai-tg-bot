import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMaterializeChatFilesTool } from "../../src/ai/tools/materializeChatFiles.js";
import { createRenderPdfPagesTool } from "../../src/ai/tools/renderPdfPages.js";
import { createSearchInFileTool } from "../../src/ai/tools/searchInFile.js";
import { createReadFileSectionTool } from "../../src/ai/tools/readFileSection.js";
import { toolResultFailed } from "../../src/codex/toolOutcome.js";
import { fixtureUuid } from "./uuid.js";
import { testTools } from "../helpers/codexTools.js";
import { loadTestConfig } from "../../src/config.js";
import { createDatabase, type AppDatabase } from "../../src/db/index.js";
import { createRepos, type Repos } from "../../src/db/repos/index.js";
import type { FileRow, ThreadRow, UserRow } from "../../src/db/types.js";
import { recordComputerFile, uploadPath } from "../../src/devices/files.js";
import { DeviceHub } from "../../src/devices/hub.js";
import { RoutedRuntime } from "../../src/devices/runtime.js";
import { workspace } from "../../src/devices/workspace.js";
import { testConnection } from "../helpers/device.js";
import { createLogger } from "../../src/logger.js";
import type { CommandRuntime, SandboxCommandResult } from "../../src/sandbox/types.js";
import { telegramFileSource } from "../../src/files/telegramSource.js";
import { buildToolRegistry, type ToolBuildInput } from "../../src/ai/tools/index.js";

describe("sandbox document tools", () => {
  let db: AppDatabase;
  let repos: Repos;
  let user: UserRow;
  let thread: ThreadRow;
  let pdf: FileRow;

  beforeEach(async () => {
    const config = loadTestConfig();
    db = createDatabase(config);
    await db.initialize();
    repos = createRepos(db.db, db.search);
    user = await repos.users.ensure({ tgId: 910, firstName: "PDF", lang: "en" });
    thread = await repos.threads.activeForUserTopic(user.tg_id, null);
    const message = await repos.messages.insert({
      threadId: thread.id,
      role: "user",
      kind: "file",
      content: { text: "PDF" },
      textPlain: "PDF",
    });
    pdf = await repos.files.insertFile({
      userId: user.tg_id,
      threadId: thread.id,
      messageId: message.id,
      type: "pdf",
      mimeType: "application/pdf",
      extractionStatus: "source_only",
      name: "scan.pdf",
      size: 123,
      isInline: false,
    });
    await repos.files.rememberTelegramObservation(pdf.id, telegramFileSource({
      fileId: "telegram-pdf",
      fileUniqueId: "unique-pdf",
      mimeType: "application/pdf",
    }), {
      direction: "inbound",
      mediaKind: "document",
      telegramMessageId: 5,
      refs: [{ fileId: "telegram-pdf", fileUniqueId: "unique-pdf", size: 123, primary: true }],
    });
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("accepts UUID file references and rejects numeric or malformed IDs across file tools", () => {
    const tools = buildToolRegistry(buildInput(fakeRuntime(pdf.id)));
    const cases = [
      { tool: "load_message", args: { message_id: 1 }, field: "file_ids", multiple: true },
      { tool: "materialize_chat_files", args: {}, field: "file_ids", multiple: true },
      { tool: "search_in_file", args: { query: "needle" }, field: "file_id", multiple: false },
      { tool: "read_file_section", args: { chunk_index: 0 }, field: "file_id", multiple: false },
      { tool: "render_pdf_pages", args: { pages: [1] }, field: "file_id", multiple: false },
      { tool: "inspect_office_file", args: {}, field: "file_id", multiple: false },
      { tool: "transcribe_audio", args: {}, field: "file_id", multiple: false },
    ];
    for (const { tool, args, field, multiple } of cases) {
      const schema = tools[tool]!.inputSchema;
      expect(schema.safeParse({ ...args, [field]: multiple ? [pdf.id] : pdf.id }).success).toBe(true);
      for (const invalid of [1, "1", "not-a-uuid"]) {
        expect(schema.safeParse({ ...args, [field]: multiple ? [invalid] : invalid }).success).toBe(false);
      }
    }
  });

  it("inspects only a visible Office attachment and passes lookup options as literal arguments", async () => {
    const deck = await repos.files.insertFile({
      userId: user.tg_id, threadId: thread.id, messageId: pdf.message_id!, type: "other",
      extractionStatus: "source_only", name: "Quarterly review.PPTX", size: 123, isInline: false,
    });
    await repos.files.rememberTelegramObservation(deck.id, telegramFileSource({ fileId: "deck" }), {
      direction: "inbound", mediaKind: "document", telegramMessageId: 6,
      refs: [{ fileId: "deck", size: 123, primary: true }],
    });
    const runtime = fakeRuntime(deck.id);
    const path = `/home/user/telegram-files/${deck.id}--Quarterly review.PPTX`;
    vi.mocked(runtime.materializeFiles).mockResolvedValue({
      directory: "/home/user/telegram-files", available: 1,
      files: [{ fileId: deck.id, originalName: deck.name, mimeType: deck.mime_type, path, status: "available" }],
    });
    vi.mocked(runtime.execute).mockResolvedValue({
      ...commandResult(),
      stdout: JSON.stringify({ format: "pptx", slides: 4, next_offset: 5,
        items: [{ slide: 2, kind: "notes", text: "Quarterly sales" }] }),
    });
    const input = buildInput(runtime);
    const loaded = await buildToolRegistry(input).load_message!.execute({ message_id: pdf.message_id! });
    expect(loaded.files).toContainEqual(expect.objectContaining({ file_id: deck.id, recommended_tool: "inspect_office_file" }));
    const tool = testTools({ buildInput: () => input }).find(t => t.name === "inspect_office_file")!;
    expect(tool.namespace).toBe("office");
    const hidden = await tool.execute("missing", { file_id: fixtureUuid(987) }, undefined);
    expect(hidden.isError).toBe(true);
    expect(runtime.materializeFiles).not.toHaveBeenCalled();
    expect(runtime.execute).not.toHaveBeenCalled();
    const query = "--sales ' Q1";
    const output = await tool.execute("inspect", { file_id: deck.id, slide: 2, query, offset: 4, limit: 1 },
      undefined);
    expect(runtime.execute).toHaveBeenCalledWith(expect.objectContaining({
      command: "office-files", args: ["inspect", path, "--offset", "4", "--limit", "1", "--slide", "2", `--query=${query}`],
    }));
    expect(output.details).toMatchObject({ file_id: deck.id, returned_items: 1, next_offset: 5 });
    expect(JSON.stringify(output.details)).not.toContain("Quarterly sales");
    expect(JSON.stringify(output.content)).toContain("Quarterly sales");
  });

  it("scopes Office workspace lookups, validates selectors and reports truncated output", async () => {
    const runtime = fakeRuntime(pdf.id);
    const tool = buildToolRegistry(buildInput(runtime)).inspect_office_file!;
    for (const params of [{}, { path: "relative" }, { file_id: pdf.id, path: "/book.xlsx" },
      { path: "/deck.pptx", slide: 0 }, { path: "/book.xlsx", slide: 1, sheet: "Totals" },
      { path: "/doc.docx", offset: -1 }, { path: "/book.xlsx", limit: 101 }]) {
      expect(tool.inputSchema.safeParse(params).success).toBe(false);
    }
    vi.mocked(runtime.execute).mockResolvedValue({ ...commandResult(), stdoutTruncated: true });
    expect(await tool.execute({ path: "/book.xlsx", sheet: "Totals" })).toMatchObject({ error: expect.stringContaining("truncated") });
    expect(runtime.execute).toHaveBeenCalledWith(expect.objectContaining({
      command: "office-files", args: ["inspect", "/home/user/workspace/book.xlsx", "--offset", "0", "--limit", "40", "--sheet=Totals"],
    }));
    expect(runtime.materializeFiles).not.toHaveBeenCalled();
  });

  it.each([
    ["audio", "recording.ogg", "inspect_media", 120],
    ["audio", "long.wav", "materialize_chat_files", 51 * 1024 * 1024],
    ["other", "clip.mp4", "materialize_chat_files", 512],
    ["other", "long.webm", "materialize_chat_files", 51 * 1024 * 1024],
  ] as const)("recommends the same scoped media tools across attachment lookups for %s %s", async (type, name, tool, size) => {
    const file = await repos.files.insertFile({
      userId: user.tg_id, threadId: thread.id, messageId: pdf.message_id!, type,
      extractionStatus: "source_only", name, size, isInline: false,
    });
    await repos.files.rememberTelegramObservation(file.id, telegramFileSource({ fileId: name }), {
      direction: "inbound", mediaKind: type === "audio" ? "audio" : "document", telegramMessageId: 6,
      refs: [{ fileId: name, size, primary: true }],
    });
    const tools = buildToolRegistry(buildInput(fakeRuntime(file.id)));
    const { files } = await tools.load_message!.execute({ message_id: pdf.message_id! });
    const large = size > 50 * 1024 * 1024;
    expect(files).toContainEqual(expect.objectContaining({
      file_id: file.id, recommended_tool: tool,
    }));
    const args = { file_id: file.id };
    const materialized = await tools.materialize_chat_files!.execute({ file_ids: [file.id] });
    expect(materialized.files[0].status).toBe("available");
    const hints = materialized.files[0].recommended_tools;
    if (type === "audio") {
      expect(hints[0]).toContain("inspect_media");
      expect(hints[0]).toContain(large ? "FFmpeg" : file.id);
    } else {
      expect(hints[0]).toContain("FFmpeg");
      expect(hints[0]).toContain("inspect_media");
    }
    for (const result of [
      await tools.read_file_section!.execute({ ...args, chunk_index: 0 }),
      await tools.search_in_file!.execute({ ...args, query: "word" }),
    ]) {
      expect(result).toMatchObject({ error: "media_not_indexed", message: expect.stringContaining(tool) });
      expect(result.message).not.toMatch(/video_view|get_metadata/);
      if (type !== "audio") expect(result.message).toContain("FFmpeg");
    }
  });

  it.each([["old.DOC", ".docx"], ["template.POTX", ".pptx"], ["legacy.ods", ".xlsx"]])(
    "recommends matching editable import for %s", async (name, target) => {
      const file = await repos.files.insertFile({
        userId: user.tg_id, threadId: thread.id, messageId: pdf.message_id!, type: "other",
        extractionStatus: "source_only", name, size: 123, isInline: false,
      });
      await repos.files.rememberTelegramObservation(file.id, telegramFileSource({ fileId: "legacy" }), {
        direction: "inbound", mediaKind: "document", telegramMessageId: 6,
        refs: [{ fileId: "legacy", size: 123, primary: true }],
      });
      const runtime = fakeRuntime(file.id);
      const tool = buildToolRegistry(buildInput(runtime)).materialize_chat_files!;
      expect(await tool.execute({ file_ids: [file.id] })).toMatchObject({
        files: [{ recommended_tools: [`office-files import <path> converted${target}`, `office-files inspect converted${target}`] }],
      });
    },
  );

  it("returns file and chunk IDs that let research continue from a thread search into the matched document", async () => {
    const message = await repos.messages.insert({ threadId: thread.id, role: "user", content: {}, textPlain: "Attached notes" });
    const file = await repos.files.insertFile({
      userId: user.tg_id, threadId: thread.id, messageId: message.id,
      type: "txt", name: "notes.txt", size: 100, isInline: false,
    });
    const chunk = await repos.files.insertChunk({ fileId: file.id, idx: 3, content: "Obsidian launch code is ZULU-817." });
    await repos.files.insertChunk({ fileId: file.id, idx: 4, content: "Adjacent section." });
    const allChunks = vi.spyOn(repos.files, "chunks");
    const metadata = vi.spyOn(repos.files, "chunkMetadata");
    const range = vi.spyOn(repos.files, "chunkRange");
    const tools = testTools({ buildInput: () => buildInput(fakeRuntime(pdf.id)) });
    const search = tools.find(tool => tool.name === "search_thread")!;
    const matched = await search.execute("search", { query: "Obsidian" }, undefined);
    const result = matched.details as { results: Array<{ file_id: string; chunk_index: number }> };
    expect(result.results).toEqual([expect.objectContaining({ kind: "chunk", file_id: file.id, chunk_id: chunk.id, chunk_index: 3 })]);
    const read = tools.find(tool => tool.name === "read_file_section")!;
    const section = await read.execute("read", result.results[0]!, undefined);
    expect(section.details).toMatchObject({ content: expect.stringContaining("ZULU-817") });
    expect(metadata).toHaveBeenCalledWith([chunk.id], expect.arrayContaining([file.id]));
    expect(range).toHaveBeenCalledWith(file.id, 3, 1);
    expect(allChunks).not.toHaveBeenCalled();
    expect(await repos.files.chunkMetadata([chunk.id], [pdf.id])).toEqual([]);
  });

  it("finds assistant attachments by their visible filename even when the message omits the name", async () => {
    const earlier = await repos.messages.insert({ threadId: thread.id, role: "assistant", content: {}, textPlain: "Done" });
    const file = await repos.files.insertFile({
      userId: user.tg_id, threadId: thread.id, messageId: earlier.id, type: "txt", name: "internal.txt",
      size: 8, contentMd: "original", isInline: true,
    });
    await repos.files.attachToMessage(earlier.id, file.id, { displayName: "My Notes.txt" });
    const input = buildInput(fakeRuntime(pdf.id));
    const search = (query: string, maxMessageId?: number) =>
      buildToolRegistry({ ...input, maxMessageId }).search_thread!.execute({ query, limit: 8 });
    expect(await search("NOTES.txt")).toMatchObject({ files: [{ file_id: file.id, name: "My Notes.txt", type: "txt" }] });
    expect(await search("internal.txt")).not.toHaveProperty("files");
    expect(await search("notes.txt", pdf.message_id!)).not.toHaveProperty("files");
  });

  it.each([["txt", "inline.txt"], ["other", "mislabelled.mp4"]] as const)("uses available text regardless of file type (%s)", async (type, name) => {
    const content = "A short report about Obsidian.";
    const file = await repos.files.insertFile({ userId: user.tg_id, threadId: thread.id, type, name,
      size: content.length, contentMd: content, isInline: true });
    const input = buildInput(fakeRuntime(pdf.id));
    const search = createSearchInFileTool(input);
    const read = createReadFileSectionTool(input);
    const match = await search.execute({ file_id: file.id, query: "missing OBSIDIAN", limit: 1 });
    expect(match).toMatchObject({ results: [{ chunk_index: 0, snippet: content }] });
    expect(JSON.stringify(match)).not.toContain("chunk_id");
    expect(await search.execute({ file_id: file.id, query: "absent", limit: 1 })).toEqual({ results: [] });
    expect(await read.execute({ file_id: file.id, chunk_index: 0, count: 1 })).toEqual({ content });
    expect(await read.execute({ file_id: file.id, chunk_index: -1, count: 1 })).toEqual({ outline: [{ chunk_index: 0, heading_path: null }] });
  });

  it("checks visibility once for a batch and counts only wholly unsuccessful restorations as failures", async () => {
    const runtime = fakeRuntime(pdf.id);
    const tool = createMaterializeChatFilesTool(buildInput(runtime));
    const scopes = vi.spyOn(repos.files, "listRecoverableIds");
    const missing = [1, 2, 3, 4].map(fixtureUuid);
    const mixed = await tool.execute({ file_ids: [...missing, pdf.id] });
    expect(scopes).toHaveBeenCalledOnce();
    expect(toolResultFailed(mixed)).toBe(false);
    expect(mixed).toMatchObject({ files: [...missing.map(file_id => ({ file_id, error_code: "file_not_found_in_thread" })),
      { file_id: pdf.id, status: "available" }] });
    const failed = await tool.execute({ file_ids: missing });
    expect(toolResultFailed(failed)).toBe(true);
    expect(failed).toMatchObject({ files: missing.map(file_id => ({ file_id, status: "source_unavailable" })) });
    expect(runtime.materializeFiles).toHaveBeenCalledOnce();
  });

  it("locates paired uploads and assistant outputs on the bound PC within the visible chat history", async ({ onTestFinished }) => {
    const device = { deviceId: crypto.randomUUID(), name: "PC", folder: "C:\\Projects", platform: "windows", mode: "full" } as const;
    const props = { userId: user.tg_id, topicId: null, title: "Files", origin: "web", device } as const;
    const chat = await repos.threads.create(props);
    const session = crypto.randomUUID();
    const path = uploadPath(chat.id, session, "image.png");
    const image = { name: "image.png", type: "image/png", size: 793_755 };
    const upload = await recordComputerFile(repos.files, user.tg_id, chat.id, device, { ...image, session, path });
    const message = await repos.messages.insert({ threadId: chat.id, role: "user", content: {}, textPlain: "See image" });
    await repos.files.setMessageId(upload.id, message.id);
    const output = await recordComputerFile(repos.files, user.tg_id, chat.id, device, { ...image, path: "result.png" });
    const reply = await repos.messages.insert({ threadId: chat.id, role: "assistant", content: {}, textPlain: "Done" });
    await repos.files.setMessageId(output.id, reply.id);

    const hub = new DeviceHub(db.db, { isAllowed: async () => true });
    const pc = testConnection(device.deviceId, user.tg_id);
    vi.spyOn(hub, "connection").mockReturnValue(pc);
    const stat = vi.spyOn(pc, "request").mockResolvedValue({ id: "", ok: true, size: image.size });
    const modal = fakeRuntime(pdf.id);
    const runtime = new RoutedRuntime({ config: loadTestConfig(), repos }, modal, hub);
    onTestFinished(() => runtime.dispose());
    const tool = (thread: ThreadRow) => createMaterializeChatFilesTool({ ...buildInput(runtime), thread, device: workspace(thread) });
    const input = { file_ids: [upload.id, output.id] };
    const native = device.folder + "\\" + path.replaceAll("/", "\\");
    expect(await tool(chat).execute(input)).toMatchObject({ files: [
      { file_id: upload.id, status: "available", path: native },
      { file_id: output.id, status: "available", path: "C:\\Projects\\result.png" },
    ] });
    const fork = await repos.threads.create({ ...props, parentThreadId: chat.id, forkPointMessageId: message.id });
    expect(await tool(fork).execute(input)).toMatchObject({ files: [
      { file_id: upload.id, status: "available", path: native },
      { file_id: output.id, error_code: "file_not_found_in_thread" },
    ] });
    const other = await repos.threads.create({ ...props, device: { ...device, deviceId: crypto.randomUUID() } });
    const linked = await repos.messages.insert({ threadId: other.id, role: "user", content: {}, textPlain: "Other PC" });
    // A message link makes metadata visible, but cannot make an upload from another PC or a Telegram file local.
    await repos.files.attachToMessage(linked.id, upload.id);
    await repos.files.attachToMessage(linked.id, pdf.id);
    const unavailable = [upload.id, pdf.id];
    expect(await tool(other).execute({ file_ids: unavailable })).toMatchObject({
      files: unavailable.map(file_id => ({ file_id, status: "source_unavailable", error_code: "restorable_source_missing" })),
    });
    expect(stat).toHaveBeenCalledTimes(3);
    expect(stat.mock.calls.every(([request]) => request.action === "stat" && request.folder === device.folder)).toBe(true);
    expect(modal.materializeFiles).not.toHaveBeenCalled();
  });

  it("materializes only requested scoped IDs and returns exact read-only paths", async () => {
    const runtime = fakeRuntime(pdf.id);
    const tool = createMaterializeChatFilesTool(buildInput(runtime));

    const result = await tool.execute({ file_ids: [pdf.id] });

    expect(runtime.materializeFiles).toHaveBeenCalledWith(expect.objectContaining({
      files: [expect.objectContaining({ fileId: pdf.id, name: "scan.pdf" })],
    }));
    expect(result).toEqual({
      directory: "/home/user/telegram-files",
      files: [expect.objectContaining({
        file_id: pdf.id,
        path: `/home/user/telegram-files/${pdf.id}--scan.pdf`,
        status: "available",
      })],
    });
  });

  it("returns model-visible JPEG content for scanned PDF pages and removes temporary files", async () => {
    const runtime = fakeRuntime(pdf.id);
    const tool = createRenderPdfPagesTool(buildInput(runtime));

    const result = await tool.execute({ file_id: pdf.id, pages: [2, 1, 2] });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.pages.map((page) => page.page)).toEqual([2, 1]);
    expect(runtime.execute).toHaveBeenCalledTimes(2);
    expect(vi.mocked(runtime.execute).mock.calls[0]?.[0]).toMatchObject({
      command: "bash",
      args: expect.arrayContaining([`/home/user/telegram-files/${pdf.id}--scan.pdf`]),
    });
    expect(vi.mocked(runtime.execute).mock.calls[1]?.[0]).toMatchObject({ command: "rm" });
    const model = await tool.toModelOutput?.({ toolCallId: "render", input: { file_id: pdf.id, pages: [2, 1] }, output: result });
    expect(model).toMatchObject({
      type: "content",
      value: expect.arrayContaining([expect.objectContaining({ type: "image-data", mediaType: "image/jpeg" })]),
    });
  });

  it("renders workspace PDFs by content without queuing them for delivery", async () => {
    const runtime = fakeRuntime(pdf.id);
    const tool = createRenderPdfPagesTool(buildInput(runtime));
    expect(tool.inputSchema.safeParse({ path: "/drawing", file_id: pdf.id })).toMatchObject({ success: false });
    expect(tool.inputSchema.safeParse({})).toMatchObject({ success: false });
    const result = await tool.execute({ path: "/drawing", pages: [1] });
    expect(result).toMatchObject({ pages: [{ page: 1 }] });
    expect(runtime.materializeFiles).not.toHaveBeenCalled();
    expect(runtime.execute).toHaveBeenCalledWith(expect.objectContaining({
      command: "bash", args: expect.arrayContaining(["/home/user/workspace/drawing"]),
    }));
  });

  it("routes source-only PDF lexical search to the sandbox", async () => {
    const result = await createSearchInFileTool(buildInput(fakeRuntime(pdf.id))).execute({
      file_id: pdf.id,
      query: "needle",
      limit: 5,
    });
    expect(result).toMatchObject({ error: "sandbox_required", file_id: pdf.id });
  });

  function buildInput(commandRuntime: CommandRuntime): ToolBuildInput {
    return {
      config: loadTestConfig(),
      db,
      repos,
      user,
      thread,
      logger: createLogger(loadTestConfig()),
      commandRuntime,
    };
  }
});

function fakeRuntime(fileId: string): CommandRuntime {
  const materializeFiles = vi.fn(async () => ({
    directory: "/home/user/telegram-files",
    available: 1,
    files: [{
      fileId,
      originalName: "scan.pdf",
      mimeType: "application/pdf",
      path: `/home/user/telegram-files/${fileId}--scan.pdf`,
      status: "available" as const,
    }],
  }));
  const execute = vi.fn(async () => commandResult());
  return {
    materializeFiles,
    execute,
    readWorkspaceFile: vi.fn(async (request) => ({
      sandboxId: "sandbox-1",
      canonicalPath: request.virtualPath,
      bytes: Buffer.from(`jpeg:${request.virtualPath}`),
      size: Buffer.byteLength(`jpeg:${request.virtualPath}`),
      contentSha256: "hash",
      sourceCanonicalPath: null,
    })),
    readSourceFile: vi.fn(async () => Buffer.alloc(0)),
    dispose: vi.fn(async () => undefined),
  };
}

function commandResult(): SandboxCommandResult {
  return {
    stdout: "",
    stderr: "",
    exitCode: 0,
    timedOut: false,
    stdoutTruncated: false,
    stderrTruncated: false,
    threadFiles: { directory: "/home/user/telegram-files", available: 1, files: [] },
  };
}
