import { memo, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Tooltip } from "@cloudflare/kumo/components/tooltip";
import { IconCheck, IconCopy, IconGitFork } from "@tabler/icons-react";
import { resolveOpenUiLanguage } from "../../../openui/language.js";
import { attachmentKind } from "../../media.js";
import type { WebAttachment } from "../../types.js";
import type { ChatHistory } from "../../chat-types.js";
import type { AttachmentSource, LoadedAttachment } from "../attachments.js";
import { FileAttachment } from "../file-attachment.js";
import { useUiLanguage, type UiLanguage } from "../i18n.js";
import { copyText } from "../lib/clipboard.js";
import { GenerativeResponse } from "../openui-response.js";
import { RichText } from "../rich-text.js";
import { ResponseChain } from "../tool-details.js";
import type { ChatMessage } from "./api.js";
import { CompactionStatus } from "./compaction-status.js";
import { chatFormat, useChatStrings } from "./strings.js";

export interface TranscriptFiles {
  files: Map<string, LoadedAttachment>;
  imageSource: { threadId: string; source: AttachmentSource };
  autoLoad: (file: WebAttachment) => void;
  load: (file: WebAttachment, sandbox: boolean) => void;
}

/**
 * The stored messages of a conversation with day separators and fork boundaries, as the chat shows them.
 * Without `onFork` and `onAction` the transcript is read-only: no fork button, and generated actions are disabled.
 */
export function TranscriptMessages({ history, threadId, files, onFork, onAction, after }: {
  history: Pick<ChatHistory, "messages" | "chain" | "thread" | "maxFileBytes" | "autoLoadMaxBytes">;
  threadId: string;
  files: TranscriptFiles;
  onFork?: (message: ChatMessage) => void;
  onAction?: (text: string) => void;
  /** Extra content shown under a message, such as usage details. */
  after?: (message: ChatMessage) => ReactNode;
}) {
  const t = useChatStrings();
  const language = useUiLanguage();
  const format = useMemo(() => chatFormat(language), [language]);
  const web = history.thread.origin === "web";
  return history.messages.map((message, index) => {
    const previous = history.messages[index - 1];
    const newDay = !previous || new Date(previous.createdAt).toDateString() !== new Date(message.createdAt).toDateString();
    const boundary = message.threadId !== previous?.threadId && (message.threadId !== threadId || index > 0);
    return <div key={message.id} className="chat-turn">
      {newDay && (index > 0 || new Date(message.createdAt).toDateString() !== new Date().toDateString()) && <div className="chat-day" role="separator"><span>{format.day(message.createdAt)}</span></div>}
      {boundary && <div className="chat-boundary">{message.threadId === threadId ? t.continuedInFork : t.fromChat(history.chain.find(item => item.id === message.threadId)?.title ?? t.originalChat)}</div>}
      <MessageView message={message} web={web} files={files.files} maxBytes={history.maxFileBytes} autoLoadMaxBytes={history.autoLoadMaxBytes} autoLoad={files.autoLoad} language={language}
        imageSource={files.imageSource} load={files.load} onFork={onFork} onAction={onAction} />
      {after?.(message)}
    </div>;
  });
}

/** Messages re-render only when their own data, files, or language change. */
export const MessageView = memo(function MessageView({ message, web, files, maxBytes, autoLoadMaxBytes, autoLoad, language, imageSource, load, onFork, onAction }: {
  message: ChatMessage; web: boolean; files: Map<string, LoadedAttachment>; maxBytes: number; autoLoadMaxBytes: number; autoLoad: (file: WebAttachment) => void; language: UiLanguage;
  imageSource: { threadId: string; source: AttachmentSource };
  load: (file: WebAttachment, sandbox: boolean) => void; onFork?: (message: ChatMessage) => void; onAction?: (text: string) => void;
}) {
  const t = useChatStrings();
  const format = useMemo(() => chatFormat(language), [language]);
  const [renderedImages, setRenderedImages] = useState<{ source: ChatMessage["openui"]; ids: ReadonlySet<string> }>({ source: undefined, ids: new Set() });
  const messageImageSource = useMemo(() => ({ ...imageSource, fileNames: new Map(message.attachments.map(file => [file.id, file.name])) }), [imageSource, message.attachments]);
  const imagesRendered = useCallback((ids: ReadonlySet<string>) => setRenderedImages({ source: message.openui, ids }), [message.openui]);
  if (message.role === "system") return message.action
    ? <CompactionStatus action={message.action} messageId={message.id} language={language} />
    : <div className="chat-system" role="note" data-message-id={message.id}><RichText text={message.text} /></div>;
  const assistant = message.role === "assistant";
  const openui = assistant && web && message.openui ? message.openui : null;
  // Tool-only records (for example a cancelled run) have nothing to copy or fork from.
  const hasContent = Boolean(message.text || message.attachments.length || openui);
  // Generated components speak the answer's language; the surrounding app keeps the reader's locale.
  const answerLanguage = message.openuiLanguage ?? resolveOpenUiLanguage(message.text);
  // An image the generated view actually mounted already has its own preview and save action there.
  const represented = openui && renderedImages.source === openui ? renderedImages.ids : null;
  const attachments = represented ? message.attachments.filter(file => !(attachmentKind(file) === "image" && represented.has(file.id))) : message.attachments;
  const stopped = assistant && !hasContent && Boolean(message.toolActivity?.calls.some(call => call.status === "cancelled"));
  return <article className="chat-message" data-role={message.role} data-message-id={message.id}>
    {assistant && <ResponseChain activity={message.toolActivity} thinking={message.toolActivity ? null : message.thinking} language={language}
      durationMs={message.durationMs ?? null} stopped={stopped} />}
    {message.text && <div className={assistant ? "chat-prose" : "chat-bubble"}><RichText text={message.text} /></div>}
    {openui && <div className="chat-openui"><GenerativeResponse source={openui} onAction={onAction} language={answerLanguage} imageSource={messageImageSource} onImagesRendered={imagesRendered} /></div>}
    {attachments.length > 0 && <div className="chat-attachments">{attachments.map(file => <FileAttachment chat key={file.id} file={file} messageText={message.text} messageAttachments={message.attachments}
      state={files.get(file.id)} maxBytes={maxBytes}
      autoLoad={attachmentKind(file) === "image" && file.size !== null && file.size <= autoLoadMaxBytes ? autoLoad : undefined} load={(allowSandbox = false) => load(file, allowSandbox)} />)}</div>}
    {message.telegramSyncFailed && <p className="chat-message-meta" role="note">{t.syncFailed}</p>}
    {hasContent && <footer className="chat-message-actions" role="group" aria-label={assistant ? t.responseActions : t.messageActions}>
      <time className="chat-message-time" dateTime={new Date(message.createdAt).toISOString()} title={format.full(message.createdAt)}>{format.time(message.createdAt)}</time>
      {message.text && <CopyButton text={message.text} />}
      {onFork && <Tooltip content={t.forkFromHere} render={<Button variant="ghost" size="sm" className="chat-action-button" aria-label={t.forkFromHere} onClick={() => onFork(message)}><IconGitFork size={16} aria-hidden="true" />{t.fork}</Button>} />}
    </footer>}
  </article>;
});

function CopyButton({ text }: { text: string }) {
  const t = useChatStrings();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1_600);
    return () => clearTimeout(timer);
  }, [copied]);
  const label = copied ? t.copied : t.copy;
  return <Tooltip content={label} render={<Button variant="ghost" size="sm" className="chat-action-button" aria-label={label}
    onClick={() => void copyText(text).then(done => setCopied(done))}>{copied ? <IconCheck size={16} aria-hidden="true" /> : <IconCopy size={16} aria-hidden="true" />}{label}</Button>} />;
}
