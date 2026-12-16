import type { AppConfig } from "../config.js";
import { MAX_FILE_BYTES } from "../files/limits.js";
import { detectAudioType } from "./transcription.js";

export async function synthesizeSpeech(
  config: Pick<AppConfig, "OPENROUTER_API_KEY" | "OPENROUTER_SPEECH_MODEL" | "SPEECH_TIMEOUT_MS">,
  input: { text: string; voice?: string; signal?: AbortSignal },
): Promise<Buffer> {
  if (!config.OPENROUTER_API_KEY) throw new Error("Audio service is not configured.");
  const signal = AbortSignal.any([AbortSignal.timeout(config.SPEECH_TIMEOUT_MS), ...(input.signal ? [input.signal] : [])]);
  signal.throwIfAborted();
  const response = await fetch("https://openrouter.ai/api/v1/audio/speech", {
    method: "POST", signal,
    headers: { Authorization: `Bearer ${config.OPENROUTER_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: config.OPENROUTER_SPEECH_MODEL, input: input.text, voice: input.voice,
      response_format: "mp3", provider: { only: ["fish-audio"] },
    }),
  });
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > MAX_FILE_BYTES) {
    await response.body?.cancel();
    throw new Error(response.ok ? "Speech is empty or exceeds 50 MiB." : `OpenRouter speech synthesis failed (HTTP ${response.status}).`);
  }

  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    signal.throwIfAborted();
    size += chunk.byteLength;
    if (size > MAX_FILE_BYTES) throw new Error("Speech exceeds 50 MiB. Split the text into shorter parts.");
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, size);
  await detectAudioType(bytes, "mp3");
  signal.throwIfAborted();
  return bytes;
}
