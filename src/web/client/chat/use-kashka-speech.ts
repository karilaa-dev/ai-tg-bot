import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { ToyHistory } from "../../chat-types.js";
import { kashkaApi } from "./api.js";

interface Playback {
  context: AudioContext;
  controller: AbortController;
  ready?: { reply: ToyHistory; audio: AudioBuffer };
}

// The sidebar and composer share the phase. Keep the unlocked audio context through
// playback so queued follow-ups can use it without another user gesture.
export function useKashkaSpeech(userId: number, route?: { threadId?: string; saved?: ToyHistory }) {
  const key = `toybox:kashka:speech:${userId}`;
  const [enabled, setEnabled] = useState(() => {
    try { return localStorage.getItem(key) !== "off"; } catch { return true; }
  });
  const [phase, setPhase] = useState<"idle" | "sending" | "preparing" | "playing">("idle");
  const [failed, setFailed] = useState<ToyHistory>();
  const playback = useRef<Playback | null>(null);
  const stop = useCallback(() => {
    const player = playback.current;
    setPhase(phase => phase === "playing" ? "idle" : phase);
    if (!player) return;
    playback.current = null;
    player.controller.abort();
    void player.context.close().catch(() => {});
  }, []);

  const unlock = () => {
    if (playback.current) {
      void playback.current.context.resume().catch(() => {});
      return;
    }
    try {
      const context = new AudioContext();
      playback.current = { context, controller: new AbortController() };
      void context.resume().catch(() => {});
    } catch { /* Text remains available on browsers without Web Audio. */ }
  };
  const toggle = () => {
    if (enabled) stop();
    else if (phase === "sending") unlock();
    setFailed(undefined);
    setEnabled(!enabled);
    try { localStorage.setItem(key, enabled ? "off" : "on"); } catch { /* Keep the in-memory preference. */ }
  };

  useLayoutEffect(() => {
    window.addEventListener("pagehide", stop);
    return () => { window.removeEventListener("pagehide", stop); stop(); };
  }, [stop]);

  // Start only the newly decoded reply, in the same render that reveals its text.
  useLayoutEffect(() => {
    const player = playback.current;
    const ready = player?.ready;
    if (!player || !ready || ready.reply !== route?.saved) {
      stop();
      setPhase("idle");
      return;
    }
    player.ready = undefined;
    try {
      if (player.context.state !== "running") throw new Error("Playback unavailable");
      const source = player.context.createBufferSource();
      source.buffer = ready.audio;
      source.connect(player.context.destination);
      // Reuse the unlocked context for queued turns that start without a new gesture.
      source.onended = () => { if (playback.current === player) setPhase("idle"); };
      setPhase("playing");
      source.start();
    } catch {
      setPhase("idle");
      setFailed(ready.reply);
      stop();
    }
  }, [route, stop]);

  const send = async (input: { text: string; revision: number; requestId: string }, signal: AbortSignal, onStored: (history: ToyHistory) => void) => {
    if (enabled) unlock();
    setFailed(undefined);
    setPhase("sending");
    try {
      const reply = await kashkaApi.send({ ...input, threadId: route?.threadId }, signal);
      if (signal.aborted) return reply;
      onStored(reply);
      // A recovered request may already have later replies from another tab.
      if (reply.revision !== input.revision + 1 || reply.messages.at(-2)?.requestId !== input.requestId) return reply;
      const player = playback.current;
      if (!player) {
        if (enabled) setFailed(reply);
        return reply;
      }
      setPhase("preparing");
      try {
        const audio = await kashkaApi.speech(reply.id, reply.revision, player.controller.signal);
        if (playback.current === player) {
          const buffer = await player.context.decodeAudioData(audio);
          player.ready = { reply, audio: buffer };
        }
      } catch {
        if (!player.controller.signal.aborted) setFailed(reply);
      }
      return reply;
    } finally {
      if (!signal.aborted && !playback.current?.ready) {
        stop();
        setPhase("idle");
      }
    }
  };
  return { enabled, toggle, unlock, stop, send, phase, failed: enabled && !!failed && failed === route?.saved };
}
