import { requestBrowserAction } from "./browser.js";
import { z } from "zod";
import { MAX_CREATED_FILES_PER_ANSWER } from "../../files/limits.js";
import { CreateFileSchema } from "./createFile.js";
import { toToolError } from "./helpers.js";
import { defineBotTool, type ToolBuildInput } from "./types.js";
import { checkOpenUiAttachments, validateReplyOpenUi, retainOpenUiImages, turnAllowsOpenUi } from "../openui.js";
import { OPENUI_MAX_SOURCE_CHARS } from "../../openui/library.js";
import { OpenUiLanguageSchema, resolveOpenUiLanguage } from "../../openui/language.js";

const PrepareResponseSchema = z.object({
  text: z.string().max(32_000).optional(),
  files: z.array(CreateFileSchema).max(MAX_CREATED_FILES_PER_ANSWER).optional(),
  retain_drafts: z.array(z.string().startsWith("/")).max(MAX_CREATED_FILES_PER_ANSWER).optional(),
  openui: z.string().max(OPENUI_MAX_SOURCE_CHARS).optional().describe("Static OpenUI source. Include a standalone answer in text and set openui_language."),
  openui_language: OpenUiLanguageSchema.optional().describe("Language of the answer and UI, independent of the account or website language."),
});

export function createPrepareResponseTool(input: ToolBuildInput) {
  const web = turnAllowsOpenUi(input);
  const inputSchema: z.ZodType<z.infer<typeof PrepareResponseSchema>> = web
    ? PrepareResponseSchema : PrepareResponseSchema.omit({ openui: true, openui_language: true });
  return defineBotTool({
    description: `Stage verified ${web ? "OpenUI, " : ""}files or a retained draft. `
      + "Use create_file fields and limits for workspace files. After success, give the final answer in chat. Queued files carry over, and submitting the same path replaces it. Repair only failed paths. After three failed Office repairs explain the blocker and use retain_drafts to withhold those paths. Omit internal hashes, renderer versions and review counts unless requested.",
    inputSchema,
    execute: async ({ text, files = [], retain_drafts = [], openui, openui_language }, signal) => {
      try {
        signal?.throwIfAborted();
        if (!input.outgoingFiles) throw new Error("Attachment queue is unavailable.");
        if (!input.responseDraft) throw new Error("Response draft is unavailable.");
        // Older Codex threads retain the tool list from thread/start. They can
        // explicitly request the same handoff through this existing tool.
        const legacy = text?.match(/^\[\[browser:([\da-f-]{36})\]\]\s+([\s\S]+)$/i);
        if (legacy) {
          const message = legacy[2].trim();
          if (!message || message.length > 900 || files.length || retain_drafts.length || openui) return { completed: false, error: "Provide only a short browser request." };
          return await requestBrowserAction(input, legacy[1], message, signal);
        }
        const ui = validateReplyOpenUi(input, openui, text ?? input.responseDraft.text);
        if (text !== undefined) input.responseDraft.text = text.trim();
        if (retain_drafts.length && !input.responseDraft.text) throw new Error("Explain the draft blocker in text.");
        await input.outgoingFiles.retainDrafts(retain_drafts);
        if (!input.responseDraft.text && !files.length && !input.outgoingFiles.items.length) throw new Error("Provide final text or files.");
        const result = await input.outgoingFiles.workspace(files, signal);
        await input.outgoingFiles.verifyOfficeAttachments(signal);
        const prepared = result.prepared.map(({ attachment }) => ({ file_id: attachment.fileId, path: attachment.sourceVirtualPath! }));
        const errors = input.outgoingFiles.unresolved;
        if (errors.length) return { completed: false, error: "Some files could not be prepared. Repair only failed paths, then prepare_response again.", prepared, errors };
        const attachments = input.outgoingFiles.ready;
        if (ui) {
          input.responseDraft.openuiAttachmentIds = await retainOpenUiImages({
            repos: input.repos, thread: input.thread, maxMessageId: input.maxMessageId,
            source: ui, fileResolver: input.outgoingFiles.fileResolver, resolveFile: input.resolveFile, attachments, signal,
          });
          input.responseDraft.openui = ui;
          input.responseDraft.openuiLanguage = resolveOpenUiLanguage(input.responseDraft.text, openui_language);
        }
        return { completed: true, text: input.responseDraft.text, file_ids: attachments.map((file) => file.fileId), ...(ui ? {
          openui: ui, openuiLanguage: resolveOpenUiLanguage(input.responseDraft.text, openui_language),
        } : {}) };
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error;
        return { completed: false, ...toToolError(input, "prepare_response", error, { threadId: input.thread.id }) };
      } finally {
        checkOpenUiAttachments(input);
      }
    },
    // Keep the full visual source out of the tool result.
    toModelOutput: ({ input: args, output }) => ({
      type: "json",
      value: output.completed && args.text !== undefined && "file_ids" in output
        ? { completed: true, file_ids: output.file_ids }
        : output,
    }),
  });
}
