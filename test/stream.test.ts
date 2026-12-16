import { describe, expect, it } from "bun:test";
import type { OpenCodeEvent } from "@opencode/sdk";
import { STREAM_EVENT_TYPES, StreamCollector, usageFromSession } from "../src/stream.js";

function event(type: string, data: Record<string, unknown>): OpenCodeEvent {
  return { type, data } as unknown as OpenCodeEvent;
}

describe("OpenCode event collection", () => {
  it("uses execution terminal events and ignores the unsupported idle event", () => {
    expect(STREAM_EVENT_TYPES).toContain("session.execution.succeeded");
    expect(STREAM_EVENT_TYPES).toContain("session.execution.failed");
    expect(STREAM_EVENT_TYPES).toContain("session.execution.interrupted");
    expect(STREAM_EVENT_TYPES).not.toContain("session.idle");

    const collector = new StreamCollector("ses_stream", undefined, () => undefined);
    collector.handle(event("session.execution.interrupted", { sessionID: "ses_stream" }));
    expect(collector.snapshot()).toMatchObject({ reason: "cancelled", completed: true });
  });

  it("sums usage over every step while keeping contextTokens at the last prompt", () => {
    const emitted: Array<{ type: string; usage?: unknown }> = [];
    const collector = new StreamCollector("ses_usage", {
      inputTokens: 10,
      outputTokens: 1,
      reasoningTokens: 0,
      cacheReadTokens: 4,
      cacheWriteTokens: 2,
      contextTokens: 16,
    }, (value) => emitted.push(value));

    collector.handle(event("session.step.ended", {
      sessionID: "ses_usage",
      finish: "tool-calls",
      tokens: { input: 32, output: 2, reasoning: 1, cache: { read: 4, write: 1 } },
    }));
    collector.handle(event("session.step.ended", {
      sessionID: "ses_usage",
      finish: "stop",
      tokens: { input: 32, output: 3, reasoning: 2, cache: { read: 2, write: 1 } },
    }));
    collector.handle(event("session.usage.updated", {
      sessionID: "ses_usage",
      tokens: { input: 74, output: 6, reasoning: 3, cache: { read: 10, write: 4 } },
    }));
    collector.handle(event("session.execution.succeeded", { sessionID: "ses_usage" }));

    expect(collector.snapshot()).toMatchObject({
      completed: true,
      reason: "stop",
      usage: {
        inputTokens: 64,
        outputTokens: 5,
        reasoningTokens: 3,
        cacheReadTokens: 6,
        cacheWriteTokens: 2,
        contextTokens: 35,
      },
    });
    expect(emitted.filter((item) => item.type === "usage").length).toBeGreaterThan(0);
    expect(emitted.at(-1)).toMatchObject({ type: "usage", usage: { inputTokens: 64, contextTokens: 35 } });
  });

  it("maps session token counters without losing cache-only values", () => {
    expect(usageFromSession({ input: 0, output: 0, cache: { read: 7, write: 2 } })).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 7,
      cacheWriteTokens: 2,
      contextTokens: 9,
    });
  });
});
