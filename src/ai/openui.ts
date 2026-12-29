import type { ThreadRow } from "../db/types.js";
import { inspectOpenUi, validateOpenUi } from "../openui/validate.js";
import { threadChainScope } from "../memory/retrieval.js";
import type { FileResolver } from "../files/resolver.js";
import type { CreatedFileAttachment } from "../files/types.js";
import type { ToolBuildInput } from "./tools/types.js";
import type { TurnInput } from "./types.js";

// A shared thread can be continued from either client. Older callers that
// have no turn metadata use the creation origin.
type ReplySurface = { replyOrigin?: ThreadRow["origin"]; origin?: ThreadRow["origin"]; thread?: Pick<ThreadRow, "origin"> };

export function turnAllowsOpenUi(input: ReplySurface): boolean {
  return (input.replyOrigin ?? input.origin ?? input.thread?.origin) === "web";
}

export function validateReplyOpenUi(input: ReplySurface, source: string | undefined, fallback: string): string | undefined {
  if (source === undefined) return undefined;
  if (!turnAllowsOpenUi(input)) throw new Error("OpenUI is only available for messages sent from the website. Explain the limitation in text. Ask before substituting an HTML file.");
  if (!fallback.trim()) throw new Error("OpenUI requires a short accompanying answer in text.");
  return validateOpenUi(source);
}

export async function retainOpenUiImages(input: Pick<TurnInput, "repos" | "thread" | "resolveFile" | "signal"> & {
  source: string; fileResolver: FileResolver; attachments: CreatedFileAttachment[]; maxMessageId?: number;
}) {
  const { fileIds } = inspectOpenUi(input.source);
  if (!fileIds.length) return [];
  const scope = await threadChainScope(input.repos, input.thread, input.maxMessageId);
  for (const id of fileIds) {
    input.signal?.throwIfAborted();
    const attachment = input.attachments.find(file => file.fileId === id);
    if (!attachment && !scope.fileIds.includes(id)) throw new Error(`OpenUI image #${id} is not available in this conversation.`);
    const file = await input.repos.files.get(id, scope.messageScopes);
    if (!file || file.type !== "image") throw new Error(`OpenUI image #${id} is unavailable.`);
    if (input.thread.device_workspace) continue;
    const resolved = attachment?.data ?? (await (input.resolveFile
      ? input.resolveFile(file, input.signal) : input.fileResolver.resolveFile(file, input.signal))).bytes;
    await input.fileResolver.persistFile(file, resolved, input.signal);
  }
  return fileIds.filter(id => !scope.fileIds.includes(id));
}

// Only staged images depend on the outgoing queue. A previous upload can
// still back a card after the assistant replaces or withholds other files.
export function checkOpenUiAttachments({ responseDraft: draft, outgoingFiles }: Pick<ToolBuildInput, "responseDraft" | "outgoingFiles">) {
  if (!draft?.openuiAttachmentIds?.length) return;
  const ready = outgoingFiles?.ready ?? [];
  if (draft.openuiAttachmentIds.every(id => ready.some(file => file.fileId === id))) return;
  delete draft.openui;
  delete draft.openuiLanguage;
  delete draft.openuiAttachmentIds;
}
