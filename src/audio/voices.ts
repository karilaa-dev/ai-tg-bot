import { z } from "zod";
import { arrayField, asRecord, stringArrayField, stringField } from "../util/records.js";

export const voiceSearch = z.strictObject({
  query: z.string().trim().min(1).max(160).optional().describe("Voice name or short description, e.g. narrator. Never send the script here."),
  language: z.string().trim().toLowerCase().regex(/^[a-z]{2,3}$/).optional().describe("Voice language code, e.g. en, ru or uk."),
  tags: z.array(z.string().trim().min(1).max(48)).min(1).max(5).optional().describe("Fish Audio tags, e.g. female, warm."),
  page: z.number().int().min(1).max(20).optional().describe("Page of 10 ranked voices, starting at 1."),
});

// Search the public catalog anonymously. Keep the user's script and the
// OpenRouter credentials entirely separate from this request.
export async function searchVoices({ query, language, tags, page = 1 }: z.infer<typeof voiceSearch>, signal?: AbortSignal) {
  const url = new URL("https://api.fish.audio/model");
  url.searchParams.set("page_size", "10");
  url.searchParams.set("page_number", String(page));
  if (query) url.searchParams.set("title", query);
  if (language) url.searchParams.set("language", language);
  for (const tag of tags ?? []) url.searchParams.append("tag", tag);
  const timeout = AbortSignal.timeout(15_000);
  const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    active.throwIfAborted();
    const response = await fetch(url, { signal: active, redirect: "error" });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return { error: `Fish Audio voice search failed (HTTP ${response.status}).` };
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > 1024 * 1024) return { error: "Fish Audio returned too much data." };
      chunks.push(chunk);
    }
    active.throwIfAborted();
    const catalog = asRecord(JSON.parse(Buffer.concat(chunks, size).toString("utf8")));
    const items = arrayField(catalog, "items");
    if (!items) return { error: "Invalid Fish Audio voice catalog." };
    const voices = items.slice(0, 10).flatMap(item => {
      const entry = asRecord(item);
      const id = stringField(entry, "_id");
      const title = stringField(entry, "title");
      if (!id || !/^[a-f0-9]{32}$/i.test(id) || !title || entry?.type !== "tts" || entry.visibility !== "public"
        || entry.state !== "trained" || entry.dmca_taken_down) return [];
      const author = stringField(asRecord(entry.author), "nickname");
      const description = stringField(entry, "description");
      return [{
        voice_id: id, title: title.slice(0, 120), url: `https://fish.audio/m/${id}/`,
        ...(author && { author: author.slice(0, 80) }),
        ...(description && { description: description.slice(0, 300) }),
        languages: stringArrayField(entry, "languages").slice(0, 12).map(code => code.slice(0, 16)),
        tags: stringArrayField(entry, "tags").slice(0, 12).map(tag => tag.slice(0, 48)),
      }];
    });
    return { voices, page, has_more: catalog?.has_more === true && page < 20 };
  } catch {
    signal?.throwIfAborted();
    return { error: timeout.aborted ? "Fish Audio voice search timed out." : "Could not read the Fish Audio voice catalog." };
  }
}
