import { fixtureUuid } from "./uuid.js";
import { Api, GrammyError, InputFile } from "grammy";
import { MAX_FILE_BYTES } from "../../src/files/limits.js";
import { describe, expect, it, vi } from "vitest";
import { buildFinalThinkingSummary } from "../../src/ai/agentTurnEngine.js";
import { normalizeTelegramAttachmentDeliveries, refreshFinalThinkingVisible, sendCreatedFileAttachments, sendFinal } from "../../src/ai/responseDelivery.js";
import { type TurnInput } from "../../src/ai/types.js";
import type { CreatedFileAttachment } from "../../src/files/types.js";
import { OutgoingBuffers } from "../../src/files/outgoingBuffers.js";
import { FileResolver } from "../../src/files/resolver.js";
import { deferred } from "../helpers/async.js";
import { StreamShaper } from "../../src/ai/shaper.js";
import { loadTestConfig } from "../../src/config.js";
import { telegramRetry } from "../../src/telegram/retry.js";
import { renderFinalThinking } from "../../src/telegram/render.js";

describe("buffered Telegram attachment delivery", () => {
  it("delivers voice messages individually and persists their Telegram receipts", async () => {
    const api = fakeApi();
    const input = turnInput(api);
    const files = [1, 2].map(id => ({
      ...imageAttachment(fixtureUuid(id), "speech.mp3", 100), type: "audio" as const,
      mimeType: "audio/mpeg", delivery: "voice" as const,
    }));
    await sendCreatedFileAttachments(input, { id: 99 } as never, files);
    expect(api.sendMediaGroup).not.toHaveBeenCalled();
    expect(api.sendVoice).toHaveBeenCalledTimes(2);
    expect(files[0]!.telegramDelivery).toMatchObject({ fileId: "voice-file", messageId: 601 });
    expect(input.repos.files.rememberTelegramObservation).toHaveBeenCalledWith(files[0]!.fileId, expect.anything(),
      expect.objectContaining({ mediaKind: "voice", refs: [expect.objectContaining({ fileId: "voice-file" })] }));
  });

  it.each([true, false])("only falls back to an MP3 document after definitive voice rejection (%s)", async definitive => {
    const api = fakeApi();
    const input = turnInput(api);
    const file: CreatedFileAttachment = {
      ...imageAttachment(fixtureUuid(1), "speech.mp3", 100), type: "audio", mimeType: "audio/mpeg", delivery: "voice",
    };
    api.sendVoice.mockRejectedValueOnce(definitive ? telegramError("Invalid audio", "sendVoice") : new Error("Timeout"));
    await sendCreatedFileAttachments(input, { id: 99 } as never, [file]);
    expect(api.sendDocument).toHaveBeenCalledTimes(definitive ? 1 : 0);
    if (definitive) expect(file).toMatchObject({ delivery: "document", telegramDelivery: { fileId: "document-file" } });
    else expect(file.telegramDeliveryUnknown).toBe(true);
  });

  it("prefetches while final text is pending and never sends attachments before text", async () => {
    const api = fakeApi();
    const input = turnInput(api);
    const textGate = deferred<void>();
    api.raw.sendRichMessage.mockImplementation(async () => { await textGate.promise; return { message_id: 700 }; });
    const file = imageAttachment(fixtureUuid(1), "a.jpg", 100);
    file.data = undefined;
    vi.mocked(input.repos.files.get).mockResolvedValue({ id: fixtureUuid(1), size: 10, user_id: 1, thread_id: input.thread.id } as never);
    input.resolveFile = vi.fn(async () => ({ bytes: Buffer.from("prefetched") } as never));
    const sending = sendFinal(input, "", "Final answer", 0, [file]);
    try {
      await vi.waitFor(() => expect(input.resolveFile).toHaveBeenCalledOnce());
      expect(api.sendPhoto).not.toHaveBeenCalled();
    } finally { textGate.resolve(); }
    await sending;
    expect(input.resolveFile).toHaveBeenCalledOnce();
    expect(api.sendPhoto).toHaveBeenCalledWith(123, new InputFile(Buffer.from("prefetched"), "a.jpg"), expect.any(Object), undefined);
    expect(file.telegramDelivery).toMatchObject({ fileId: "photo-file" });
    expect(file.data).toBeUndefined();
    expect(api.raw.sendRichMessage.mock.invocationCallOrder[0]).toBeLessThan(api.sendPhoto.mock.invocationCallOrder[0]!);
  });

  it("prepares the next batch during upload and preserves interleaved documents, photos and generated images", async () => {
    const api = fakeApi();
    const input = turnInput(api);
    const uploadGate = deferred<void>();
    const first = imageAttachment(fixtureUuid(1), "first.stl", 100);
    first.delivery = "document";
    const second = imageAttachment(fixtureUuid(2), "second.jpg", 100);
    const generated = imageAttachment(fixtureUuid(3), "generated.jpg", 100);
    generated.origin = "generated_image";
    const last = imageAttachment(fixtureUuid(4), "last.stl", 100);
    last.delivery = "document";
    for (const file of [first, second, generated, last]) file.data = undefined;
    vi.mocked(input.repos.files.get).mockImplementation(async (id) => ({ id }) as never);
    input.resolveFile = vi.fn(async (file) => ({ bytes: Buffer.from(String(file.id)) } as never));
    api.sendDocument.mockImplementationOnce(async () => { await uploadGate.promise; return { message_id: 600, document: { file_id: "doc", file_unique_id: "doc", file_size: 100 } }; });
    const sending = sendCreatedFileAttachments(input, { id: 99 } as never, [first, second, generated, last]);
    try {
      await vi.waitFor(() => expect(api.sendDocument).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(input.resolveFile).toHaveBeenCalledTimes(3));
      expect(api.sendMediaGroup).not.toHaveBeenCalled();
    } finally { uploadGate.resolve(); }
    await sending;
    expect(input.resolveFile).toHaveBeenCalledTimes(4);
    expect(api.sendDocument).toHaveBeenCalledTimes(2);
    expect(api.sendMediaGroup).toHaveBeenCalledOnce();
    expect(api.sendDocument.mock.invocationCallOrder[0]).toBeLessThan(api.sendMediaGroup.mock.invocationCallOrder[0]!);
    expect(api.sendMediaGroup.mock.invocationCallOrder[0]).toBeLessThan(api.sendDocument.mock.invocationCallOrder[1]!);
    expect([first, second, generated, last].every((file) => file.telegramDelivery && !file.data)).toBe(true);
  });

  it("shares the outgoing budget across in-flight upload and prefetch", async () => {
    const api = fakeApi();
    const input = turnInput(api);
    const pool = new OutgoingBuffers(40);
    input.outgoingBuffers = pool;
    const uploadGate = deferred<void>();
    const first = imageAttachment(fixtureUuid(1), "first.stl", 30);
    first.delivery = "document";
    const second = imageAttachment(fixtureUuid(2), "second.jpg", 20);
    first.data = undefined; second.data = undefined;
    vi.mocked(input.repos.files.get).mockImplementation(async (id) => ({ id }) as never);
    input.resolveFile = vi.fn(async (file) => ({ bytes: Buffer.alloc(file.id === fixtureUuid(1) ? 30 : 20) } as never));
    api.sendDocument.mockImplementationOnce(async () => { await uploadGate.promise; return { message_id: 600, document: { file_id: "doc", file_unique_id: "doc", file_size: 30 } }; });
    const sending = sendCreatedFileAttachments(input, { id: 99 } as never, [first, second]);
    try {
      await vi.waitFor(() => expect(api.sendDocument).toHaveBeenCalledOnce());
      expect(input.resolveFile).toHaveBeenCalledOnce();
      expect(pool.snapshot().bufferedBytes).toBe(30);
    } finally { uploadGate.resolve(); }
    await sending;
    expect(pool.snapshot()).toEqual({ bufferedBytes: 0, peakBufferedBytes: 30 });
    expect(input.resolveFile).toHaveBeenCalledTimes(2);
    await pool.dispose();
  });

  it("cancels pending prefetch without sending or retaining buffers", async () => {
    const api = fakeApi();
    const input = turnInput(api);
    const controller = new AbortController();
    input.signal = controller.signal;
    const pool = new OutgoingBuffers(); input.outgoingBuffers = pool;
    const file = imageAttachment(fixtureUuid(1), "a.jpg", 100); file.data = undefined;
    vi.mocked(input.repos.files.get).mockResolvedValue({ id: fixtureUuid(1) } as never);
    input.resolveFile = vi.fn(async (_file, signal) => new Promise<never>((_resolve, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true })));
    const sending = sendCreatedFileAttachments(input, { id: 99 } as never, [file]);
    const rejected = expect(sending).rejects.toThrow("cancelled");
    await vi.waitFor(() => expect(input.resolveFile).toHaveBeenCalledOnce());
    controller.abort(new Error("cancelled"));
    await rejected;
    expect(api.sendPhoto).not.toHaveBeenCalled();
    expect(pool.snapshot().bufferedBytes).toBe(0);
    await pool.dispose();
  });

  it("treats an incomplete album acknowledgment as ambiguous and does not retry", async () => {
    const api = fakeApi();
    const input = turnInput(api);
    api.sendMediaGroup.mockResolvedValueOnce([photoMessage(500, "one-result")]);
    const files = [imageAttachment(fixtureUuid(1), "a.jpg", 100), imageAttachment(fixtureUuid(2), "b.jpg", 100)];
    await sendCreatedFileAttachments(input, { id: 99 } as never, files);
    await sendCreatedFileAttachments(input, { id: 99 } as never, files);
    expect(api.sendMediaGroup).toHaveBeenCalledOnce();
    expect(api.sendPhoto).not.toHaveBeenCalled();
    expect(files.every((file) => file.telegramDeliveryUnknown && !file.data)).toBe(true);
  });

  it("reports the confirmed count when a capped delivery is only partially successful", () => {
    const delivered = Array.from({ length: 20 }, (_, index) =>
      imageAttachment(fixtureUuid(index + 1), `${index + 1}.jpg`, 100));
    const summary = buildFinalThinkingSummary({
      t: (key, params) => `${key}:${JSON.stringify(params)}`,
      shaper: new StreamShaper(),
      attachments: delivered,
      requestedAttachmentCount: 30,
    });

    expect(summary).toContain('thinking-final-files-capped:{"sent":20,"requested":30,"limit":25}');
    expect(summary).toContain("<code>1.jpg</code>");
    expect(summary).toContain("<code>20.jpg</code>");
  });

  it("keeps confirmed file names when verbose reasoning is capped", () => {
    const shaper = new StreamShaper();
    shaper.onReasoningStart();
    shaper.onReasoningDelta("reasoning ".repeat(20_000));
    const summary = buildFinalThinkingSummary({
      t: (key) => key,
      shaper,
      attachments: [imageAttachment(fixtureUuid(1), "confirmed.jpg", 100)],
    });

    const rendered = renderFinalThinking({ thinkingLog: summary, elapsedMs: 0, t: (key) => key });

    expect(rendered).toHaveLength(1);
    expect(rendered[0]?.markdown).toContain("confirmed.jpg");
  });

  it("refreshes multipart thinking deliveries and removes stale fallback parts", async () => {
    const api = fakeApi();
    const input = turnInput(api);

    await expect(refreshFinalThinkingVisible(input, [701, 702], "updated thinking", 0))
      .resolves.toEqual([701]);

    expect(api.raw.editMessageText).toHaveBeenCalledTimes(1);
    expect(api.raw.editMessageText).toHaveBeenCalledWith(expect.objectContaining({ message_id: 701 }), undefined);
    expect(api.deleteMessage).toHaveBeenCalledWith(123, 702, undefined);
  });

  it("downgrades oversized generated images before attachment delivery", () => {
    const oversized = imageAttachment(fixtureUuid(1), "large.jpg", 15 * 1024 * 1024);
    oversized.origin = "generated_image";

    normalizeTelegramAttachmentDeliveries([oversized]);

    expect(oversized.delivery).toBe("document");
  });

  it("sends final thinking before a captioned generated image without a completion reply", async () => {
    const api = fakeApi();
    const input = turnInput(api);
    const attachment = imageAttachment(fixtureUuid(1), "generated.jpg", 100);
    attachment.origin = "generated_image";
    attachment.caption = "A pear with the cat's face";

    await sendFinal(input, "Image generation details", "", 1000, [attachment]);

    expect(api.raw.sendRichMessage).toHaveBeenCalledTimes(1);
    expect(api.sendPhoto).toHaveBeenCalledTimes(1);
    expect(api.raw.sendRichMessage.mock.invocationCallOrder[0])
      .toBeLessThan(api.sendPhoto.mock.invocationCallOrder[0]!);
    expect(api.sendPhoto).toHaveBeenCalledWith(123, expect.anything(), expect.objectContaining({
      caption: "A pear with the cat's face",
    }), undefined);
  });

  it("does not deliver a generated image when assistant persistence fails", async () => {
    const api = fakeApi();
    const input = turnInput(api);
    vi.mocked(input.repos.messages.insert).mockRejectedValueOnce(new Error("database unavailable"));
    const attachment = imageAttachment(fixtureUuid(1), "generated.jpg", 100);
    attachment.origin = "generated_image";
    attachment.caption = "Generated image";

    await expect(sendFinal(input, "Image generation details", "", 1000, [attachment]))
      .rejects.toThrow("database unavailable");

    expect(api.sendPhoto).not.toHaveBeenCalled();
    expect(api.raw.sendRichMessage).not.toHaveBeenCalled();
    expect(attachment.telegramDelivery).toBeUndefined();
  });

  it("persists before sending and drains prefetch before finalizing an ambiguous send", async () => {
    const api = fakeApi();
    const input = turnInput(api);
    const started = deferred<void>();
    let drained = false;
    const attachment = imageAttachment(fixtureUuid(1), "pending.jpg", 100);
    vi.mocked(input.fileResolver!.persistFile).mockImplementationOnce(async () => { attachment.data = undefined; });
    vi.mocked(input.fileResolver!.resolveFile).mockImplementation(async (_file, signal) => {
      started.resolve();
      try {
        return await new Promise<never>((_resolve, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }));
      } finally { drained = true; }
    });
    api.raw.sendRichMessage.mockImplementationOnce(async () => {
      await started.promise;
      throw new Error("connection reset after write");
    });
    input.onDeliveryUnknown = vi.fn(async () => { expect(drained).toBe(true); });

    await expect(sendFinal(input, "", "Persist me first", 0, [attachment]))
      .rejects.toThrow("connection reset after write");

    expect(input.repos.messages.insert).toHaveBeenCalledOnce();
    expect(api.raw.sendRichMessage).toHaveBeenCalledOnce();
    expect(api.sendPhoto).not.toHaveBeenCalled();
    expect(vi.mocked(input.repos.messages.insert).mock.invocationCallOrder[0])
      .toBeLessThan(api.raw.sendRichMessage.mock.invocationCallOrder[0]!);
    expect(input.onDeliveryUnknown).toHaveBeenCalledWith(expect.objectContaining({
      assistantMessageId: 99,
      failureCode: "telegram_delivery_unknown",
    }));
  });

  it("retries finalized assistant content before confirming delivery", async () => {
    const api = fakeApi();
    const input = turnInput(api);
    input.onDeliveryConfirmed = vi.fn(async () => undefined);
    vi.mocked(input.repos.messages.setDeliveryContent)
      .mockRejectedValueOnce(new Error("database temporarily unavailable"));

    await sendFinal(input, "", "Persist after retry");

    expect(input.repos.messages.setDeliveryContent).toHaveBeenCalledTimes(2);
    expect(input.onDeliveryConfirmed).toHaveBeenCalledOnce();
    expect(vi.mocked(input.repos.messages.setDeliveryContent).mock.invocationCallOrder.at(-1))
      .toBeLessThan(vi.mocked(input.onDeliveryConfirmed).mock.invocationCallOrder[0]!);
  });

  it("does not confirm delivery when finalized assistant content exhausts retries", async () => {
    const api = fakeApi();
    const input = turnInput(api);
    input.onDeliveryConfirmed = vi.fn(async () => undefined);
    vi.mocked(input.repos.messages.setDeliveryContent)
      .mockRejectedValue(new Error("database unavailable"));

    await expect(sendFinal(input, "", "Cannot finalize"))
      .rejects.toThrow("database unavailable");

    expect(input.repos.messages.setDeliveryContent).toHaveBeenCalledTimes(3);
    expect(input.onDeliveryConfirmed).not.toHaveBeenCalled();
  });

  it("cancels the pending Telegram flood-wait retry when the turn loses its lease", async () => {
    vi.useFakeTimers();
    try {
      const transport = vi.fn(async () => Response.json(transport.mock.calls.length === 1
        ? { ok: false, error_code: 429, description: "Flood limit", parameters: { retry_after: 1 } }
        : { ok: true, result: { message_id: 200 } }));
      const api = new Api(loadTestConfig().BOT_TOKEN, { fetch: transport as unknown as typeof fetch });
      api.config.use(telegramRetry());
      const controller = new AbortController();
      const done = sendFinal({ ...turnInput(fakeApi()), api, signal: controller.signal }, "", "Reply")
        .then(() => "sent", () => "aborted");
      await vi.advanceTimersByTimeAsync(0);
      expect(transport).toHaveBeenCalledOnce();
      controller.abort(new Error("Turn owner lease was lost."));
      await vi.advanceTimersByTimeAsync(1_100);
      expect(await done).toBe("aborted");
      expect(transport).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not persist or send a final answer after cancellation wins the delivery barrier", async () => {
    const api = fakeApi();
    const input = turnInput(api);
    input.onDeliveryStarting = vi.fn(() => false);

    await expect(sendFinal(input, "", "cancelled"))
      .rejects.toThrow("Turn cancellation won the delivery race");

    expect(input.repos.messages.insert).not.toHaveBeenCalled();
    expect(api.raw.sendRichMessage).not.toHaveBeenCalled();
  });

  it("sends a failure reply only when generated-image delivery is definitively rejected", async () => {
    const api = fakeApi();
    api.sendPhoto.mockRejectedValue(telegramError("Bad Request: photo rejected", "sendPhoto"));
    api.sendDocument.mockRejectedValue(telegramError("Bad Request: document rejected", "sendDocument"));
    const input = turnInput(api);
    const attachment = imageAttachment(fixtureUuid(1), "generated.jpg", 100);
    attachment.origin = "generated_image";
    attachment.caption = "Generated image";

    await sendFinal(input, "Image generation details", "", 1000, [attachment]);

    expect(attachment.telegramDelivery).toBeUndefined();
    expect(attachment.telegramDeliveryFailure).toBe("telegram_rejected");
    expect(api.raw.sendRichMessage).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(api.raw.sendRichMessage.mock.calls[1])).toContain("image-delivery-failed");
    expect(api.sendDocument.mock.invocationCallOrder.at(-1))
      .toBeLessThan(api.raw.sendRichMessage.mock.invocationCallOrder.at(-1)!);
  });

  it("sends images over Telegram's photo limit as documents", async () => {
    const api = fakeApi();
    const input = turnInput(api);
    const attachment = imageAttachment(fixtureUuid(1), "large.jpg", 15 * 1024 * 1024);

    await sendCreatedFileAttachments(input, { id: 99 } as never, [attachment]);

    expect(api.sendDocument).toHaveBeenCalledTimes(1);
    expect(api.sendPhoto).not.toHaveBeenCalled();
    expect(api.sendMediaGroup).not.toHaveBeenCalled();
    expect(attachment.delivery).toBe("document");
  });

  it("retries failed photo groups individually and falls back to a document per rejected photo", async () => {
    const api = fakeApi();
    api.sendMediaGroup.mockRejectedValue(telegramError("Bad Request: one photo is too large", "sendMediaGroup"));
    api.sendPhoto
      .mockResolvedValueOnce(photoMessage(501, "photo-1"))
      .mockRejectedValueOnce(telegramError("Bad Request: photo rejected", "sendPhoto"));
    const input = turnInput(api);
    const first = imageAttachment(fixtureUuid(1), "first.jpg", 100);
    const second = imageAttachment(fixtureUuid(2), "second.jpg", 200);

    await sendCreatedFileAttachments(input, { id: 99 } as never, [first, second]);

    expect(api.sendMediaGroup).toHaveBeenCalledTimes(1);
    expect(api.sendPhoto).toHaveBeenCalledTimes(2);
    expect(api.sendDocument).toHaveBeenCalledTimes(1);
    expect(first.delivery).toBe("photo");
    expect(second.delivery).toBe("document");
    expect(input.repos.files.setMessageId).toHaveBeenCalledTimes(2);
  });

  it("sends a photo_only attachment as a photo without document fallback", async () => {
    const api = fakeApi();
    const input = turnInput(api);
    const attachment = imageAttachment(fixtureUuid(1), "model.final.png", 100);
    attachment.photoFallback = "none";

    await sendCreatedFileAttachments(input, { id: 99 } as never, [attachment]);

    expect(api.sendPhoto).toHaveBeenCalledTimes(1);
    expect(api.sendDocument).not.toHaveBeenCalled();
    expect(attachment.telegramDelivery).toMatchObject({ messageId: 500, fileId: "photo-file" });
  });

  it("reports a rejected photo_only attachment instead of sending a document", async () => {
    const api = fakeApi();
    api.sendPhoto.mockRejectedValue(telegramError("Bad Request: photo rejected", "sendPhoto"));
    const input = turnInput(api);
    const attachment = imageAttachment(fixtureUuid(1), "model.final.png", 100);
    attachment.photoFallback = "none";

    await sendCreatedFileAttachments(input, { id: 99 } as never, [attachment]);

    expect(api.sendPhoto).toHaveBeenCalledTimes(1);
    expect(api.sendDocument).not.toHaveBeenCalled();
    expect(attachment.telegramDelivery).toBeUndefined();
    expect(attachment.telegramDeliveryFailure).toBe("telegram_rejected");
  });

  it("shows a photo delivery failure when other model files were delivered", async () => {
    const api = fakeApi();
    api.sendPhoto.mockRejectedValue(telegramError("Bad Request: photo rejected", "sendPhoto"));
    const input = turnInput(api);
    const source = {
      ...imageAttachment(fixtureUuid(1), "model.scad", 100),
      type: "other" as const,
      mimeType: "text/plain",
      delivery: "document" as const,
    };
    const preview = imageAttachment(fixtureUuid(2), "model.final.png", 100);
    preview.photoFallback = "none";

    await sendFinal(input, "", "", 0, [source, preview]);

    expect(api.sendDocument).toHaveBeenCalledTimes(1);
    expect(api.sendPhoto).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(api.raw.sendRichMessage.mock.calls)).toContain("image-delivery-failed");
    expect(input.repos.messages.setDeliveryContent).toHaveBeenCalledWith(expect.objectContaining({
      messageId: 99,
      content: expect.objectContaining({
        text: "image-delivery-failed",
        attachment_failures: [{ file_id: fixtureUuid(2), status: "telegram_rejected" }],
      }),
    }));
  });

  it("shows a photo delivery failure when a photo_only outcome is unknown", async () => {
    const api = fakeApi();
    api.sendPhoto.mockRejectedValue(new Error("request timed out after upload"));
    const input = turnInput(api);
    const source = {
      ...imageAttachment(fixtureUuid(1), "model.stl", 100),
      type: "other" as const,
      mimeType: "model/stl",
      delivery: "document" as const,
    };
    const preview = imageAttachment(fixtureUuid(2), "model.final.png", 100);
    preview.photoFallback = "none";

    await sendFinal(input, "", "", 0, [source, preview]);

    expect(api.sendDocument).toHaveBeenCalledTimes(1);
    expect(api.sendPhoto).toHaveBeenCalledTimes(1);
    expect(preview.telegramDeliveryUnknown).toBe(true);
    expect(JSON.stringify(api.raw.sendRichMessage.mock.calls)).toContain("image-delivery-failed");
    expect(input.repos.messages.setDeliveryContent).toHaveBeenCalledWith(expect.objectContaining({
      messageId: 99,
      content: expect.objectContaining({
        text: "image-delivery-failed",
        attachment_delivery_unknown: [{ file_id: fixtureUuid(2), status: "delivery_unknown" }],
      }),
    }));
  });

  it("does not retry a media group after an ambiguous transport failure", async () => {
    const api = fakeApi();
    api.sendMediaGroup.mockRejectedValue(new Error("request timed out after upload"));
    const input = turnInput(api);
    const first = imageAttachment(fixtureUuid(1), "first.jpg", 100);
    const second = imageAttachment(fixtureUuid(2), "second.jpg", 200);

    await sendCreatedFileAttachments(input, { id: 99 } as never, [first, second]);

    expect(api.sendMediaGroup).toHaveBeenCalledTimes(1);
    expect(api.sendPhoto).not.toHaveBeenCalled();
    expect(api.sendDocument).not.toHaveBeenCalled();
    expect(first.telegramDeliveryUnknown).toBe(true);
    expect(second.telegramDeliveryUnknown).toBe(true);
  });

  it("persists an ambiguous send in a separate operational bucket", async () => {
    const api = fakeApi();
    api.sendMediaGroup.mockRejectedValue(new Error("request timed out after upload"));
    const input = turnInput(api);
    const first = imageAttachment(fixtureUuid(1), "first.jpg", 100);
    const second = imageAttachment(fixtureUuid(2), "second.jpg", 200);

    await sendFinal(input, "", "", 0, [first, second]);

    expect(input.repos.messages.setDeliveryContent).toHaveBeenCalledWith(expect.objectContaining({
      messageId: 99,
      content: {
        text: "",
        attachment_delivery_unknown: [
          { file_id: fixtureUuid(1), status: "delivery_unknown" },
          { file_id: fixtureUuid(2), status: "delivery_unknown" },
        ],
      },
    }));
    expect(input.repos.files.deleteFile).not.toHaveBeenCalled();
  });

  it("does not resend a photo when post-delivery bookkeeping fails", async () => {
    const api = fakeApi();
    const input = turnInput(api);
    vi.mocked(input.repos.files.setMessageId).mockRejectedValueOnce(new Error("database unavailable"));
    const attachment = imageAttachment(fixtureUuid(1), "picture.jpg", 100);

    await sendCreatedFileAttachments(input, { id: 99 } as never, [attachment]);

    expect(api.sendPhoto).toHaveBeenCalledTimes(1);
    expect(api.sendDocument).not.toHaveBeenCalled();
    expect(attachment.telegramDelivery).toMatchObject({ messageId: 500, fileId: "photo-file" });
  });

  it("retries the durable Telegram source before associating the delivered message", async () => {
    const api = fakeApi();
    const input = turnInput(api);
    vi.mocked(input.repos.files.rememberTelegramObservation)
      .mockRejectedValueOnce(new Error("database temporarily unavailable"));
    const attachment = imageAttachment(fixtureUuid(1), "picture.jpg", 100);

    await sendCreatedFileAttachments(input, { id: 99 } as never, [attachment]);

    expect(api.sendPhoto).toHaveBeenCalledTimes(1);
    expect(input.repos.files.rememberTelegramObservation).toHaveBeenCalledTimes(2);
    expect(input.repos.files.setMessageId).toHaveBeenCalledTimes(1);
    const sourceWrite = vi.mocked(input.repos.files.rememberTelegramObservation).mock.invocationCallOrder.at(-1)!;
    const messageWrite = vi.mocked(input.repos.files.setMessageId).mock.invocationCallOrder[0]!;
    expect(sourceWrite).toBeLessThan(messageWrite);
  });

  it("does not resend a media group when one delivery record fails", async () => {
    const api = fakeApi();
    const input = turnInput(api);
    vi.mocked(input.repos.files.setMessageId).mockRejectedValueOnce(new Error("database unavailable"));
    const first = imageAttachment(fixtureUuid(1), "first.jpg", 100);
    const second = imageAttachment(fixtureUuid(2), "second.jpg", 200);

    await sendCreatedFileAttachments(input, { id: 99 } as never, [first, second]);

    expect(api.sendMediaGroup).toHaveBeenCalledTimes(1);
    expect(api.sendPhoto).not.toHaveBeenCalled();
    expect(api.sendDocument).not.toHaveBeenCalled();
    expect(first.telegramDelivery).toMatchObject({ messageId: 500, fileId: "photo-1" });
    expect(second.telegramDelivery).toMatchObject({ messageId: 501, fileId: "photo-2" });
    expect(input.repos.files.setMessageId).toHaveBeenCalledTimes(3);
  });

  it("splits large albums to bound simultaneously buffered file bytes", async () => {
    const api = fakeApi();
    const input = turnInput(api);
    const attachments = Array.from({ length: 4 }, (_, index) =>
      imageAttachment(fixtureUuid(index + 1), `${index + 1}.jpg`, MAX_FILE_BYTES));

    await sendCreatedFileAttachments(input, { id: 99 } as never, attachments);

    expect(api.sendMediaGroup).toHaveBeenCalledTimes(2);
    expect(api.sendMediaGroup.mock.calls.map((call) => call[1].length)).toEqual([2, 2]);
  });

  it("continues with readable files when one media-group source cannot be loaded", async () => {
    const api = fakeApi();
    const input = turnInput(api);
    const first = imageAttachment(fixtureUuid(1), "first.jpg", 100);
    const missing = imageAttachment(fixtureUuid(2), "missing.jpg", 100);
    const third = imageAttachment(fixtureUuid(3), "third.jpg", 100);
    missing.data = undefined;
    vi.mocked(input.repos.files.get).mockResolvedValueOnce({ id: missing.fileId } as never);
    input.resolveFile = vi.fn(async () => { throw new Error("source unavailable"); });

    await sendCreatedFileAttachments(input, { id: 99 } as never, [first, missing, third]);

    expect(api.sendMediaGroup).toHaveBeenCalledTimes(1);
    expect(api.sendMediaGroup.mock.calls[0]?.[1]).toHaveLength(2);
    expect(first.telegramDelivery).toBeDefined();
    expect(missing.telegramDelivery).toBeUndefined();
    expect(missing.telegramDeliveryFailure).toBe("source_unavailable");
    expect(third.telegramDelivery).toBeDefined();
  });

  it("sends a visible failure when a caption-only turn cannot load its only file", async () => {
    const api = fakeApi();
    const input = turnInput(api);
    const missing = imageAttachment(fixtureUuid(2), "missing.jpg", 100);
    missing.data = undefined;
    vi.mocked(input.repos.files.get).mockResolvedValueOnce({ id: missing.fileId } as never);
    input.resolveFile = vi.fn(async () => { throw new Error("source unavailable"); });

    await sendFinal(input, "", "", 0, [missing]);

    expect(input.repos.messages.setDeliveryContent).toHaveBeenCalledWith(expect.objectContaining({
      messageId: 99,
      content: {
        text: "file-delivery-failed",
        attachment_failures: [{ file_id: fixtureUuid(2), status: "source_unavailable" }],
      },
    }));
    expect(api.sendPhoto).not.toHaveBeenCalled();
    expect(api.raw.sendRichMessage).toHaveBeenCalledOnce();
    expect(JSON.stringify(api.raw.sendRichMessage.mock.calls[0])).toContain("file-delivery-failed");
  });

  it("continues pending delivery when bookkeeping for an earlier photo fails", async () => {
    const api = fakeApi();
    const input = turnInput(api);
    const delivered = imageAttachment(fixtureUuid(1), "delivered.jpg", 100);
    delivered.telegramDelivery = {
      messageId: 400,
      fileId: "existing-photo",
      fileUniqueId: "existing-photo-unique",
    };
    const pending = imageAttachment(fixtureUuid(2), "pending.jpg", 100);
    vi.mocked(input.repos.files.setMessageId).mockRejectedValueOnce(new Error("database unavailable"));

    await sendCreatedFileAttachments(input, { id: 99 } as never, [delivered, pending]);

    expect(api.sendPhoto).toHaveBeenCalledTimes(1);
    expect(pending.telegramDelivery).toMatchObject({ messageId: 500, fileId: "photo-file" });
  });
});

function imageAttachment(fileId: string, name: string, size: number): CreatedFileAttachment {
  return {
    fileId,
    type: "image",
    name,
    mimeType: "image/jpeg",
    data: Buffer.from(`image-${fileId}`),
    size,
    caption: null,
    inline: false,
    card: `image ${fileId}`,
    delivery: "photo",
    origin: "created_file",
  };
}

function fakeApi() {
  return {
    raw: {
      editMessageText: vi.fn(async () => true),
      sendRichMessage: vi.fn(async () => ({ message_id: 700 })),
    },
    deleteMessage: vi.fn(async () => true),
    sendVoice: vi.fn(async () => ({ message_id: 601, voice: { file_id: "voice-file", file_unique_id: "voice-unique", file_size: 100 } })),
    sendDocument: vi.fn(async (_chatId: number) => ({
      message_id: 600,
      document: {
        file_id: "document-file",
        file_unique_id: "document-unique",
        file_size: 100,
      },
    })),
    sendPhoto: vi.fn(async () => photoMessage(500, "photo-file")),
    sendMediaGroup: vi.fn(async (_chatId: number, _media: unknown[]) => [
      photoMessage(500, "photo-1"),
      photoMessage(501, "photo-2"),
    ]),
  };
}

function photoMessage(messageId: number, fileId: string) {
  return {
    message_id: messageId,
    photo: [{
      file_id: fileId,
      file_unique_id: `${fileId}-unique`,
      width: 100,
      height: 100,
      file_size: 100,
    }],
  };
}

function telegramError(description: string, method: string): GrammyError {
  return new GrammyError(
    `Call to '${method}' failed`,
    { ok: false, error_code: 400, description },
    method,
    {},
  );
}

function turnInput(api: ReturnType<typeof fakeApi>): TurnInput {
  const input = {
    api,
    chatId: 123,
    config: {} as never,
    db: {} as never,
    repos: {
      messages: {
        insert: vi.fn(async () => ({ id: 99 })),
        setDeliveryContent: vi.fn(async () => undefined),
        setThinking: vi.fn(async () => undefined),
      },
      files: {
        setMessageId: vi.fn(async () => undefined),
        rememberTelegramObservation: vi.fn(async () => undefined),
        get: vi.fn(async (id: string) => ({ id, user_id: 1, thread_id: fixtureUuid(2), size: Buffer.byteLength(`image-${id}`), content_sha256: null })),
        listSources: vi.fn(async () => [{ transport: "local" }]),
        attachToMessage: vi.fn(async () => undefined),
        deleteFile: vi.fn(async () => []),
      },
    } as never,
    logger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      level: "error",
    },
    user: { tg_id: 1 } as never,
    thread: { id: fixtureUuid(2), title: "Thread" } as never,
    text: "",
    t: (key: string) => key,
  } as unknown as TurnInput;
  const retained = new Map<string, Buffer>();
  input.fileResolver = new FileResolver(input.repos.files);
  vi.spyOn(input.fileResolver, "persistFile").mockImplementation(async (file, bytes) => { retained.set(file.id, Buffer.from(bytes)); });
  vi.spyOn(input.fileResolver, "resolveFile").mockImplementation(async (file, signal) => {
    const bytes = retained.get(file.id);
    if (bytes) return { bytes, size: bytes.length, contentSha256: "", mimeType: null,
      source: { transport: "local", connectionKey: "default", remoteKey: file.id, locator: {} } };
    if (input.resolveFile) return input.resolveFile(file, signal);
    throw new Error("No retained test file");
  });
  return input;
}
