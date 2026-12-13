import { useLayoutEffect, useRef, useState } from "react";
import { MAX_TRANSCRIPTION_BYTES } from "../../../files/limits.js";
import { ChatApiError, chatApi } from "./api.js";

type VoiceProblem = "microphoneDenied" | "recordingFailed" | "recordingTooLarge" | "noSpeech" | "transcriptionBusy" | "transcriptionFailed";
type VoiceState =
  | { phase: "idle"; problem?: VoiceProblem }
  | { phase: "requesting" | "transcribing" }
  | { phase: "recording"; finish: () => void };

const recordingType = typeof MediaRecorder !== "undefined" && typeof MediaRecorder.isTypeSupported === "function" && typeof navigator.mediaDevices?.getUserMedia === "function"
  ? ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4"].find(type => MediaRecorder.isTypeSupported(type))
  : undefined;

export function useVoiceInput(maxFileBytes: number, insert: (text: string) => void) {
  const [state, setState] = useState<VoiceState>({ phase: "idle" });
  const active = useRef<AbortController | null>(null);
  // The user can keep editing the draft and changing attachments while waiting.
  const onText = useRef(insert);
  useLayoutEffect(() => { onText.current = insert; });

  function reset(problem?: VoiceProblem) {
    active.current?.abort();
    active.current = null;
    setState({ phase: "idle", problem });
  }
  const cancel = () => reset();

  useLayoutEffect(() => {
    window.addEventListener("pagehide", cancel);
    return () => {
      window.removeEventListener("pagehide", cancel);
      active.current?.abort();
    };
  }, []);

  async function start() {
    if (!recordingType || active.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    setState({ phase: "requesting" });
    function end(problem?: VoiceProblem) {
      if (!signal.aborted) reset(problem);
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const release = () => stream.getTracks().forEach(track => track.stop());
      if (signal.aborted) { release(); return; }
      signal.addEventListener("abort", release, { once: true });
      const recorder = new MediaRecorder(stream, { mimeType: recordingType });
      const chunks: Blob[] = [];
      let size = 0;
      let finished = false;
      recorder.ondataavailable = event => {
        if (signal.aborted || !event.data.size) return;
        size += event.data.size;
        if (size > Math.min(maxFileBytes, MAX_TRANSCRIPTION_BYTES)) { end("recordingTooLarge"); return; }
        chunks.push(event.data);
      };
      recorder.onerror = () => end("recordingFailed");
      recorder.onstop = async () => {
        if (signal.aborted) return;
        signal.removeEventListener("abort", release);
        release();
        if (!finished || !size) { end("recordingFailed"); return; }
        try {
          const audio = new Blob(chunks, { type: recordingType });
          const { text } = await chatApi.transcribe(audio, signal);
          if (signal.aborted) return;
          if (!text?.trim()) { end("noSpeech"); return; }
          onText.current(text);
          end();
        } catch (error) {
          const status = error instanceof ChatApiError ? error.status : undefined;
          end(status === 422 ? "noSpeech" : status === 413 ? "recordingTooLarge" : status === 429 ? "transcriptionBusy" : "transcriptionFailed");
        }
      };
      recorder.start(1000);
      setState({ phase: "recording", finish() {
        if (signal.aborted || recorder.state === "inactive") return;
        finished = true;
        setState({ phase: "transcribing" });
        recorder.stop();
      } });
    } catch (error) {
      end(error instanceof DOMException && error.name === "NotAllowedError" ? "microphoneDenied" : "recordingFailed");
    }
  }

  return { supported: Boolean(recordingType), state, start, cancel };
}
