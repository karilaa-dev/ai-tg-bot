import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { ToyHistory } from "../../chat-types.js";
import { kashkaApi } from "./api.js";

interface Playback {
  context: AudioContext;
  gain: GainNode;
  controller: AbortController;
  pending?: ToyHistory;
}

// Keep the unlocked audio context through playback so queued follow-ups can
// use it without another user gesture.
export function useKashkaSpeech(userId: number, route?: { threadId?: string; saved?: ToyHistory }) {
  const key = `toybox:kashka:speech:${userId}`;
  const [enabled, setEnabled] = useState(() => {
    try { return localStorage.getItem(key) !== "off"; } catch { return true; }
  });
  const [volume, setVolume] = useState(() => {
    try {
      const saved = Number(localStorage.getItem(key + ":volume"));
      if (saved > 0 && saved <= 100) return saved;
    } catch { /* Storage may be unavailable. */ }
    return 100;
  });
  const [phase, setPhase] = useState<"idle" | "sending" | "preparing" | "playing">("idle");
  const [failed, setFailed] = useState<ToyHistory>();
  const playback = useRef<Playback | null>(null);
  const stop = useCallback(() => {
    const player = playback.current;
    setPhase(phase => phase === "sending" ? phase : "idle");
    if (!player) return;
    playback.current = null;
    player.controller.abort();
    void player.context.close().catch(() => {});
  }, []);

  const unlock = (level = volume) => {
    if (playback.current) {
      void playback.current.context.resume().catch(() => {});
      return;
    }
    try {
      const context = new AudioContext();
      const gain = context.createGain();
      gain.gain.value = level / 100;
      gain.connect(context.destination);
      playback.current = { context, gain, controller: new AbortController() };
      void context.resume().catch(() => {});
    } catch { /* Text remains available on browsers without Web Audio. */ }
  };
  const changeVolume = (level: number) => {
    if (!level) stop();
    else {
      setVolume(level);
      if (!enabled && phase === "sending") unlock(level);
      const player = playback.current;
      if (player) player.gain.gain.setTargetAtTime(level / 100, player.context.currentTime, 0.01);
    }
    setFailed(undefined);
    setEnabled(level > 0);
    try {
      localStorage.setItem(key, level ? "on" : "off");
      if (level) localStorage.setItem(key + ":volume", String(level));
    } catch { /* Keep the in-memory preference. */ }
  };

  useLayoutEffect(() => {
    window.addEventListener("pagehide", stop);
    return () => { window.removeEventListener("pagehide", stop); stop(); };
  }, [stop]);

  // Only synthesize a new reply after it is visible. History navigation
  // cannot replay it, and leaving the chat cancels any outstanding audio.
  useLayoutEffect(() => {
    const player = playback.current;
    const reply = player?.pending;
    if (!player || !reply || reply !== route?.saved) {
      stop();
      setPhase("idle");
      return;
    }
    player.pending = undefined;
    const { context, controller, gain } = player;
    void kashkaApi.speech(reply.id, reply.revision, controller.signal).then(async audio => {
      if (controller.signal.aborted) return;
      const buffer = await context.decodeAudioData(audio);
      if (controller.signal.aborted) return;
      if (context.state !== "running") throw new Error("Playback unavailable");
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(gain);
      source.onended = () => { if (playback.current === player) setPhase("idle"); };
      source.start();
      setPhase("playing");
    }).catch(() => {
      if (controller.signal.aborted) return;
      setFailed(reply);
      stop();
    });
  }, [route, stop]);

  const send = async (input: { text: string; revision: number; requestId: string }, signal: AbortSignal) => {
    if (enabled) unlock();
    setFailed(undefined);
    setPhase("sending");
    try {
      const reply = await kashkaApi.send({ ...input, threadId: route?.threadId }, signal);
      // A recovered request may already have later replies from another tab.
      if (!signal.aborted && reply.revision === input.revision + 1 && reply.messages.at(-2)?.requestId === input.requestId) {
        if (playback.current) {
          playback.current.pending = reply;
          setPhase("preparing");
        } else if (enabled) setFailed(reply);
      }
      return reply;
    } finally {
      if (!signal.aborted && !playback.current?.pending) setPhase("idle");
    }
  };
  return { enabled, volume: enabled ? volume : 0, changeVolume, toggle: () => changeVolume(enabled ? 0 : volume),
    unlock, stop, send, phase, failed: enabled && !!failed && failed === route?.saved };
}
