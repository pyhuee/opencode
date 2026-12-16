import { describe, expect, it } from "bun:test";
import type { InferenceRunOptions, InferenceRunRequest, InferenceToolSpec } from "@windline/sdk";
import { OpenCodeError } from "../src/errors.js";
import { compileSchema, readToolSpecs, validateRequest, validateRunResult, validateToolResult } from "../src/validation.js";

const tool: InferenceToolSpec = {
  name: "workspace.search",
  description: "Search the workspace.",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
    additionalProperties: false,
  },
};

function validHandoff(tools: InferenceToolSpec[] = [tool]): NonNullable<InferenceRunRequest["handoff"]> {
  const model = "opencode/deepseek-v4.1-flash-free";
  return {
    version: 1,
    sessionId: "session-one",
    target: { provider: "windline-opencode", model },
    entries: [{
      id: "entry-one",
      seq: 1,
      role: "user",
      kind: "message",
      status: "completed",
      parts: [{ type: "text", text: "Search for the config file." }],
      hash: "a".repeat(64),
      createdAt: 1,
    }],
    input: { fromEntryId: "entry-one" },
    tools,
  };
}

function bridge(specs: InferenceToolSpec[]): InferenceRunOptions["tools"] {
  return { list: () => specs, call: async () => ({ content: [] }) };
}

function expectInvalidRequest(callback: () => unknown): void {
  try {
    callback();
    throw new Error("Expected invalid_request.");
  } catch (error) {
    expect(error).toBeInstanceOf(OpenCodeError);
    expect((error as OpenCodeError).code).toBe("invalid_request");
  }
}

describe("OpenCode inference validation", () => {
  it("accepts dotted Windline tool names and snapshots the caller registry", () => {
    const specs = readToolSpecs(bridge([tool]));
    expect(specs).toEqual([tool]);
    expect(Object.isFrozen(specs)).toBe(true);
    expect(Object.isFrozen(specs[0])).toBe(true);
  });

  it("requires the handoff tool catalog to match the callable tool bridge", () => {
    const reorderedSchema: InferenceToolSpec = {
      name: tool.name,
      description: tool.description,
      inputSchema: {
        additionalProperties: false,
        required: ["query"],
        properties: { query: { type: "string" } },
        type: "object",
      },
    };
    const matching = { model: "opencode/deepseek-v4.1-flash-free", handoff: validHandoff([reorderedSchema]) };
    expect(() => validateRequest(matching, { tools: bridge([tool]) })).not.toThrow();

    const changed = { model: matching.model, handoff: validHandoff([{ ...tool, description: "A different tool." }]) };
    expectInvalidRequest(() => validateRequest(changed, { tools: bridge([tool]) }));
  });

  it("rejects malformed and asynchronous JSON Schemas before a run", () => {
    expect(() => compileSchema({ type: "object", properties: { ok: { const: true } } })({ ok: true })).not.toThrow();
    expectInvalidRequest(() => compileSchema({ type: "not-a-json-schema-type" }));
    expectInvalidRequest(() => compileSchema({ $async: true, type: "string" }));
  });

  it("validates structured output against the requested schema", () => {
    const schema = { type: "object", properties: { ok: { const: true } }, required: ["ok"], additionalProperties: false };
    expect(() => validateRunResult({ reason: "stop", text: "{\"ok\":true}", structuredOutput: { ok: true } }, schema)).not.toThrow();
    try {
      validateRunResult({ reason: "stop", text: "{\"ok\":false}", structuredOutput: { ok: false } }, schema);
      throw new Error("Expected invalid structured output.");
    } catch (error) {
      expect(error).toBeInstanceOf(OpenCodeError);
      expect((error as OpenCodeError).code).toBe("provider_error");
    }
  });

  it("rejects invalid tool return values instead of forwarding them", () => {
    expect(() => validateToolResult({ content: [{ type: "text", text: "ok" }], isError: true, errorCode: "TOOL_PERMISSION_DENIED" })).not.toThrow();
    expect(() => validateToolResult(undefined)).toThrow(OpenCodeError);
    expect(() => validateToolResult({ content: [{ type: "binary", data: "nope" }] })).toThrow(OpenCodeError);
  });
});
