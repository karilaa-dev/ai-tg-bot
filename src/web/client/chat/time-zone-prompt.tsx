import { useEffect, useRef, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Notice } from "./notice.js";
import { IconClock } from "@tabler/icons-react";
import { useUiLanguage } from "../i18n.js";
import { usePreferences } from "./preferences.js";
import { useChatStrings } from "./strings.js";
import { deviceZone, useMinute, utc, zoneOffset, zoneTime } from "./time-zones.js";

const dismissedKey = (userId: number) => `chat-zone-prompt-dismissed:${userId}`;
const wasDismissed = (userId: number) => { try { return localStorage.getItem(dismissedKey(userId)) === "1"; } catch { return false; } };
const rememberDismissed = (userId: number) => { try { localStorage.setItem(dismissedKey(userId), "1"); } catch { /* Storage can be disabled. */ } };

type Phase = { kind: "ask" } | { kind: "saving" } | { kind: "failed" } | { kind: "saved"; zone: string } | { kind: "closed" };

/** Asks a user without any time zone to use this device's one. "Not now" is remembered on this device. */
export function TimeZonePrompt({ userId, onChoose }: { userId: number; onChoose: () => void }) {
  const { state, update } = usePreferences();
  const [device] = useState(deviceZone);
  const [phase, setPhase] = useState<Phase>(() => ({ kind: wasDismissed(userId) ? "closed" : "ask" }));
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (phase.kind !== "saved") return;
    const timer = setTimeout(() => setPhase({ kind: "closed" }), 6_000);
    return () => clearTimeout(timer);
  }, [phase]);

  // An offset saved in Telegram counts as set; Settings offers to name it.
  const unset = state.kind === "ready" && state.settings.timeZone === null && state.settings.timezoneOffsetMinutes === null;
  const asking = (phase.kind === "ask" || phase.kind === "failed") && unset;
  if (!device || (!asking && phase.kind !== "saving" && phase.kind !== "saved")) return null;

  const accept = async () => {
    setPhase({ kind: "saving" });
    try {
      await update({ timeZone: device });
      if (mounted.current) setPhase({ kind: "saved", zone: device });
    } catch {
      if (mounted.current) setPhase({ kind: "failed" });
    }
  };
  const close = () => {
    if (phase.kind === "saved") { setPhase({ kind: "closed" }); return; }
    rememberDismissed(userId);
    setPhase({ kind: "closed" });
  };
  return <ZoneCard zone={device} phase={phase} onAccept={() => void accept()} onChoose={onChoose} onClose={close} />;
}

/** The visible card; it owns the clock so nothing ticks while the question is hidden. */
function ZoneCard({ zone, phase, onAccept, onChoose, onClose }: { zone: string; phase: Phase; onAccept: () => void; onChoose: () => void; onClose: () => void }) {
  const t = useChatStrings();
  const language = useUiLanguage();
  const now = useMinute();
  const saving = phase.kind === "saving";
  const saved = phase.kind === "saved" ? phase.zone : null;
  return <Notice title={t.zonePromptTitle} icon={<IconClock size={18} />}
    description={t.zonePromptBody(zoneTime(zone, language, now), zone, utc(zoneOffset(zone, now) ?? 0))}
    confirmation={saved ? t.zoneSet(saved) : undefined} error={phase.kind === "failed" ? t.saveFailed : undefined} busy={saving} onClose={onClose}>
    <Button variant="primary" loading={saving} onClick={onAccept}>{t.useZone(zone)}</Button>
    <Button variant="secondary" disabled={saving} onClick={onChoose}>{t.otherZone}</Button>
  </Notice>;
}
