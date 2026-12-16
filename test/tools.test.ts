import { describe, expect, it } from "bun:test";
import type { InferenceToolSpec } from "@windline/sdk";
import { createToolBridge, toolPermissions } from "../src/tools.js";

const specs: InferenceToolSpec[] = [
  { name: "lookup/nonce", description: "Return the local fixture value.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "lookup?nonce", description: "Return another local fixture value.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
];

describe("OpenCode Windline tool bridge", () => {
  it("uses unique generated names and denies every non-bridged tool", () => {
    const bridge = createToolBridge(specs, () => undefined);
    const names = bridge.definitions.map((definition) => definition.name);

    expect(names).toEqual(["windline_lookup_nonce_001", "windline_lookup_nonce_002"]);
    expect(new Set(names).size).toBe(names.length);
    expect(toolPermissions(bridge.names)).toEqual([
      { action: "*", resource: "*", effect: "deny" as const },
      ...names.map((name) => ({ action: name, resource: "*", effect: "allow" as const })),
    ]);
  });

  it("matches parent results to the pending call and closes pending calls as cancelled", async () => {
    const sent: Array<{ type: string; callId?: string; name?: string; input?: unknown }> = [];
    let bridge!: ReturnType<typeof createToolBridge>;
    bridge = createToolBridge([specs[0]!], (message) => sent.push(message));
    const execute = bridge.definitions[0]!.execute as unknown as (
      input: unknown,
      context: { id: string; signal: AbortSignal },
    ) => Promise<unknown>;
    const signal = new AbortController().signal;
    const success = execute({}, { id: "call-success", signal });
    expect(sent).toEqual([{ type: "call", callId: "call-success", name: "lookup/nonce", input: {} }]);
    expect(bridge.accept("call-success", { content: [{ type: "text", text: "fixture result" }] })).toBe(true);
    expect(await success).toEqual({ content: [{ type: "text", text: "fixture result" }] });

    const pending = execute({}, { id: "call-cancelled", signal });
    bridge.close("The local fixture ended.");
    await expect(pending).rejects.toThrow("The local fixture ended.");
    expect(bridge.accept("call-cancelled", { content: [] })).toBe(false);
  });
});
