import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { ToyHistory } from "../../chat-types.js";
import { kashkaApi } from "./api.js";

interface Playback {
  context: AudioContext;
  controller: AbortController;
  ready?: { reply: ToyHistory; audio: AudioBuffer };
}

// Live above the keyed conversation so saving the first reply (and getting a thread ID)
// doesn't tear down the audio context unlocked by the user's send gesture.
export function useKashkaSpeech(userId: number, route?: { threadId?: string; saved?: ToyHistory }) {
  const key = `toybox:kashka:speech:${userId}`;
  const [enabled, setEnabled] = useState(() => {
    try { return localStorage.getItem(key) !== "off"; } catch { return true; }
  });
  const [phase, setPhase] = useState<"idle" | "sending" | "preparing">("idle");
  const [failed, setFailed] = useState<ToyHistory>();
  const playback = useRef<Playback | null>(null);
  const stop = useCallback(() => {
    const player = playback.current;
    if (!player) return;
    playback.current = null;
    player.controller.abort();
    void player.context.close().catch(() => {});
  }, []);

  const unlock = () => {
    try {
      const context = new AudioContext();
      playback.current = { context, controller: new AbortController() };
      void context.resume().catch(() => {});
    } catch { /* Text remains available on browsers without Web Audio. */ }
  };
  const toggle = () => {
    if (enabled) stop();
    else if (phase === "sending") unlock();
    setEnabled(!enabled);
    try { localStorage.setItem(key, enabled ? "off" : "on"); } catch { /* Keep the in-memory preference. */ }
  };

  useLayoutEffect(() => {
    window.addEventListener("pagehide", stop);
    return () => { window.removeEventListener("pagehide", stop); stop(); };
  }, [stop]);

  // Start only the newly decoded reply, in the same render that reveals its text.
  useLayoutEffect(() => {
    setPhase("idle");
    const player = playback.current;
    const ready = player?.ready;
    if (!player || !ready || ready.reply !== route?.saved) { stop(); return; }
    player.ready = undefined;
    try {
      if (player.context.state !== "running") throw new Error("Playback unavailable");
      const source = player.context.createBufferSource();
      source.buffer = ready.audio;
      source.connect(player.context.destination);
      source.onended = () => { if (playback.current === player) stop(); };
      source.start();
    } catch {
      setFailed(ready.reply);
      stop();
    }
  }, [route, stop]);

  const send = async (input: { text: string; revision: number; requestId?: string }, signal: AbortSignal, onStored: () => void) => {
    stop();
    if (enabled) unlock();
    setFailed(undefined);
    setPhase("sending");
    try {
      const reply = await kashkaApi.send({ ...input, threadId: route?.threadId }, signal);
      if (signal.aborted) return reply;
      onStored();
      // A recovered first request may already have later replies from another tab.
      if (reply.revision !== input.revision + 1) return reply;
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
      if (!signal.aborted) {
        if (!playback.current?.ready) stop();
        setPhase("idle");
      }
    }
  };
  return { enabled, toggle, stop, send, phase, failed: enabled && !!failed && failed === route?.saved };
}
