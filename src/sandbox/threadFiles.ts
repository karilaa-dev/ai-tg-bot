import type { ToolBuildInput } from "../ai/tools/types.js";
import { computerUploadKey } from "../devices/files.js";
import { workspace } from "../devices/workspace.js";
import { threadChainScope } from "../memory/retrieval.js";
import type { SandboxThreadFile } from "../sandbox/types.js";

type FileScopeInput = Pick<ToolBuildInput, "repos" | "thread" | "maxMessageId" | "currentScope" | "outgoingFiles">;

export async function resolveThreadFileDescriptors(
  input: FileScopeInput,
  signal?: AbortSignal,
  selectedFileIds?: string[],
): Promise<SandboxThreadFile[]> {
  return (await resolveThreadFiles(input, signal, selectedFileIds)).descriptors;
}

export async function resolveThreadFiles(input: FileScopeInput, signal?: AbortSignal, selectedFileIds?: string[]) {
  signal?.throwIfAborted();
  const scope = await (input.currentScope?.() ?? threadChainScope(input.repos, input.thread, input.maxMessageId));
  const visible = new Set(scope.fileIds);
  for (const file of input.outgoingFiles?.ready ?? []) visible.add(file.fileId);
  const selected = selectedFileIds
    ? [...new Set(selectedFileIds)].filter(fileId => visible.has(fileId))
    : [...visible];
  signal?.throwIfAborted();
  const device = workspace(input.thread);
  const [files, refs, sourceIds] = await Promise.all([
    input.repos.files.listByIds(selected, scope.messageScopes),
    device ? [] : input.repos.files.listTelegramFileRefs(selected),
    device
      ? input.repos.files.listIdsWithSources(selected, ["device"], "default", computerUploadKey(device))
      : input.repos.files.listIdsWithSources(selected, ["web", "local"], "default"),
  ]);
  signal?.throwIfAborted();
  const storedIds = new Set(sourceIds);
  const refsByFile = new Map<string, typeof refs>();
  for (const ref of refs) {
    const list = refsByFile.get(ref.file_id) ?? [];
    list.push(ref);
    refsByFile.set(ref.file_id, list);
  }
  const descriptors = files.map((file) => ({
    fileId: file.id,
    messageId: file.message_id,
    name: file.name,
    mimeType: file.mime_type,
    expectedSize: file.size,
    expectedSha256: file.content_sha256,
    telegramRefs: (refsByFile.get(file.id) ?? []).map((ref) => ({
      id: ref.id,
      telegramFileId: ref.telegram_file_id,
      telegramSize: ref.telegram_size,
      width: ref.width,
      height: ref.height,
      direction: ref.direction,
      mediaKind: ref.media_kind,
      isPrimary: ref.is_primary === 1,
      lastSeenAt: ref.last_seen_at,
    })),
  })).filter((file) => storedIds.has(file.fileId) || file.telegramRefs.some((ref) => ref.isPrimary));
  return { files, descriptors };
}
