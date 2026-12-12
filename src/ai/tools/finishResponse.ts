import { z } from "zod";
import { MAX_CREATED_FILES_PER_ANSWER } from "../../files/limits.js";
import { CreateFileSchema } from "./createFile.js";
import { toToolError } from "./helpers.js";
import { defineBotTool, type ToolBuildInput } from "./types.js";
import { finishResponseOpenUi, retainOpenUiImages, threadAllowsOpenUi } from "../openui.js";
import { OPENUI_MAX_SOURCE_CHARS } from "../../openui/library.js";
import { OpenUiLanguageSchema, resolveOpenUiLanguage } from "../../openui/language.js";

const FinishResponseSchema = z.object({
  text: z.string().max(32_000).optional(),
  files: z.array(CreateFileSchema).max(MAX_CREATED_FILES_PER_ANSWER).optional(),
  retain_drafts: z.array(z.string().startsWith("/")).max(MAX_CREATED_FILES_PER_ANSWER).optional(),
  openui: z.string().max(OPENUI_MAX_SOURCE_CHARS).optional().describe("Static OpenUI for useful visuals in web chats. Supply the conclusion in text, use attached file:UUID images and verified HTTPS links, and match openui_language to the answer."),
  openui_language: OpenUiLanguageSchema.optional().describe("Language of this answer and its generated UI, independent of the website/account language. Use en for an English answer or ru for a Russian answer. Set when supplying openui."),
});

export function createFinishResponseTool(input: ToolBuildInput) {
  const inputSchema: z.ZodType<z.infer<typeof FinishResponseSchema>> = threadAllowsOpenUi(input.thread)
    ? FinishResponseSchema : FinishResponseSchema.omit({ openui: true, openui_language: true });
  return defineBotTool({
    holdsCommandActivity: true,
    description: "Call alone after verification with final text and/or workspace files using create_file fields and limits. Success ends the turn. Text precedes attachments. Queued files carry over, and submitting the same path replaces it. Repair only failed paths. After three failed Office repairs explain the blocker and use retain_drafts to withhold those paths. Omit internal hashes, renderer versions and review counts unless requested.",
    inputSchema,
    execute: async ({ text, files = [], retain_drafts = [], openui, openui_language }, signal) => {
      try {
        signal?.throwIfAborted();
        if (!input.outgoingFiles) throw new Error("Attachment queue is unavailable.");
        if (!input.responseDraft) throw new Error("Response draft is unavailable.");
        const ui = finishResponseOpenUi(input.thread, openui, text ?? input.responseDraft.text);
        if (text !== undefined) input.responseDraft.text = text.trim();
        if (retain_drafts.length && !input.responseDraft.text) throw new Error("Explain the draft blocker in text.");
        await input.outgoingFiles.retainDrafts(retain_drafts);
        if (!input.responseDraft.text && !files.length && !input.outgoingFiles.items.length) throw new Error("Provide final text or files.");
        const result = await input.outgoingFiles.workspace(files, signal);
        await input.outgoingFiles.verifyOfficeAttachments(signal);
        const prepared = result.prepared.map(({ attachment }) => ({ file_id: attachment.fileId, path: attachment.sourceVirtualPath! }));
        const errors = input.outgoingFiles.unresolved;
        if (errors.length) return { completed: false, error: "Some files could not be prepared. Repair only failed paths, then finish_response again.", prepared, errors };
        const attachments = input.outgoingFiles.ready;
        if (ui) await retainOpenUiImages({ repos: input.repos, thread: input.thread, maxMessageId: input.maxMessageId,
          source: ui, fileResolver: input.outgoingFiles.fileResolver, resolveFile: input.resolveFile,
          attachments, signal });
        return { completed: true, text: input.responseDraft.text, file_ids: attachments.map((file) => file.fileId), ...(ui ? {
          openui: ui, openuiLanguage: resolveOpenUiLanguage(input.responseDraft.text, openui_language),
        } : {}) };
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error;
        return { completed: false, ...toToolError(input, "finish_response", error, { threadId: input.thread.id }) };
      }
    },
    // Full results remain in details for delivery and forks. For explicit text, the
    // model already has the answer and visual source in its own call arguments.
    toModelOutput: ({ input: args, output }) => ({
      type: "json",
      value: output.completed && args.text !== undefined && "file_ids" in output
        ? { completed: true, file_ids: output.file_ids }
        : output,
    }),
  });
}
