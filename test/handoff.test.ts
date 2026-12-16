import { describe, expect, it } from "bun:test";
import type { ContextHandoff, HandoffEntry, HandoffEntryPart, InferenceMessage, InferenceMessageRole, InferenceRunRequest } from "@windline/sdk";
import { buildPrompt, selectHistory } from "../src/handoff.js";
import { historicalText } from "../src/history.js";

const MODEL = "test-provider/test-model";

describe("OpenCode handoff history framing", () => {
  it("keeps imported and inline history within 64,000 bytes including framing", () => {
    const entries = Array.from({ length: 500 }, (_, index) => entry(`entry-${index}`, index + 1, index % 2 ? "assistant" : "user", [
      { type: "text", text: `entry body ${index} `.repeat(5) },
    ]));
    const selected = selectHistory(makeHandoff(entries, "framing"), entries);
    const nativeBytes = (selected.history ?? []).reduce((total, item) =>
      total + Buffer.byteLength(historicalText(item), "utf8"), 0);

    expect(nativeBytes).toBeLessThanOrEqual(64_000);
    expect(Buffer.byteLength(selected.inline ?? "", "utf8")).toBeLessThanOrEqual(64_000);
    expect(selected.included.length).toBeLessThan(entries.length);
    expect(selected.omitted.length).toBeGreaterThan(0);
  });

  it("retains the omission notice when no history entry fits", () => {
    const tooLarge = entry("too-large", 1, "user", [{ type: "text", text: "x".repeat(5_000) }]);
    const selected = selectHistory(makeHandoff([tooLarge], "omitted"), [tooLarge], { tokenCap: 1_024 });

    expect(selected.included).toEqual([]);
    expect(selected.omitted).toEqual([tooLarge]);
    expect(selected.history?.[0]?.text).toContain("Omitted entry IDs, newest last: too-large.");
    expect(selected.inline).toContain("Selected 0 entries; omitted 1 entries.");
  });

  it("fits a small history near the minimum handoff token cap", () => {
    const small = entry("small", 1, "user", [{ type: "text", text: "x".repeat(2_000) }]);
    const selected = selectHistory(makeHandoff([small], "minimum-cap"), [small], {
      tokenCap: 1_024,
      inputText: "current input",
      inputFiles: [],
    });

    expect(selected.included).toEqual([small]);
    expect(selected.omitted).toEqual([]);
  });
});

describe("OpenCode one-shot input selection", () => {
  it("filters a trailing trusted system message before choosing the current user and attachments", async () => {
    const messages: InferenceMessage[] = [
      { id: "earlier", role: "assistant", parts: [{ type: "text", text: "earlier answer" }] },
      {
        id: "current-user",
        role: "user",
        parts: [
          { type: "text", text: "inspect this image" },
          { type: "image", data: "YQ==", mimeType: "image/png", name: "picture.png" },
        ],
      },
      { id: "trailing-system", role: "system", parts: [{ type: "text", text: "trusted trailing instruction" }] },
    ];
    const request: InferenceRunRequest = { model: MODEL, messages };
    const built = await buildPrompt(request, {}, { fresh: true });

    expect(built.currentInput.text).toBe("inspect this image");
    expect(built.currentInput.files).toEqual([{
      uri: "data:image/png;base64,YQ==",
      name: "picture.png",
    }]);
    expect(built.prompt.history?.map((message) => message.text).join("\n")).toContain("earlier answer");
    expect(built.prompt.history?.map((message) => message.text).join("\n")).not.toContain("trusted trailing instruction");
    expect(built.prompt.history?.map((message) => message.text).join("\n")).not.toContain("inspect this image");
  });

  it("rejects a request that has no usable input after filtering trusted system messages", async () => {
    const request: InferenceRunRequest = {
      model: MODEL,
      messages: [{ id: "system", role: "system", parts: [{ type: "text", text: "instructions only" }] }],
    };

    await expect(buildPrompt(request, {}, { fresh: true })).rejects.toMatchObject({ code: "invalid_request" });
  });
});

function entry(
  id: string,
  seq: number,
  role: InferenceMessageRole,
  parts: HandoffEntryPart[],
): HandoffEntry {
  return {
    id,
    seq,
    role,
    kind: "message",
    status: "completed",
    parts,
    hash: `hash-${id}`,
    createdAt: seq,
  };
}

function makeHandoff(entries: HandoffEntry[], sessionId: string): ContextHandoff {
  return {
    version: 1,
    sessionId,
    target: { provider: "test-provider", model: "test-model" },
    entries,
    tools: [],
  };
}
