import { ToolActivityCollector } from "../ai/toolActivity.js";
import { StreamShaper } from "../ai/shaper.js";
import { applyStreamEvent } from "../ai/stream.js";
import type { Emit } from "../codex/turn.js";
import type { BotFile, LiveReply, MessageDetails } from "./types.js";
import { MAX_CREATED_FILES_PER_ANSWER } from "../files/limits.js";
import { WebHttpError } from "../web/auth.js";
import { withoutChatFileMarkers } from "../files/contextMarker.js";
import { resolveOpenUiLanguage } from "../openui/language.js";
import { inspectOpenUi } from "../openui/validate.js";
import type { Call } from "./tools.js";

export type Prepared = Pick<MessageDetails, "files" | "openui" | "openuiLanguage"> & { text?: string };

// Minecraft has no shell or workspace paths. Delivery refers to immutable
// versions in the owner's private file store, including files Terra created.
export function prepareFiles(call: Extract<Call, { tool: "prepare_response" }>, files: BotFile[]): Prepared {
  const { text, openui, openui_language } = call.args;
  if (!text?.trim() && !files.length) throw new WebHttpError(400, "Provide text or file IDs.");
  if (!openui) return { files, text };
  if (!text?.trim()) throw new WebHttpError(400, "Include a short answer in text.");
  const ui = inspectOpenUi(openui);
  if (ui.fileIds.some(id => !files.some(file => file.id === id && file.mimeType?.startsWith("image/"))))
    throw new WebHttpError(400, "Attach the referenced images to this response.");
  return { files, text, openui: ui.source, openuiLanguage: resolveOpenUiLanguage(text, openui_language) };
}

export class BotReply {
  readonly startedAt = Date.now();
  private tools = new ToolActivityCollector();
  private shaper = new StreamShaper(text => this.tools.sanitizeText(text));
  private attachments = new Map<string, BotFile>();
  private prepared?: Prepared;
  // mc_ask has already posted a persistent, answerable message. Do not stream
  // or record another version of it at the end of the same turn.
  private questionPosted = false;
  postedQuestion() { this.questionPosted = true; }
  continueWork() { this.questionPosted = false; }
  readonly emit: Emit = event => { applyStreamEvent(this.shaper, this.tools, event); };
  get draft() { return this.questionPosted ? "" : this.shaper.finalAnswer(); }
  live(): LiveReply {
    const summary = this.shaper.runSummary(true);
    return { startedAt: this.startedAt, draft: {
      text: this.draft, thinking: summary.reasoningSummaries.join("\n\n"),
      toolActivity: this.tools.snapshot(summary, "running"),
    } };
  }
  // An accepted correction starts a fresh answer. The private files still
  // exist, but the bot must choose which ones to deliver after the correction.
  clearDelivery() {
    this.continueWork();
    this.attachments.clear();
    this.prepared = undefined;
  }
  stage(output: Prepared) {
    const files = output.files ?? [];
    if (new Set([...this.attachments.keys(), ...files.map(f => f.id)]).size > MAX_CREATED_FILES_PER_ANSWER)
      throw new WebHttpError(400, "Too many files for a single answer.");
    for (const file of files) this.attachments.set(file.id, file);
    if (output.text !== undefined || output.openui) this.prepared = output;
    return { completed: true, file_ids: [...this.attachments.keys()] };
  }
  finish(answer: string, cancelled = false): { text: string; details: MessageDetails } {
    if (this.questionPosted && !cancelled && !this.prepared && !this.attachments.size)
      return { text: "", details: {} };
    const details: MessageDetails = {
      durationMs: Date.now() - this.startedAt,
      toolActivity: this.tools.snapshot(this.shaper.runSummary(), cancelled ? "cancelled" : "error"),
    };
    if (cancelled) return { text: "", details };
    if (this.attachments.size) details.files = [...this.attachments.values()];
    if (this.prepared?.openui) {
      details.openui = this.prepared.openui;
      details.openuiLanguage = this.prepared.openuiLanguage;
    }
    return { text: withoutChatFileMarkers(answer).trim() || this.prepared?.text?.trim() || "", details };
  }
}
