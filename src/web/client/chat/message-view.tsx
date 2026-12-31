import { memo, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Tooltip } from "@cloudflare/kumo/components/tooltip";
import { IconBrandMinecraft, IconLock, IconCalendarClock, IconChevronDown, IconGitFork, IconPaperclip } from "@tabler/icons-react";
import { isQuestionReceipt } from "../../../application/question.js";
import { resolveOpenUiLanguage } from "../../../openui/language.js";
import { attachmentKind } from "../../media.js";
import type { WebAttachment } from "../../types.js";
import type { ChatHistory } from "../../chat-types.js";
import { AttachmentLoader, type AttachmentAction, type AttachmentSource, type LoadedAttachment } from "../attachments.js";
import { FileAttachment, FileThumbnail } from "../file-attachment.js";
import { PhotoGallery } from "../components/ui/panorama.js";
import { fileSize, useUiLanguage, type UiLanguage } from "../i18n.js";
import { CopyButton } from "../components/ui/copy-button.js";
import { GenerativeResponse } from "../openui-response.js";
import { RichText } from "../rich-text.js";
import { ToolImageSource } from "../tool-images.js";
import { LiveDraft } from "./live-draft.js";
import { ResponseChain, type LiveChainState } from "../tool-details.js";
import type { ChatMessage } from "./api.js";
import type { Reply } from "./drafts.js";
import { BrowserPreview } from "./browser-preview.js";
import { QuestionCard } from "./question-card.js";
import { CompactionStatus } from "./compaction-status.js";
import { chatFormat, useChatStrings } from "./strings.js";

interface TranscriptFiles {
  files: Map<string, LoadedAttachment>;
  imageSource: { threadId: string; source: AttachmentSource };
  autoLoad: (file: WebAttachment) => void;
  load: (file: WebAttachment, action: AttachmentAction) => void;
}

const groupedUploads = (message: ChatMessage) => message.role === "user" && message.attachments.length > 1;

function loadsWhenVisible(message: ChatMessage, file: WebAttachment) {
  if (groupedUploads(message)) return true;
  const kind = attachmentKind(file);
  return kind === "image" || kind === "video" || kind === "audio";
}

export type TranscriptHistory = Pick<ChatHistory, "messages" | "chain" | "newerCursor" | "draft" | "maxFileBytes" | "autoLoadMaxBytes"> & {
  thread: Pick<ChatHistory["thread"], "device" | "archived">;
};

interface MessagesProps {
  history: TranscriptHistory;
  threadId: string;
  files: TranscriptFiles;
  groupedActivity: boolean;
  onFork?: (message: ChatMessage) => void;
  onAction?: (text: string, reply?: Reply) => void;
  sending?: boolean;
  /** Extra content shown under a message, such as usage details. */
  after?: (message: ChatMessage) => ReactNode;
}

/** Both readers share the rendering logic, but each owns its file subscriptions and permissions. */
export function TranscriptBody({ history, threadId, source, live, children, cloudActivity = false, ...actions }: Omit<MessagesProps, "files" | "groupedActivity"> & {
  cloudActivity?: boolean;
  source: AttachmentSource;
  live: LiveChainState | null;
  children?: ReactNode;
}) {
  const [files, setFiles] = useState(() => new Map<string, LoadedAttachment>());
  const loader = useMemo(() => new AttachmentLoader(threadId, setFiles, source), [threadId, source]);
  useEffect(() => () => loader.dispose(), [loader]);
  const imageSource = useMemo(() => ({ threadId, source: { ...source, cache: loader.cache } }), [threadId, source, loader]);
  const autoLoad = useCallback((file: WebAttachment) => loader.load(file, "auto"), [loader]);
  const load = useCallback((file: WebAttachment, action: AttachmentAction) => {
    if (action === "save") loader.save(file);
    else loader.load(file, "download", true, action === "sandbox");
  }, [loader]);
  const resources = useMemo(() => ({ files, imageSource, autoLoad, load }), [files, imageSource, autoLoad, load]);
  const { messages, autoLoadMaxBytes } = history;
  const groupedActivity = Boolean(history.thread.device) || cloudActivity;
  useEffect(() => {
    for (const message of messages) for (const file of message.attachments) {
      if (loadsWhenVisible(message, file)) loader.observe(file);
      else if (autoLoadMaxBytes > 0 && file.size !== null && file.size <= autoLoadMaxBytes) autoLoad(file);
    }
  }, [messages, autoLoadMaxBytes, loader, autoLoad]);

  return <ToolImageSource.Provider value={imageSource}>
    <TranscriptMessages history={history} threadId={threadId} files={resources} groupedActivity={groupedActivity} {...actions} />
    {children}
    <LiveDraft draft={history.draft} live={live} grouped={groupedActivity} />
  </ToolImageSource.Provider>;
}

/** Typing in the composer should not walk the whole conversation. */
const TranscriptMessages = memo(function TranscriptMessages({ history, threadId, files, onFork, onAction, after, sending, groupedActivity }: MessagesProps) {
  const t = useChatStrings();
  const language = useUiLanguage();
  const format = useMemo(() => chatFormat(language), [language]);
  const today = new Date().toDateString();
  const lastChat = history.messages.findLastIndex(message => message.role !== "system");
  const lastInput = history.messages.findLastIndex(message => message.role === "user" || Boolean(message.questionItems || message.questionOptions));
  return history.messages.map((message, index) => {
    const previous = history.messages[index - 1];
    // Older conversations can have a separate delivery receipt under the
    // form. Keep its message ID for read tracking, but leave the card last.
    if (onAction && previous?.questionAsync && previous.threadId === threadId && message.role === "assistant" &&
        !message.attachments.length && !message.browserOrigin && !message.openui && !message.questionItems && isQuestionReceipt(message.text)) {
      return <span key={message.id} data-message-id={message.id} />;
    }
    const current = message.threadId === threadId && history.newerCursor === null;
    const answerable = message.browserOrigin ? !history.thread.archived && index === lastChat
      : index === (message.questionAsync ? lastInput : history.messages.length - 1);
    const newDay = !previous || new Date(previous.createdAt).toDateString() !== new Date(message.createdAt).toDateString();
    const boundary = message.threadId !== previous?.threadId && (message.threadId !== threadId || index > 0);
    return <div key={message.id} className="chat-turn">
      {newDay && (index > 0 || new Date(message.createdAt).toDateString() !== today) && <div className="chat-day" role="separator"><span>{format.day(message.createdAt)}</span></div>}
      {boundary && <div className="chat-boundary">{message.threadId === threadId ? t.continuedInFork : t.fromChat(history.chain.find(item => item.id === message.threadId)?.title ?? t.originalChat)}</div>}
      <MessageView groupedActivity={groupedActivity} message={message} format={format} files={message.attachments.length ? files.files : undefined} maxBytes={history.maxFileBytes} autoLoadMaxBytes={history.autoLoadMaxBytes} autoLoad={files.autoLoad} language={language}
        imageSource={files.imageSource} load={files.load} onFork={message.canFork ? onFork : undefined} onAction={onAction}
        sending={sending} answerable={current && answerable} />
      {after?.(message)}
    </div>;
  });
});

/** Messages re-render only when their own data, files, or language change. */
const MessageView = memo(function MessageView({ message, groupedActivity, format, files, maxBytes, autoLoadMaxBytes, autoLoad, language, imageSource, load, onFork, onAction, answerable, sending }: {
  answerable: boolean; sending?: boolean; groupedActivity: boolean;
  message: ChatMessage; format: ReturnType<typeof chatFormat>; files?: Map<string, LoadedAttachment>; maxBytes: number; autoLoadMaxBytes: number; autoLoad: (file: WebAttachment) => void; language: UiLanguage;
  imageSource: { threadId: string; source: AttachmentSource };
  load: TranscriptFiles["load"]; onFork?: (message: ChatMessage) => void; onAction?: (text: string, reply?: Reply) => void;
}) {
  const t = useChatStrings();
  const [uploadsOpen, setUploadsOpen] = useState(false);
  const [renderedImages, setRenderedImages] = useState<{ source: ChatMessage["openui"]; ids: ReadonlySet<string> }>();
  const messageImageSource = useMemo(() => message.openui
    ? { ...imageSource, fileNames: new Map(message.attachments.map(file => [file.id, file.name])) }
    : undefined, [imageSource, message.attachments, message.openui]);
  const imagesRendered = useCallback((ids: ReadonlySet<string>) => setRenderedImages({ source: message.openui, ids }), [message.openui]);
  if (message.role === "system") return message.action
    ? <CompactionStatus action={message.action} messageId={message.id} language={language} />
    : <div className="chat-system" role="note" data-message-id={message.id}><RichText text={message.text} /></div>;
  const assistant = message.role === "assistant";
  const questions = assistant && answerable && onAction && (message.questionItems ??
    (message.questionOptions?.length && [{ title: message.text, choices: message.questionOptions.map(label => ({ label })) }]));
  const openui = assistant && message.openui ? message.openui : null;
  // Tool-only records (for example a cancelled run) have nothing to copy or fork from.
  const hasContent = Boolean(message.text || message.attachments.length || openui);
  // Generated components speak the answer's language; the surrounding app keeps the reader's locale.
  const answerLanguage = openui ? message.openuiLanguage ?? resolveOpenUiLanguage(message.text) : undefined;
  // An image the generated view actually mounted already has its own preview and save action there.
  const represented = openui && renderedImages?.source === openui ? renderedImages.ids : null;
  const attachments = represented ? message.attachments.filter(file => !(attachmentKind(file) === "image" && represented.has(file.id))) : message.attachments;
  const photos = attachments.filter(file => attachmentKind(file) === "image");
  const grouped = groupedUploads(message);
  const totalBytes = grouped && attachments.every(file => file.size !== null) ? attachments.reduce((sum, file) => sum + file.size!, 0) : null;
  const visibleLoader = (file: WebAttachment) => loadsWhenVisible(message, file) && autoLoadMaxBytes > 0 && file.size !== null && file.size <= autoLoadMaxBytes ? autoLoad : undefined;
  const renderFile = (file: WebAttachment, photoPosition?: string) => <FileAttachment chat key={file.id} file={file} photoPosition={photoPosition} messageText={message.text} messageAttachments={message.attachments}
    state={files?.get(file.id)} maxBytes={maxBytes} autoLoad={visibleLoader(file)} load={action => load(file, action)} />;
  const stopped = assistant && !hasContent && Boolean(message.toolActivity?.calls.some(call => call.status === "cancelled"));
  const browser = assistant && message.browserOrigin && answerable && onAction && !sending &&
    <BrowserPreview threadId={message.threadId} messageId={message.id} origin={message.browserOrigin}
      signIn={message.browserSignIn} hasThumbnail={message.browserThumbnail} send={text => onAction(text, { browserMessageId: message.id })} />;
  return <article className="chat-message" data-role={message.role} data-message-id={message.id}>
    {assistant && !questions && <ResponseChain grouped={groupedActivity} activity={message.toolActivity} thinking={message.toolActivity ? null : message.thinking} language={language}
      durationMs={message.durationMs ?? null} stopped={stopped} />}
    {message.browserSignIn && browser}
    {questions && onAction ? <div hidden={sending}>
      <QuestionCard questionKey={`${message.threadId}:${message.id}`} items={questions} progress={message.questionProgress}
        send={(text, values) => onAction(text, { questionId: message.questionId, questionAnswers: message.questionId ? values : undefined })} />
    </div>
      : assistant && message.questionItems && message.questionItems.length > 1 && onAction
        ? <details className="chat-question-history"><summary>{message.questionItems[0].title} (+{message.questionItems.length - 1})</summary>
          <RichText text={message.text} /></details>
      : message.scheduled ? <details className="chat-scheduled-message">
          <summary>
            <IconCalendarClock size={17} aria-hidden="true" />
            <span><small>{t.scheduled} · <time dateTime={new Date(message.scheduled.time).toISOString()}>{format.when(message.scheduled.time)}</time></small>
              <bdi>{message.scheduled.title}</bdi></span>
            <IconChevronDown size={15} aria-hidden="true" />
          </summary>
          <div className="chat-plain">{message.text}</div>
        </details>
      : message.minecraftSender && message.role === "user" ? <div className="chat-bubble">
          <div className="mc-origin">
            <IconBrandMinecraft size={15} aria-hidden="true" />
            <strong>{message.minecraftSender.name}</strong>
            <span>Minecraft</span>
            {message.minecraftSender.private && <IconLock size={13} aria-label={t.privateMessage} />}
          </div>
          <div className="chat-plain" dir="auto">{message.text}</div>
        </div>
      : message.text && <div className={assistant ? "chat-prose" : "chat-bubble"}><RichText text={message.text} /></div>}
    {!message.browserSignIn && browser}
    {openui && <div className="chat-openui"><GenerativeResponse source={openui} onAction={onAction} language={answerLanguage} imageSource={messageImageSource} onImagesRendered={imagesRendered} /></div>}
    {grouped && <button type="button" className="chat-upload-toggle" aria-expanded={uploadsOpen} onClick={() => setUploadsOpen(open => !open)}>
      <IconPaperclip size={17} aria-hidden="true" />{t.fileCount(attachments.length)}
      {totalBytes !== null && <span>{fileSize(language, totalBytes)}</span>}
      <IconChevronDown size={16} aria-hidden="true" />
    </button>}
    {attachments.length > 0 && (!grouped || uploadsOpen) && <div className="chat-attachments">{attachments.map(file => {
      if (photos.length < 2 || attachmentKind(file) !== "image") return renderFile(file);
      if (file !== photos[0]) return null;
      return <PhotoGallery key="photos" thumbnails language={language} slides={photos.map((photo, i) => ({
        key: photo.id, title: photo.caption || photo.name, panel: renderFile(photo, `${i + 1} / ${photos.length}`),
        tab: <FileThumbnail file={photo} state={files?.get(photo.id)} autoLoad={visibleLoader(photo)} />,
      }))} />;
    })}</div>}
    {message.telegramSyncFailed && <p className="chat-message-meta" role="note">{t.syncFailed}</p>}
    {hasContent && !questions && <footer className="chat-message-actions" role="group" aria-label={assistant ? t.responseActions : t.messageActions}>
      {message.scheduledReply && <span className="chat-message-meta"><IconCalendarClock size={15} aria-hidden="true" />{t.scheduled}</span>}
      <time className="chat-message-time" dateTime={new Date(message.createdAt).toISOString()} title={format.full(message.createdAt)}>{format.time(message.createdAt)}</time>
      {message.text && <CopyButton variant="message" text={message.text} />}
      {onFork && <Tooltip content={t.forkFromHere} render={<Button variant="ghost" size="sm" className="chat-action-button" aria-label={t.forkFromHere} onClick={() => onFork(message)}><IconGitFork size={16} aria-hidden="true" />{t.fork}</Button>} />}
    </footer>}
  </article>;
});
