import { Fragment, memo, useId, useMemo } from "react";
import { Loader } from "@cloudflare/kumo/components/loader";
import { cn } from "@cloudflare/kumo/utils";
import { Sidebar } from "@cloudflare/kumo/components/sidebar";
import { IconBrandTelegram, IconClock } from "@tabler/icons-react";
import type { ChatThread } from "../../chat-types.js";
import { useUiLanguage } from "../i18n.js";
import { chatFormat, useChatStrings } from "./strings.js";
import { groupLabel, groupThreads, threadPreviewParts } from "./thread-groups.js";

export const ThreadPreview = memo(function ThreadPreview({ text, fallback }: { text?: string; fallback?: string }) {
  const parts = threadPreviewParts(text);
  if (!parts.length) return fallback;
  return parts.map(({ text, bold, italic, code }, index) => {
    const content = code ? <code>{text}</code> : text;
    const styled = italic ? <em>{content}</em> : content;
    return bold ? <strong key={index}>{styled}</strong> : <Fragment key={index}>{styled}</Fragment>;
  });
});

export const isWorking = (thread: ChatThread) => thread.activity !== null && thread.activity.state !== "interrupted";
/** Read state is tracked only for chats that started on the web; Telegram keeps its own. */
export const isUnread = (thread: ChatThread) => thread.origin === "web" && thread.unread;

/** Only chats that started in Telegram carry a source mark; web chats need none. */
function ThreadOrigin({ thread }: { thread: ChatThread }) {
  const t = useChatStrings();
  if (thread.origin !== "telegram") return null;
  return <span className="chat-thread-origin" title={t.startedIn(thread.origin)} aria-hidden="true"><IconBrandTelegram size={15} /></span>;
}

/** The blue dot means the chat has messages you have not seen yet. */
export function ThreadDate({ thread, format, now }: { thread: ChatThread; format: ReturnType<typeof chatFormat>; now: number }) {
  const t = useChatStrings();
  return <span className="chat-thread-meta">
    {isUnread(thread) && <span className="chat-unread-dot" title={t.unread} aria-hidden="true" />}
    {isWorking(thread) ? <span className="chat-thread-working" title={t.working}><Loader size={12} /></span>
      : <time className="chat-thread-time" dateTime={new Date(thread.lastActivity).toISOString()} title={format.full(thread.lastActivity)}>{format.listDate(thread.lastActivity, now)}</time>}
  </span>;
}

export function ThreadList({ threads, activeId, scheduled, onSelect }: {
  threads: ChatThread[]; activeId: string | null; scheduled?: ReadonlySet<string>; onSelect: (thread: ChatThread) => void;
}) {
  const t = useChatStrings();
  const language = useUiLanguage();
  const format = useMemo(() => chatFormat(language), [language]);
  const id = useId();
  const now = Date.now();
  return groupThreads(threads, now).map(group => {
    const labelId = `${id}-${group.key}`;
    return <Sidebar.Group key={group.key} className="chat-thread-group">
      <Sidebar.GroupLabel id={labelId} className="chat-thread-group-label">{groupLabel(group.group, t, format, now)}</Sidebar.GroupLabel>
      <ul className="chat-thread-list" aria-labelledby={labelId}>
        {group.threads.map(thread => {
          const active = thread.id === activeId;
          const timed = scheduled?.has(thread.id) ?? false;
          return <li key={thread.id}>
            <button type="button" className={cn("chat-thread", active && "is-active", isUnread(thread) && "is-unread")} aria-current={active ? "page" : undefined} onClick={() => onSelect(thread)}>
              <span className="chat-thread-line">
                <ThreadOrigin thread={thread} />
                <span className="chat-thread-title">{thread.title}</span>
                {timed && <span className="chat-thread-scheduled" title={t.scheduled} aria-hidden="true"><IconClock size={14} /></span>}
                <ThreadDate thread={thread} format={format} now={now} />
              </span>
              <span className="chat-thread-preview" aria-hidden="true"><ThreadPreview text={thread.preview} fallback={thread.lastMessageId ? t.attachment : t.searchPreviewNoMessages} /></span>
              <span className="sr-only">{t.threadExtras({ origin: thread.origin, fork: thread.parentThreadId !== null, archived: thread.archived, working: isWorking(thread), unread: isUnread(thread), scheduled: timed })}</span>
            </button>
          </li>;
        })}
      </ul>
    </Sidebar.Group>;
  });
}
