import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { SkeletonLine } from "@cloudflare/kumo/components/loader";
import type { ChatHistory } from "../../chat-types.js";
import type { WebMessage, WebThreadActivity } from "../../types.js";
import { routeChunk, useRoute } from "../route-chunk.js";
import type { LiveChainState } from "../tool-details.js";
import type { TranscriptBody } from "./message-view.js";
import { useChatStrings } from "./strings.js";

// Rich message rendering, syntax highlighting and OpenUI are needed only inside a conversation.
const transcript = routeChunk(() => import("./message-view.js").then(module => module.TranscriptBody));

export function TranscriptSkeleton() {
  const t = useChatStrings();
  return <div className="chat-transcript-skeleton" role="status" aria-label={t.loadingMessages}>
    {[70, 45, 85].map(width => <SkeletonLine key={width} minWidth={width - 20} maxWidth={width} />)}
  </div>;
}

type TranscriptProps = Omit<ComponentProps<typeof TranscriptBody>, "history"> & {
  history: ChatHistory | null;
  onRendered?: () => void;
};

export function TranscriptContent({ history, onRendered, ...props }: TranscriptProps) {
  const t = useChatStrings();
  const [state, retry] = useRoute(transcript);
  // The history and renderer load concurrently. A read receipt needs both to be on screen.
  useEffect(() => { if (history && state.kind === "ready") onRendered?.(); }, [history, state.kind, onRendered]);
  if (!history) return props.children;
  if (state.kind === "loading") return <><TranscriptSkeleton />{props.children}</>;
  if (state.kind === "failed") return <>
    <div className="chat-empty-state" role="alert">
      <p>{t.chatLoadFailed}</p><Button variant="secondary" onClick={retry}>{t.retry}</Button>
    </div>
    {props.children}
  </>;
  const Body = state.component;
  return <Body {...props} history={history} />;
}

/** A 304 response reuses message objects. Keep the array too when the page hasn't changed. */
export function mergeMessages(previous: WebMessage[] = [], received: WebMessage[]): WebMessage[] {
  const offset = previous.length - received.length;
  if (offset >= 0 && received.every((message, index) => message === previous[offset + index])) return previous;
  const byId = new Map(previous.map(message => [message.id, message]));
  for (const message of received) byId.set(message.id, message);
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

/** Until the server reports a start time, count from the first sign of a running reply. */
export function useLiveChain(activity: WebThreadActivity | null, sentAt: number | null = null): LiveChainState | null {
  const firstSeen = useRef<number | null>(null);
  if (!activity || activity.state === "queued") firstSeen.current = null;
  else firstSeen.current ??= Date.now();
  if (!activity) return sentAt === null ? null : { state: "generating", queuedTurns: 0, startedAt: sentAt };
  return { ...activity, startedAt: activity.startedAt ?? firstSeen.current ?? sentAt ?? Date.now() };
}

const followDistance = 80;
const jumpDistance = 240;
const remaining = (node: HTMLElement) => node.scrollHeight - node.scrollTop - node.clientHeight;
export const nearLatest = (node: HTMLElement) => remaining(node) <= followDistance;

/** Both readers follow new content until the user scrolls away. A prepend preserves the reading position. */
export function useTranscriptScroll(history: ChatHistory | null, pending?: readonly unknown[]) {
  const viewport = useRef<HTMLDivElement>(null);
  const anchor = useRef<number | null>(null);
  const following = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const capturePosition = useCallback(() => {
    const node = viewport.current;
    if (node) anchor.current = node.scrollHeight - node.scrollTop;
  }, []);
  const measure = () => {
    const node = viewport.current;
    if (!node) return;
    following.current = nearLatest(node);
    setShowJump(remaining(node) > jumpDistance);
  };
  const toBottom = () => {
    following.current = true;
    const node = viewport.current;
    if (node) node.scrollTop = node.scrollHeight;
    setShowJump(false);
  };
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node) return;
    if (anchor.current !== null) {
      node.scrollTop = node.scrollHeight - anchor.current;
      anchor.current = null;
      measure();
    } else if (following.current) node.scrollTop = node.scrollHeight;
  }, [history, pending]);

  const ready = Boolean(history);
  useEffect(() => {
    const node = viewport.current;
    const content = node?.firstElementChild;
    if (!node || !content) return;
    const observer = new ResizeObserver(() => {
      if (following.current) node.scrollTop = node.scrollHeight;
      else setShowJump(remaining(node) > jumpDistance);
    });
    // The composer and the browser keyboard resize the viewport independently of the messages.
    observer.observe(node);
    observer.observe(content);
    return () => observer.disconnect();
  }, [ready]);

  return { viewport, capturePosition, following, showJump, measure, toBottom };
}
