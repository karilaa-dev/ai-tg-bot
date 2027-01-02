import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { IconArrowDown, IconEye } from "@tabler/icons-react";
import type { Activity, Snapshot } from "../../../minecraft/types.js";
import type { WebMessage } from "../../types.js";
import { chatJson, getChatAttachmentSource } from "./api.js";
import { Composer } from "./composer.js";
import { emptyDraft, type Draft, type DraftStore } from "./drafts.js";
import type { TranscriptHistory } from "./message-view.js";
import { questionHistory, useActivityScrollback } from "./minecraft-history.js";
import type { Action } from "./minecraft-settings.js";
import { useMinecraftStrings } from "./minecraft-strings.js";
import { QuestionCard } from "./question-card.js";
import { PendingMessages, sendDraft, usePendingSends } from "./send.js";
import { useChatStrings } from "./strings.js";
import { TranscriptContent, useLiveChain, useTranscriptScroll } from "./transcript.js";
import { PlayerIcon } from "./toybox.js";

const endpoint = "/api/chat/toybox/minecraft";
const empty: Activity[] = [];
function message(item: Activity, threadId: string): WebMessage {
  const { id, text, role, at, durationMs, toolActivity, action, openui, openuiLanguage } = item;
  return {
    id, threadId, role: role ?? (item.kind === "owner" ? "user" : "assistant"), createdAt: at,
    text, scheduled: item.scheduled,
    minecraftSender: item.kind === "owner" && item.actor && (item.channel === "whisper" || item.channel === "public")
      ? { name: item.actor, private: item.channel === "whisper" } : undefined,
    attachments: (item.files ?? []).map(file => ({ ...file, mimeType: file.mimeType ?? null, caption: null })),
    durationMs, toolActivity, action, thinking: null, openui, openuiLanguage,
  };
}

function deliver({ requestId, text, files }: Draft & { requestId: string }) {
  const form = new FormData();
  form.set("text", text);
  form.set("requestId", requestId);
  for (const file of files) form.append("files", file, file.name);
  return chatJson<{ messageId: number }>(endpoint + "/messages", files.length
    ? { method: "POST", body: form }
    : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId, text }) });
}

export function MinecraftChat({ snap, drafts, maxFileBytes, terra, action, refresh, fail }: {
  snap: Snapshot; drafts: DraftStore; maxFileBytes: number; terra: boolean;
  action: Action; refresh: () => void; fail: () => void;
}) {
  const t = useMinecraftStrings(), common = useChatStrings();
  const thread = snap.thread!.id;
  const threadId = terra ? thread + ":terra" : thread;
  const draftKey = terra ? threadId : "toybox:minecraft";
  const [draft, update] = useState(() => drafts.read(draftKey));
  const setDraft = (value: Draft) => { drafts.write(draftKey, value); update(value); };
  const pending = usePendingSends(drafts, draftKey);
  const [source] = useState(() => ({ ...getChatAttachmentSource(), url: (_: string, id: string) => endpoint + "/files/" + id }));
  const [older, setOlder] = useState<Activity[]>([]);
  const [end, setEnd] = useState(false);
  const [loading, setLoading] = useState(false);
  const latest = terra ? snap.terra ?? empty : snap.messages;
  const reply = terra ? snap.terraLive : snap.live;
  const questions = useMemo(() => terra ? [] : (snap.board?.tasks ?? []).flatMap(task =>
    task.question ? [{ task: task.id, ...task.question }] : []), [terra, snap.board?.tasks]);
  const history = useMemo<TranscriptHistory>(() => {
    const rows = [...older.filter(item => item.id < (latest[0]?.id ?? Infinity)), ...latest];
    if (!terra && snap.compacting) rows.push({
      id: -1, at: snap.compacting.requestedAt, role: "system", text: "", kind: "compact", action: snap.compacting,
    });
    const messages = (terra ? rows : questionHistory(rows, questions)).map(item => message(item, threadId));
    return {
      thread: { archived: false }, messages, chain: [], newerCursor: null, draft: reply?.draft,
      maxFileBytes, autoLoadMaxBytes: snap.autoLoadMaxBytes ?? 0,
    };
  }, [latest, older, threadId, questions, reply, maxFileBytes, snap.autoLoadMaxBytes, terra, snap.compacting]);
  const current = useRef(history);
  current.current = history;
  const { viewport, capturePosition, following, showJump, measure, toBottom } = useTranscriptScroll(history, pending);
  useActivityScrollback(latest, following, loading, setOlder, setEnd);
  const sentAt = pending.find(item => item.status === "sent")?.sentAt;
  const active = !!reply || !terra && (snap.responding ?? snap.busy) && !snap.compacting && !questions.length;
  const live = useLiveChain(active ? { state: "generating", startedAt: reply?.startedAt, queuedTurns: 0 } : null, sentAt);
  const controller = useRef(new AbortController());
  useEffect(() => () => controller.current.abort(), []);
  useEffect(() => {
    if (pending.length && !terra) drafts.reconcileSends(draftKey, new Set(history.messages.map(item => item.id)));
  }, [drafts, draftKey, terra, pending, history.messages]);

  const send = useCallback((input: Draft) => sendDraft(draftKey, drafts, input, {
    deliver,
    follow: () => { following.current = true; },
    current: () => current.current.messages,
    refreshed: () => { if (!controller.current.signal.aborted) refresh(); },
  }), [draftKey, drafts, refresh, following]);
  // A changing onAction would invalidate every memoized message on each keystroke.
  const sendAction = useCallback((text: string) => { void send({ text, files: [], requestId: null }); }, [send]);
  const earlier = async () => {
    const first = older[0] ?? latest[0];
    if (loading || !first) return;
    setLoading(true);
    try {
      const view = terra ? "terra" : "messages";
      const rows = await chatJson<Activity[]>(endpoint + "/history?view=" + view + "&before=" + first.id, { signal: controller.current.signal });
      capturePosition();
      setOlder(previous => [...rows, ...previous]);
      setEnd(rows.length < 80);
    } catch { if (!controller.current.signal.aborted) fail(); }
    finally { setLoading(false); }
  };
  return <>
    {terra && <div className="mc-readonly"><IconEye size={15} />{t.readOnly}</div>}
    <div className="chat-scroller">
      <div className="chat-viewport" ref={viewport} tabIndex={0} onScroll={measure} aria-label={terra ? t.terra : common.messages}>
        <div className="chat-transcript" role="log" aria-label={terra ? t.terra : common.messages}>
          {!end && latest.length === 80 && <div className="chat-older">
            <Button variant="secondary" loading={loading} onClick={earlier}>{common.showEarlier}</Button>
          </div>}
          {!history.messages.length && !active && !pending.length && <div className="chat-empty-state mc-empty">
            {!terra && <PlayerIcon png={snap.profile?.head} />}
            <h2>{terra ? t.terraEmpty : t.greeting}</h2>
            <p className="chat-muted">{terra ? t.terraHint : t.example}</p>
          </div>}
          <TranscriptContent history={history} cloudActivity threadId={threadId} source={source} live={live}
            sending={pending.some(item => item.status !== "failed")}
            onAction={terra ? undefined : sendAction}>
            {!terra && <PendingMessages pending={pending} send={send} threadId={draftKey} drafts={drafts} setDraft={setDraft} />}
            {questions.map(question => <QuestionCard key={question.id} questionKey={question.id} items={question.items}
              send={text => action("answer", { text, id: question.id })} />)}
          </TranscriptContent>
        </div>
      </div>
      {showJump && <Button className="chat-jump" variant="secondary" shape="circle" aria-label={common.jumpToLatest} onClick={toBottom}>
        <IconArrowDown size={16} aria-hidden="true" />
      </Button>}
    </div>
    {!terra && <div className="chat-composer-dock">
      <Composer draft={draft} onDraftChange={setDraft} onSubmit={value => { void send(value); setDraft(emptyDraft); }}
        autoFocus maxFileBytes={maxFileBytes}
        placeholder={active ? common.steeringPlaceholder : t.prompt.replace("{name}", snap.profile!.name)} />
    </div>}
  </>;
}
