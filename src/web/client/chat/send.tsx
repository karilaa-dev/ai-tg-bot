import { useCallback, useSyncExternalStore } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Loader } from "@cloudflare/kumo/components/loader";
import { IconAlertCircle, IconFile, IconPencil, IconTrash } from "@tabler/icons-react";
import { useUiLanguage } from "../i18n.js";
import { ChatApiError, describeError, type ChatMessage } from "./api.js";
import { newRequestId, type Draft, type DraftStore, type PendingSend } from "./drafts.js";
import { useChatStrings } from "./strings.js";

const noPending: readonly PendingSend[] = [];
const noSubscription = () => () => {};
export function usePendingSends(drafts: DraftStore | undefined, threadId: string) {
  const pendingSnapshot = useCallback(() => drafts?.pending(threadId) ?? noPending, [drafts, threadId]);
  return useSyncExternalStore(drafts?.subscribe ?? noSubscription, pendingSnapshot, pendingSnapshot);
}

export async function sendDraft(threadId: string, drafts: DraftStore, input: Draft, { deliver, current, follow, refreshed }: {
  deliver: (item: Draft & { requestId: string }) => Promise<{ messageId: number }>;
  current: () => ChatMessage[] | undefined;
  follow: () => void;
  refreshed: (sent: boolean) => void;
}) {
  const { questionId, questionAnswers, browserMessageId } = input;
  if (!drafts.active) return;
  const text = input.text.trim();
  // Retrying from the card is the same operation as using the Retry button.
  const retry = questionId && drafts.pending(threadId).find(item => item.status === "failed"
    && item.questionId === questionId && item.text === text
    && JSON.stringify(item.questionAnswers) === JSON.stringify(questionAnswers));
  const requestId = input.requestId ?? (retry ? retry.requestId : newRequestId());
  const item: PendingSend = { requestId, questionId, questionAnswers, browserMessageId, text, files: input.files, status: "sending" };
  if (!drafts.beginSend(threadId, item)) return;
  follow();
  try {
    const result = await deliver({ text: item.text, requestId, questionId, questionAnswers, browserMessageId, files: item.files });
    if (!drafts.active) return;
    drafts.confirmSend(threadId, requestId, result.messageId);
    const messages = current();
    if (messages?.some(message => message.id === result.messageId) ||
        (messages?.[0] && messages[0].id > result.messageId)) {
      // An interrupted send may already be in the loaded transcript or an older page.
      drafts.reconcileSends(threadId, new Set([result.messageId]));
    }
    refreshed(true);
  } catch (error) {
    if (!drafts.active) return;
    drafts.failSend(threadId, requestId, error ?? new Error());
    if ((questionId || browserMessageId) && error instanceof ChatApiError && error.actionClosed) {
      drafts.removeFailedSend(threadId, requestId);
      refreshed(false);
    }
  }
}

export function PendingMessages({ pending, send, threadId, drafts, setDraft }: {
  pending: readonly PendingSend[]; send: (item: Draft) => Promise<void>;
  threadId: string; drafts: DraftStore; setDraft: (value: Draft) => void;
}) {
  const t = useChatStrings();
  const language = useUiLanguage();
  const editFailed = (item: Extract<PendingSend, { status: "failed" }>) => {
    if (!drafts.removeFailedSend(threadId, item.requestId)) return;
    setDraft({ text: item.text, files: item.files, requestId: item.requestId, questionId: item.questionId, questionAnswers: item.questionAnswers, browserMessageId: item.browserMessageId });
  };

  return <>{pending.map(item => {
    const fileNames = item.status === "sent" ? item.fileNames : item.files.map(file => file.name);
    return <article key={item.requestId} className="chat-message" data-role="user" data-pending={item.status}>
      <div className="chat-bubble">{item.text && <p className="chat-plain">{item.text}</p>}
        {fileNames.length > 0 && <ul className="chat-pending-files">{fileNames.map((name, index) => <li key={index}><IconFile size={14} aria-hidden="true" />{name}</li>)}</ul>}
      </div>
      {item.status === "failed" ? <div className="chat-send-failed" role="alert">
        <IconAlertCircle size={16} aria-hidden="true" /><span>{item.error === null ? t.interruptedSend : describeError(item.error, t.sendFailed, language)}</span>
        <Button size="sm" variant="secondary" onClick={() => void send(item)}>{t.retry}</Button>
        <Button size="sm" variant="ghost" icon={<IconPencil size={14} aria-hidden="true" />} onClick={() => editFailed(item)}>{t.edit}</Button>
        <Button size="sm" variant="ghost" shape="square" aria-label={t.discardMessage} onClick={() => drafts.removeFailedSend(threadId, item.requestId)}><IconTrash size={14} aria-hidden="true" /></Button>
      </div> : <p className="chat-message-meta" role="status">{item.status === "sending" ? <><Loader size={12} /> {t.sending}</> : t.sent}</p>}
    </article>;
  })}</>;
}
