import { afterEach, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { unlink } from "node:fs/promises";
import type { CompactionReport, ContextHandoff, HandoffEntry, InferenceMessageRole, InferenceRunOptions, InferenceRunRequest, InferenceRunResult } from "@windline/sdk";
import { startCore } from "@windline/core";
import { createLocalOpenAIApi, type LocalOpenAIApi } from "./fixtures/openai-api.js";
import {
  createWindlineHome,
  grantAgentAndProviderPermissions,
  offlineConfig,
  offlineModel,
  providerName,
  type WindlineHome,
} from "./support/harness.js";
import { readNativeSessions } from "./support/native-database.js";
import { callProbeScope, clearProbeEvents, probeEvents } from "./support/probe-state.js";

const homes: WindlineHome[] = [];
const apis: LocalOpenAIApi[] = [];
const cores: Array<Awaited<ReturnType<typeof startCore>>> = [];

afterEach(async () => {
  for (const core of cores.splice(0)) await core.stop();
  for (const api of apis.splice(0)) await api.close();
  for (const home of homes.splice(0)) await home.dispose();
  clearProbeEvents();
});

it("imports foreign history once, resumes warm, and starts fresh when a seen entry changes", async () => {
  const api = await createLocalOpenAIApi(() => ({ type: "text", text: "OFFLINE_CONTINUITY_REPLY" }));
  const { home, core } = await start(api);
  const sessionId = "foreign-handoff-continuity";
  const foreignUser = entry("foreign-user", 1, "user", "FOREIGN_CONTEXT_USER_7C31");
  const foreignAssistant = entry("foreign-assistant", 2, "assistant", "FOREIGN_CONTEXT_ASSISTANT_7C31", {
    origin: { provider: "windline-claudecode", model: "claude-sonnet-4-5", runId: "foreign-run-1" },
  });
  const firstInput = entry("opencode-input-1", 3, "user", "FIRST_LOCAL_INPUT_7C31");
  const firstRunId = "opencode-run-1";

  const first = await run(core, request(sessionId, [foreignUser, foreignAssistant, firstInput], firstInput, firstRunId, home));
  expect(first).toMatchObject({ reason: "stop", text: "OFFLINE_CONTINUITY_REPLY" });
  expect(count(JSON.stringify(api.requests[0]?.body), "FOREIGN_CONTEXT_USER_7C31")).toBe(1);
  expect(count(JSON.stringify(api.requests[0]?.body), "FOREIGN_CONTEXT_ASSISTANT_7C31")).toBe(1);

  const warmedBefore = await readNativeSessions(home.providerDataDir);
  expect(warmedBefore).toHaveLength(1);
  expect(count(warmedBefore[0]!.userTexts.join("\n"), "FOREIGN_CONTEXT_USER_7C31")).toBe(1);

  const localAnswer1 = entry("opencode-answer-1", 4, "assistant", "LOCAL_ASSISTANT_ANSWER_1", {
    origin: { provider: providerName, model: offlineModel, runId: firstRunId },
  });
  const secondInput = entry("opencode-input-2", 5, "user", "SECOND_WARM_INPUT_7C31");
  const secondRunId = "opencode-run-2";
  const second = await run(core, request(sessionId, [foreignUser, foreignAssistant, firstInput, localAnswer1, secondInput], secondInput, secondRunId, home));
  expect(second).toMatchObject({ reason: "stop", text: "OFFLINE_CONTINUITY_REPLY" });
  expect(api.requests).toHaveLength(2);

  const warmedAfter = await readNativeSessions(home.providerDataDir);
  expect(warmedAfter.map(({ id }) => id)).toEqual(warmedBefore.map(({ id }) => id));
  expect(count(warmedAfter[0]!.userTexts.join("\n"), "FOREIGN_CONTEXT_USER_7C31")).toBe(1);
  expect(count(warmedAfter[0]!.userTexts.join("\n"), "SECOND_WARM_INPUT_7C31")).toBe(1);

  const changedForeignAssistant = entry("foreign-assistant", 2, "assistant", "FOREIGN_CONTEXT_ASSISTANT_EDITED_7C31", {
    origin: { provider: "windline-claudecode", model: "claude-sonnet-4-5", runId: "foreign-run-1" },
  });
  const localAnswer2 = entry("opencode-answer-2", 6, "assistant", "LOCAL_ASSISTANT_ANSWER_2", {
    origin: { provider: providerName, model: offlineModel, runId: secondRunId },
  });
  const thirdInput = entry("opencode-input-3", 7, "user", "THIRD_DIVERGED_INPUT_7C31");
  const third = await run(core, request(sessionId, [foreignUser, changedForeignAssistant, firstInput, localAnswer1, secondInput, localAnswer2, thirdInput], thirdInput, "opencode-run-3", home));
  expect(third).toMatchObject({ reason: "stop", text: "OFFLINE_CONTINUITY_REPLY" });
  expect(api.requests).toHaveLength(3);
  expect(JSON.stringify(api.requests[2]?.body)).toContain("FOREIGN_CONTEXT_ASSISTANT_EDITED_7C31");

  const restarted = await readNativeSessions(home.providerDataDir);
  expect(restarted).toHaveLength(1);
  expect(restarted[0]!.id).not.toBe(warmedBefore[0]!.id);
  expect(count(restarted[0]!.userTexts.join("\n"), "FOREIGN_CONTEXT_USER_7C31")).toBe(1);
  expectLocalOnly(api);
}, 180_000);

it("returns a readable native compaction and resumes the matching marker in the same session", async () => {
  clearProbeEvents();
  const summary = [
    "## Objective",
    "- Continue the deterministic Windline OpenCode integration session.",
    "",
    "## Requirements",
    "- Use the local loopback provider only.",
    "",
    "## Decisions",
    "- Preserve the completed setup turn in the native session.",
    "",
    "## Work State",
    "### Completed",
    "- The setup turn completed.",
    "### Active",
    "- Verify warm continuation after compaction.",
    "### Blocked",
    "- (none)",
    "",
    "## Next Move",
    "1. Continue with the next prompt.",
    "",
    "## Relevant Files",
    "- (none)",
    "",
    "## Important Context",
    "- READABLE_LOOPBACK_COMPACTION_7C31",
  ].join("\n");
  const api = await createLocalOpenAIApi((_request, index) => ({
    type: "text",
    text: index === 1 ? summary : index === 0 ? "COMPACTION_SETUP_ACK" : "WARM_AFTER_COMPACTION_ACK",
  }));
  const { home, core } = await start(api);
  const sessionId = "native-compaction-continuity";
  const input = entry("compact-input", 1, "user", "COMPACTION_SETUP_PROMPT_7C31");
  const runId = "compact-setup-run";
  const setup = await run(core, request(sessionId, [input], input, runId, home));
  expect(setup).toMatchObject({ reason: "stop", text: "COMPACTION_SETUP_ACK" });
  const nativeBeforeCompact = await readNativeSessions(home.providerDataDir);
  expect(nativeBeforeCompact).toHaveLength(1);

  const assistant = entry("compact-assistant", 2, "assistant", "COMPACTION_SETUP_ACK", {
    origin: { provider: providerName, model: offlineModel, runId },
  });
  const beforeCompact = [input, assistant];
  const compactHandoff = handoff(sessionId, beforeCompact, undefined, "compact-setup-run");
  const compacted = await callProbeScope("inference@1", providerName, "compact", {
    handoff: compactHandoff,
    model: offlineModel,
    runId: "native-compact-call",
    workspaceDir: home.workspace,
    trigger: "manual",
  }) as { status: string; report?: CompactionReport };
  expect(compacted.status).toBe("compacted");
  expect(compacted.report).toMatchObject({ owner: "harness", provider: providerName, summary });
  expect(compacted.report?.summary).toContain("## Objective");
  expect(compacted.report?.coversThroughMessageId).toBe(assistant.id);
  expect(JSON.stringify(api.requests[1]?.body)).toContain("You MUST use this format for your response");

  const publicEvents = JSON.stringify(probeEvents());
  expect(publicEvents).toContain('"event":"Compaction"');
  expect(publicEvents).not.toContain(summary);
  expect(publicEvents).not.toContain("COMPACTION_SETUP_PROMPT_7C31");
  expect(publicEvents).not.toContain("COMPACTION_SETUP_ACK");

  const boundary = beforeCompact.findIndex(({ id }) => id === compacted.report!.coversThroughMessageId);
  const tail = beforeCompact.slice(boundary + 1);
  const marker = entry("native-compaction-marker", 1, "assistant", "", {
    kind: "compaction",
    parts: [{
      type: "compaction",
      owner: "harness",
      provider: providerName,
      summary: compacted.report!.summary,
      coversThroughMessageId: compacted.report!.coversThroughMessageId,
    }],
  });
  const orderedTail = tail.map((item, index) => ({ ...item, seq: index + 2 }));
  const nextInput = entry("after-compact-input", orderedTail.length + 2, "user", "POST_COMPACTION_WARM_PROMPT_7C31");
  const next = await run(core, request(sessionId, [marker, ...orderedTail, nextInput], nextInput, "post-compact-run", home));
  expect(next).toMatchObject({ reason: "stop", text: "WARM_AFTER_COMPACTION_ACK" });
  expect(api.requests).toHaveLength(3);

  const native = await readNativeSessions(home.providerDataDir);
  expect(native).toHaveLength(1);
  expect(native[0]!.id).toBe(nativeBeforeCompact[0]!.id);
  expect(count(native[0]!.userTexts.join("\n"), "POST_COMPACTION_WARM_PROMPT_7C31")).toBe(1);
  expectLocalOnly(api);
}, 180_000);

it("rebuilds the full handoff when the cached native session disappears", async () => {
  const api = await createLocalOpenAIApi((_request, index) => ({
    type: "text",
    text: index === 0 ? "MISSING_NATIVE_SETUP_REPLY_7C31" : "MISSING_NATIVE_RECOVERY_REPLY_7C31",
  }));
  const { home, core } = await start(api);
  const sessionId = "missing-native-session-rebuild";
  const firstInput = entry("missing-native-input-1", 1, "user", "MISSING_NATIVE_FIRST_INPUT_7C31");
  const firstRunId = "missing-native-run-1";
  const first = await run(core, request(sessionId, [firstInput], firstInput, firstRunId, home));
  expect(first).toMatchObject({ reason: "stop", text: "MISSING_NATIVE_SETUP_REPLY_7C31" });

  const nativeBefore = await readNativeSessions(home.providerDataDir);
  expect(nativeBefore).toHaveLength(1);
  await unlink(nativeBefore[0]!.databasePath);

  const firstAnswer = entry("missing-native-answer-1", 2, "assistant", "MISSING_NATIVE_PRIOR_ASSISTANT_7C31", {
    origin: { provider: providerName, model: offlineModel, runId: firstRunId },
  });
  const nextInput = entry("missing-native-input-2", 3, "user", "MISSING_NATIVE_NEXT_INPUT_7C31");
  const next = await run(core, request(
    sessionId,
    [firstInput, firstAnswer, nextInput],
    nextInput,
    "missing-native-run-2",
    home,
  ));
  expect(next).toMatchObject({ reason: "stop", text: "MISSING_NATIVE_RECOVERY_REPLY_7C31" });
  expect(api.requests).toHaveLength(2);
  const rebuiltRequest = JSON.stringify(api.requests[1]?.body);
  expect(rebuiltRequest).toContain("MISSING_NATIVE_FIRST_INPUT_7C31");
  expect(rebuiltRequest).toContain("MISSING_NATIVE_PRIOR_ASSISTANT_7C31");
  expect(rebuiltRequest).toContain("MISSING_NATIVE_NEXT_INPUT_7C31");

  const nativeAfter = await readNativeSessions(home.providerDataDir);
  expect(nativeAfter).toHaveLength(1);
  expect(nativeAfter[0]!.id).not.toBe(nativeBefore[0]!.id);
  expectLocalOnly(api);
}, 180_000);

it("validates structured output and delivers a resolved handoff attachment to the loopback provider", async () => {
  const api = await createLocalOpenAIApi((_request, index) => ({
    type: "text",
    text: index === 0 ? '{"ok":true}' : '{"ok":"wrong-type"}',
  }));
  const { home, core } = await start(api);
  const imageBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNg+A8AAQIBAEK+vGgAAAAASUVORK5CYII=",
    "base64",
  );
  const imageBase64 = imageBytes.toString("base64");
  const attachmentId = "offline-attachment-7c31";
  const schema = {
    type: "object",
    properties: { ok: { type: "boolean" } },
    required: ["ok"],
    additionalProperties: false,
  };
  const attachedInput = entry("schema-image-input", 1, "user", "INSPECT_THE_OFFLINE_ATTACHMENT", {
    parts: [
      { type: "text", text: "INSPECT_THE_OFFLINE_ATTACHMENT" },
      {
        type: "attachment_ref",
        attachmentId,
        kind: "image",
        mimeType: "image/png",
        name: "offline.png",
        sizeBytes: imageBytes.length,
      },
    ],
  });
  const reads: string[] = [];
  const valid = await run(core, {
    ...request("schema-attachment-session", [attachedInput], attachedInput, "schema-valid-run", home),
    outputSchema: schema,
  }, {
    attachments: {
      async read(id) {
        reads.push(id);
        return { data: imageBase64, mimeType: "image/png" };
      },
    },
  });
  expect(valid).toMatchObject({ reason: "stop", structuredOutput: { ok: true } });
  expect(reads).toEqual([attachmentId]);
  const inputImages = findInputImages(api.requests[0]?.body);
  expect(inputImages.length).toBeGreaterThan(0);
  const deliveredImageBytes = inputImages.flatMap((value) => dataUriBytes(value));
  expect(deliveredImageBytes.some((value) => value.equals(imageBytes))).toBe(true);
  expect(JSON.stringify(api.requests[0]?.body)).toContain("INSPECT_THE_OFFLINE_ATTACHMENT");
  expect(JSON.stringify(api.requests[0]?.body)).toContain("required");
  expect(JSON.stringify(api.requests[0]?.body)).toContain("additionalProperties");

  const invalidInput = entry("schema-invalid-input", 1, "user", "RETURN_INVALID_SCHEMA_OUTPUT");
  const invalid = await run(core, {
    ...request("schema-invalid-session", [invalidInput], invalidInput, "schema-invalid-run", home),
    outputSchema: schema,
  });
  expect(invalid).toMatchObject({ reason: "error", error: { code: "provider_error" } });
  expect(api.requests).toHaveLength(2);
  expectLocalOnly(api);
}, 180_000);

async function start(api: LocalOpenAIApi): Promise<{ home: WindlineHome; core: Awaited<ReturnType<typeof startCore>> }> {
  apis.push(api);
  const home = await createWindlineHome({
    config: offlineConfig(api.baseURL),
    installProbe: {},
  });
  homes.push(home);
  await grantAgentAndProviderPermissions(home.home, ["integration-probe"]);
  const core = await startCore({ home: home.home, log: () => {}, scopeCallTimeoutMs: 60_000 });
  cores.push(core);
  return { home, core };
}

async function run(
  core: Awaited<ReturnType<typeof startCore>>,
  requestValue: InferenceRunRequest,
  options?: InferenceRunOptions,
): Promise<InferenceRunResult> {
  expect(core.providers("inference@1")).toContain(providerName);
  return await callProbeScope("inference@1", providerName, "run", requestValue, options) as InferenceRunResult;
}

function request(
  sessionId: string,
  entries: HandoffEntry[],
  input: HandoffEntry,
  runId: string,
  home: WindlineHome,
): InferenceRunRequest {
  const previousEntry = entries.slice(0, -1).filter((item) => item.role === "assistant").at(-1);
  return {
    runId,
    model: offlineModel,
    workspaceDir: home.workspace,
    handoff: handoff(sessionId, entries, input.id, runId, previousEntry),
  };
}

function handoff(
  sessionId: string,
  entries: HandoffEntry[],
  inputId: string | undefined,
  runId: string,
  previousEntry?: HandoffEntry,
): ContextHandoff {
  return {
    version: 1,
    sessionId,
    runId,
    target: { provider: providerName, model: offlineModel },
    ...(previousEntry ? {
      previous: {
        provider: previousEntry.origin?.provider ?? "windline-claudecode",
        model: previousEntry.origin?.model ?? "claude-sonnet-4-5",
        ...(previousEntry.origin?.runId ? { runId: previousEntry.origin.runId } : {}),
        lastEntryId: previousEntry.id,
        providerChanged: (previousEntry.origin?.provider ?? "windline-claudecode") !== providerName,
        modelChanged: (previousEntry.origin?.provider ?? "windline-claudecode") !== providerName ||
          (previousEntry.origin?.model ?? "claude-sonnet-4-5") !== offlineModel,
      },
    } : {}),
    entries,
    ...(inputId ? { input: { fromEntryId: inputId } } : {}),
    tools: [],
    systemPromptHash: "offline-integration-system-prompt-v1",
  };
}

function entry(
  id: string,
  seq: number,
  role: InferenceMessageRole,
  text: string,
  options: {
    origin?: HandoffEntry["origin"];
    kind?: HandoffEntry["kind"];
    parts?: HandoffEntry["parts"];
  } = {},
): HandoffEntry {
  const kind = options.kind ?? "message";
  const parts = options.parts ?? [{ type: "text" as const, text }];
  const status = "completed" as const;
  const hashInput = { role, kind, status, untrusted: false, parts };
  return {
    id,
    seq,
    role,
    kind,
    status,
    parts,
    hash: createHash("sha256").update(canonicalJson(hashInput)).digest("hex"),
    ...(options.origin ? { origin: options.origin } : {}),
    createdAt: Date.now(),
  };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isRecord(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

function count(text: string, search: string): number {
  return text.split(search).length - 1;
}

function expectLocalOnly(api: LocalOpenAIApi): void {
  for (const request of api.requests) {
    const target = new URL(request.url, api.baseURL);
    expect(target.hostname).toBe("127.0.0.1");
    expect(target.port).toBe(new URL(api.baseURL).port);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function findInputImages(value: unknown, found: Record<string, unknown>[] = []): Record<string, unknown>[] {
  if (Array.isArray(value)) {
    for (const item of value) findInputImages(item, found);
    return found;
  }
  if (!isRecord(value)) return found;
  if (value.type === "input_image") found.push(value);
  for (const item of Object.values(value)) findInputImages(item, found);
  return found;
}

function dataUriBytes(value: unknown, found: Buffer[] = []): Buffer[] {
  if (Array.isArray(value)) {
    for (const item of value) dataUriBytes(item, found);
    return found;
  }
  if (typeof value === "string") {
    const match = /^data:[^;,]+;base64,([A-Za-z0-9+/]+={0,2})$/i.exec(value);
    if (match) found.push(Buffer.from(match[1]!, "base64"));
    return found;
  }
  if (isRecord(value)) for (const item of Object.values(value)) dataUriBytes(item, found);
  return found;
}
