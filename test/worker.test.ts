import { describe, expect, it } from "bun:test";
import { isToChild } from "../src/worker.js";

describe("OpenCode worker IPC validation", () => {
  it("accepts only recognized control and result messages", () => {
    expect(isToChild({ type: "cancel" })).toBe(true);
    expect(isToChild({ type: "start", job: { kind: "run" } })).toBe(true);
    expect(isToChild({ type: "result", callId: "call-1", result: { content: [] } })).toBe(true);
    expect(isToChild({ type: "result", callId: "call-1", result: {} })).toBe(false);
    expect(isToChild({ type: "start", job: { kind: "shell" } })).toBe(false);
    expect(isToChild({ type: "unknown" })).toBe(false);
    expect(isToChild(null)).toBe(false);
  });
});
