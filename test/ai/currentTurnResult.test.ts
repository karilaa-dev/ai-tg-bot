import { fixtureUuid } from "./uuid.js";
import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { currentTurnAssistantResult } from "../../src/ai/currentTurnResult.js";

describe("currentTurnAssistantResult", () => {
  it("omits labelled commentary from a mixed assistant message", () => {
    const message = assistantMessage("", "stop", "");
    if (message.role !== "assistant") throw new Error("Expected assistant message");
    message.content = [
      { type: "text", text: "Checking…", textSignature: JSON.stringify({ v: 1, id: "a", phase: "commentary" }) },
      { type: "text", text: "Complete", textSignature: JSON.stringify({ v: 1, id: "b", phase: "final_answer" }) },
    ];
    expect(currentTurnAssistantResult([message]).text).toBe("Complete");
  });

  it("preserves terminal caption-only completion instead of reviving provisional text", () => {
    const result: AgentMessage = {
      role: "toolResult", toolCallId: "finish", toolName: "finish_response", isError: false,
      content: [{ type: "text", text: "completed" }], details: { completed: true, text: "", file_ids: [fixtureUuid(1)] }, timestamp: 2,
    };
    expect(currentTurnAssistantResult([assistantMessage("Working...", "toolUse", ""), result]))
      .toEqual({ completed: true, text: "", stopReason: "stop" });
  });
  it("returns no answer when the current turn created no assistant message", () => {
    const current = [userMessage("new request")];
    expect(currentTurnAssistantResult(current)).toEqual({ text: "" });
  });

  it("derives text, error, and stop reason only from the supplied current-turn slice", () => {
    const previous = assistantMessage("old answer", "stop", "old error");
    const current = [userMessage("new request"), assistantMessage("new partial", "aborted", "new error")];

    expect(currentTurnAssistantResult([previous])).toMatchObject({ text: "old answer" });
    expect(currentTurnAssistantResult(current)).toEqual({
      text: "new partial",
      error: "new error",
      stopReason: "aborted",
    });
  });
});

function userMessage(text: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: 1 } as AgentMessage;
}

function assistantMessage(text: string, stopReason: string, errorMessage: string): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    stopReason,
    errorMessage,
    timestamp: 1,
  } as AgentMessage;
}
