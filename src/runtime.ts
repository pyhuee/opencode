import { INFERENCE_ERROR_CODES, inferencePermissions } from "@windline/sdk";
import type {
  CallInfo,
  CompactionReport,
  InferenceCompactOptions,
  InferenceCompactRequest,
  InferenceCompactResult,
  InferenceRunEndSummary,
  InferenceRunOptions,
  InferenceRunRequest,
  InferenceRunResult,
  InferenceScopeProvider,
  InferenceStreamEvent,
  InferenceToolSpec,
  ModelInfo,
  PluginContext,
  ProviderCapabilities,
  ReasoningEffort,
  SettingsPatch,
  ToolResult,
} from "@windline/sdk";
import { resolveAuth } from "./auth.js";
import { OpenCodeError, toInferenceError } from "./errors.js";
import { runIsolated, terminateAllChildren } from "./process.js";
import type { Job, NativeTool, Reply } from "./protocol.js";
import { withSession, type PreparedSession } from "./session.js";
import { compileSchema, readToolSpecs, validateCompactRequest, validateRequest, validateRunResult, validateToolResult } from "./validation.js";
import { systemPromptFor } from "./handoff.js";

export const PROVIDER = "windline-opencode";
const EDITABLE_FIELDS = ["/model", "/effort", "/fast", "/maxOutputTokens"] as const;

type RuntimeConfig = {
  allowNativeTools?: boolean;
  disabledTools?: string[];
  handoffTokenCap?: number;
  sessionCacheTtlDays?: number;
};

function safeCallback(callback: InferenceRunOptions["onEvent"], event: InferenceStreamEvent): void {
  try { callback?.(event); } catch { /* Consumer callbacks cannot interrupt a run. */ }
}

function runEndSummary(result: InferenceRunResult): InferenceRunEndSummary {
  return {
    reason: result.reason,
    ...(result.effortUsed ? { effortUsed: result.effortUsed } : {}),
    ...(result.usage ? { usage: result.usage } : {}),
    ...(result.compactions?.length ? { compactionCount: result.compactions.length } : {}),
    ...(result.error ? {
      error: {
        code: result.error.code,
        retryable: result.error.retryable,
        ...(result.error.retryAfterMs !== undefined ? { retryAfterMs: result.error.retryAfterMs } : {}),
      },
    } : {}),
  };
}

function waitForAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new OpenCodeError("cancelled", "The OpenCode request was cancelled."));
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", abort);
    const abort = () => {
      cleanup();
      reject(new OpenCodeError("cancelled", "The OpenCode request was cancelled."));
    };
    signal.addEventListener("abort", abort, { once: true });
    promise.then((value) => { cleanup(); resolve(value); }, (error: unknown) => { cleanup(); reject(error); });
  });
}

async function drainPendingToolCalls(pending: Set<Promise<void>>): Promise<void> {
  while (pending.size > 0) await Promise.allSettled([...pending]);
}

function permissionError(permission: string): OpenCodeError {
  return new OpenCodeError("permission_denied", `Permission denied: ${permission}.`);
}

function configFrom(context: PluginContext): RuntimeConfig {
  const config = context.config as RuntimeConfig;
  return {
    allowNativeTools: config.allowNativeTools,
    disabledTools: config.disabledTools,
    ...(config.handoffTokenCap === undefined ? {} : { handoffTokenCap: config.handoffTokenCap }),
    ...(config.sessionCacheTtlDays === undefined ? {} : { sessionCacheTtlDays: config.sessionCacheTtlDays }),
  };
}

export function modelsFromReply(reply: Reply): ModelInfo[] {
  if (reply.kind !== "models") throw new OpenCodeError("provider_error", "The OpenCode worker returned the wrong result for model discovery.");
  const seen = new Set<string>();
  return reply.models.map((model) => {
    const provider = model.provider.trim();
    const rawId = model.id.trim();
    const segments = rawId.split("/");
    if (provider !== PROVIDER || segments.length < 2 || segments.some((segment) => !segment) || /\s/.test(rawId)) {
      throw new OpenCodeError("provider_error", "OpenCode returned a model id outside provider/model form.");
    }
    if (seen.has(rawId)) throw new OpenCodeError("provider_error", "OpenCode returned duplicate model ids.");
    seen.add(rawId);
    return { ...model, provider, id: rawId };
  });
}

function validateModelId(value: string): void {
  const separator = value.indexOf("/");
  const variantAt = value.indexOf("#", separator + 1);
  const modelPath = variantAt < 0 ? value.slice(separator + 1) : value.slice(separator + 1, variantAt);
  const variant = variantAt < 0 ? undefined : value.slice(variantAt + 1);
  if (separator < 1 || !modelPath || modelPath.split("/").some((segment) => !segment) || /\s/.test(value) ||
      (variantAt >= 0 && (!variant || variant.includes("#")))) {
    throw new OpenCodeError("invalid_request", "OpenCode model ids must use provider/model form.");
  }
}

function modelWithoutVariant(model: string): string {
  const variantAt = model.indexOf("#");
  return variantAt < 0 ? model : model.slice(0, variantAt);
}

function errorResult(error: unknown, signalAborted = false): InferenceRunResult {
  const mapped = toInferenceError(error, signalAborted);
  return mapped.code === "cancelled"
    ? { reason: "cancelled", text: "" }
    : { reason: "error", text: "", error: mapped };
}

function withConfig(config: RuntimeConfig): RuntimeConfig {
  return {
    ...(config.handoffTokenCap === undefined ? {} : { handoffTokenCap: config.handoffTokenCap }),
    ...(config.sessionCacheTtlDays === undefined ? {} : { sessionCacheTtlDays: config.sessionCacheTtlDays }),
  };
}

function modelCount(req: InferenceRunRequest): number {
  return req.handoff?.entries.length ?? req.messages?.length ?? 0;
}

function validToolFailure(code: ToolResult["errorCode"], message: string, cancelled = false): ToolResult {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
    ...(code ? { errorCode: code } : {}),
    ...(cancelled ? { cancelled: true } : {}),
  };
}

export class OpenCodeRuntime {
  private context?: PluginContext;
  private config: RuntimeConfig = {};
  private disableOpenCodeTools = false;
  private handoffTokenCapOverride?: number;
  private acceptingRuns = true;
  private closed = false;
  private nativeRegistry?: Promise<NativeTool[]>;
  private readonly activeControllers = new Set<AbortController>();
  private readonly parentAbortHandlers = new Map<AbortController, () => void>();

  async open(context: PluginContext): Promise<void> {
    this.context = context;
    this.config = structuredClone(configFrom(context));
    this.nativeRegistry = undefined;
    this.closed = false;
  }

  settingsValues(): { handoffTokenCap: number; handoffTokenCapDefault: number; enabled: boolean; disableOpenCodeTools: boolean } {
    return {
      handoffTokenCap: this.handoffTokenCapOverride ?? this.config.handoffTokenCap ?? 16_000,
      handoffTokenCapDefault: this.config.handoffTokenCap ?? 16_000,
      enabled: this.acceptingRuns,
      disableOpenCodeTools: this.disableOpenCodeTools,
    };
  }

  applySettings(patch: SettingsPatch): void {
    if (Object.keys(patch).some((key) => key !== "handoffTokenCap" && key !== "enabled" && key !== "disableOpenCodeTools")) {
      throw new TypeError("Unsupported runtime setting.");
    }
    if (Object.hasOwn(patch, "handoffTokenCap") && patch.handoffTokenCap !== undefined &&
      (typeof patch.handoffTokenCap !== "number" || !Number.isSafeInteger(patch.handoffTokenCap) || patch.handoffTokenCap < 1_024 || patch.handoffTokenCap > 64_000)) {
      throw new TypeError("Invalid handoff token cap.");
    }
    if (Object.hasOwn(patch, "enabled") && patch.enabled !== undefined && typeof patch.enabled !== "boolean") {
      throw new TypeError("Invalid enabled setting.");
    }
    if (Object.hasOwn(patch, "handoffTokenCap")) {
      this.handoffTokenCapOverride = patch.handoffTokenCap === undefined ? undefined : patch.handoffTokenCap as number;
    }
    if (Object.hasOwn(patch, "disableOpenCodeTools")) {
      if (patch.disableOpenCodeTools !== undefined && typeof patch.disableOpenCodeTools !== "boolean") throw new TypeError("Invalid tool setting.");
      this.disableOpenCodeTools = patch.disableOpenCodeTools === true;
    }
    if (Object.hasOwn(patch, "enabled")) {
      this.acceptingRuns = patch.enabled === undefined ? true : patch.enabled as boolean;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const controller of this.activeControllers) controller.abort();
    await terminateAllChildren();
  }

  private warn(message: string): void {
    try { this.context?.log(message); } catch { /* Diagnostics must not interrupt a run. */ }
  }

  scope(): InferenceScopeProvider {
    return {
      getCapabilities: async (call: CallInfo) => this.getCapabilities(call),
      listModels: async (call: CallInfo) => this.listModels(call),
      run: async (call: CallInfo, req: InferenceRunRequest, opts?: InferenceRunOptions) => this.run(call, req, opts ?? {}),
      compact: async (call: CallInfo, req: InferenceCompactRequest, opts?: InferenceCompactOptions) => this.compact(call, req, opts ?? {}),
    };
  }

  async cliModels(): Promise<ModelInfo[]> {
    this.requireReady();
    const controller = this.makeController();
    try {
      const auth = await waitForAbort(resolveAuth(this.context!), controller.signal);
      const reply = await runIsolated({ kind: "models", auth }, {
        dataDir: this.context!.dataDir,
        signal: controller.signal,
        onMessage: () => undefined,
      });
      return modelsFromReply(reply);
    } catch (error) {
      throw this.asError(error, controller.signal.aborted);
    } finally {
      this.releaseController(controller);
    }
  }

  private async discoverNativeTools(): Promise<NativeTool[]> {
    const controller = this.makeController();
    try {
      const reply = await runIsolated({ kind: "tools" }, {
        dataDir: this.context!.dataDir,
        signal: controller.signal,
        onMessage: () => undefined,
      });
      if (reply.kind !== "tools") throw new OpenCodeError("provider_error", "Invalid OpenCode tool registry.");
      return reply.tools;
    } finally {
      this.releaseController(controller);
    }
  }

  private async enabledNativeTools(): Promise<NativeTool[]> {
    if (this.disableOpenCodeTools || this.config.allowNativeTools !== true) return [];
    this.nativeRegistry ??= this.discoverNativeTools().catch((error) => {
      this.nativeRegistry = undefined;
      throw error;
    });
    const tools = await this.nativeRegistry;
    return tools.filter(({ name }) => !this.config.disabledTools?.includes(name));
  }

  private async getCapabilities(call: CallInfo): Promise<ProviderCapabilities> {
    try {
      this.requireReady();
      this.requirePermission(call, inferencePermissions.modelsRead);
      const enabled = await this.enabledNativeTools();
      return {
        provider: PROVIDER,
        label: "OpenCode",
        supportsStreaming: true,
        supportsTools: true,
        supportsStructuredOutput: true,
        supportsImages: true,
        canDisableNativeTools: true,
        nativeToolsDisabled: enabled.length === 0,
        unmediatedNativeTools: enabled.map(({ name }) => ({ name, canDisable: true, enabledByDefault: false })),
        triggersOwnCompaction: false,
        exposesCompactionBoundary: true,
        supportsNativeCompaction: true,
      };
    } catch (error) {
      throw this.asError(error);
    }
  }

  private async listModels(call: CallInfo): Promise<ModelInfo[]> {
    let controller: AbortController | undefined;
    try {
      this.requireReady();
      this.requirePermission(call, inferencePermissions.modelsRead);
      controller = this.makeController();
      const auth = await waitForAbort(resolveAuth(this.context!), controller.signal);
      const reply = await runIsolated({ kind: "models", auth }, {
        dataDir: this.context!.dataDir,
        signal: controller.signal,
        onMessage: () => undefined,
      });
      return modelsFromReply(reply);
    } catch (error) {
      throw this.asError(error, controller?.signal.aborted);
    } finally {
      if (controller) this.releaseController(controller);
    }
  }

  private async run(call: CallInfo, original: InferenceRunRequest, options: InferenceRunOptions): Promise<InferenceRunResult> {
    const started = performance.now();
    let settled = false;
    let controller: AbortController | undefined;
    const partialText: string[] = [];
    const partialReasoning: string[] = [];
    const pendingToolCalls = new Set<Promise<void>>();
    let lastUsage: import("@windline/sdk").TokenUsage | undefined;
    const eventOptions: InferenceRunOptions = {
      ...options,
      onEvent: (event) => {
        if (settled) return;
        if (event.type === "text_delta") partialText.push(event.text);
        if (event.type === "reasoning_delta") partialReasoning.push(event.text);
        if (event.type === "usage") lastUsage = event.usage;
        safeCallback(options.onEvent, event);
      },
    };
    const finish = (result: InferenceRunResult): InferenceRunResult => {
      if (settled) return result;
      settled = true;
      if (result.reason === "error") {
        const code = result.error?.code;
        const category = typeof code === "string" && Object.hasOwn(INFERENCE_ERROR_CODES, code) ? code : "unknown";
        // Only correlate Windline-generated UUIDs. Callers can supply arbitrary strings.
        const id = original?.runId;
        const run = typeof id === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id) ? ` run=${id}` : "";
        this.warn(`Inference failed${run} code=${category} retryable=${result.error?.retryable === true} elapsedMs=${Math.round(performance.now() - started)}`);
      }
      safeCallback(options.onEvent, {
        type: "finish",
        reason: result.reason,
        ...(result.effortUsed ? { effortUsed: result.effortUsed } : {}),
        ...(result.structuredOutput === undefined ? {} : { structuredOutput: result.structuredOutput }),
        ...(result.usage ? { usage: result.usage } : {}),
        ...(result.error ? { error: result.error } : {}),
      });
      return result;
    };

    if (options.signal?.aborted) return finish({ reason: "cancelled", text: "" });
    try {
      this.requireReady();
      const toolSpecs = readToolSpecs(options.tools);
      validateRequest(original, options, toolSpecs);
      validateModelId(original.model);
      this.requirePermission(call, inferencePermissions.run, original.delegation);
      this.requirePermission(call, inferencePermissions.providerRun(PROVIDER), original.delegation);
      if (original.allowNativeTools === true) this.requirePermission(call, inferencePermissions.nativeToolsUse, original.delegation);
      if (!this.acceptingRuns) throw new OpenCodeError("provider_unavailable", "New OpenCode inference runs are disabled in provider settings.");
      if (options.signal?.aborted) return finish({ reason: "cancelled", text: "" });
      controller = this.makeController(options.signal);
      const compiledTools = new Map(toolSpecs.map((spec) => [spec.name, compileSchema(spec.inputSchema)]));
      const outputValidator = original.outputSchema ? compileSchema(original.outputSchema) : undefined;
      const event: Record<string, unknown> = {
        provider: PROVIDER,
        ...(original.runId ? { runId: original.runId } : {}),
        caller: call.caller,
        ...(original.ownerUserId ? { ownerUserId: original.ownerUserId } : {}),
        model: original.model,
        ...(original.effort ? { effort: original.effort } : {}),
        ...(original.fast === undefined ? {} : { fast: original.fast }),
        ...(original.maxOutputTokens === undefined ? {} : { maxOutputTokens: original.maxOutputTokens }),
        messageCount: modelCount(original),
        hasSystemPrompt: Boolean(systemPromptFor(original)),
        hasTools: Boolean(toolSpecs.length || original.handoff?.tools.length),
        hasOutputSchema: Boolean(original.outputSchema),
        allowNativeTools: original.allowNativeTools === true,
      };
      let result: InferenceRunResult | undefined;
      const emitPromise = this.context!.emit("inference@1", "RunStart", event, async (envelope) => {
        if (controller!.signal.aborted) {
          result = { reason: "cancelled", text: "" };
          return runEndSummary(result);
        }
        const data = envelope.data as typeof event;
        const effective: InferenceRunRequest = { ...original, model: String(data.model ?? original.model) };
        if (Object.hasOwn(data, "effort")) effective.effort = data.effort as ReasoningEffort | undefined;
        if (Object.hasOwn(data, "fast")) effective.fast = data.fast as boolean | undefined;
        if (Object.hasOwn(data, "maxOutputTokens")) effective.maxOutputTokens = data.maxOutputTokens as number | undefined;
        try {
          validateRequest(effective, options, toolSpecs);
          validateModelId(effective.model);
          result = await this.executeRun(effective, eventOptions, toolSpecs, compiledTools, outputValidator, controller!.signal, pendingToolCalls);
        } catch (error) {
          result = errorResult(error, controller!.signal.aborted);
        }
        return runEndSummary(result);
      }, { editableFields: EDITABLE_FIELDS });
      let emitted;
      try {
        emitted = await waitForAbort(emitPromise, controller.signal);
      } catch (error) {
        if (controller.signal.aborted) await drainPendingToolCalls(pendingToolCalls);
        result = errorResult(error, controller.signal.aborted);
        return finish({
          ...result,
          text: partialText.join("") || result.text,
          ...(partialReasoning.length ? { reasoning: partialReasoning.join("") } : {}),
          ...(lastUsage ? { usage: lastUsage } : {}),
        });
      }
      if (controller.signal.aborted || this.closed) {
        await drainPendingToolCalls(pendingToolCalls);
        return finish({
          reason: "cancelled",
          text: partialText.join("") || result?.text || "",
          ...(partialReasoning.length ? { reasoning: partialReasoning.join("") } : {}),
          ...(lastUsage ? { usage: lastUsage } : {}),
        });
      }
      if (emitted.cancelled || !result) {
        return finish({ reason: "error", text: "", error: toInferenceError(permissionError("inference.run")) });
      }
      return finish(result);
    } catch (error) {
      if (controller?.signal.aborted) await drainPendingToolCalls(pendingToolCalls);
      const result = errorResult(error, options.signal?.aborted || controller?.signal.aborted);
      return finish({
        ...result,
        text: partialText.join("") || result.text,
        ...(partialReasoning.length ? { reasoning: partialReasoning.join("") } : {}),
        ...(lastUsage ? { usage: lastUsage } : {}),
      });
    } finally {
      if (controller) this.releaseController(controller);
    }

  }

  private async executeRun(
    req: InferenceRunRequest,
    options: InferenceRunOptions,
    toolSpecs: readonly InferenceToolSpec[],
    compiledTools: Map<string, (input: unknown) => boolean>,
    outputValidator: ((value: unknown) => boolean) | undefined,
    signal: AbortSignal,
    pendingToolCalls: Set<Promise<void>>,
  ): Promise<InferenceRunResult> {
    const auth = await waitForAbort(resolveAuth(this.context!, req.model), signal);
    if (signal.aborted) return { reason: "cancelled", text: "" };
    const sessionConfig = withConfig({ ...this.config, handoffTokenCap: this.settingsValues().handoffTokenCap });
    const disableOpenCodeTools = this.disableOpenCodeTools;
    const nativeTools = req.allowNativeTools && options.requestApproval ? await waitForAbort(this.enabledNativeTools(), signal) : [];
    const enabled = nativeTools.map((tool) => tool.name);
    const sessionOptions: InferenceRunOptions = options.tools
      ? { ...options, signal, tools: { list: () => toolSpecs as InferenceToolSpec[], call: options.tools.call.bind(options.tools) } }
      : { ...options, signal };
    let workerStarted = false;
    const compactions: CompactionReport[] = [];
    let text = "";
    let reasoning = "";
    let usage: import("@windline/sdk").TokenUsage | undefined;
    let effortUsed: ReasoningEffort | undefined;

    try {
      const result = await waitForAbort(withSession({
        dataDir: this.context!.dataDir,
        req,
        opts: sessionOptions,
        authKey: auth.fingerprint,
        config: sessionConfig,
        nativeTools: enabled,
        getContextWindow: async () => {
          const reply = await waitForAbort(runIsolated({ kind: "models", auth }, {
            dataDir: this.context!.dataDir,
            signal,
            onMessage: () => undefined,
          }), signal);
          if (reply.kind !== "models") return undefined;
          const modelId = modelWithoutVariant(req.model);
          return modelsFromReply(reply).find((model) => modelWithoutVariant(model.id) === modelId)?.contextWindow;
        },
      }, async (prepared) => {
        const runPrepared = async (session: PreparedSession): Promise<Reply> => {
          if (signal.aborted) throw new OpenCodeError("cancelled", "The OpenCode request was cancelled.");
          if (!session.prompt) throw new OpenCodeError("provider_error", "The OpenCode session did not prepare a prompt.");
          const systemPrompt = systemPromptFor(req);
          const job: Job = {
            kind: "run",
            auth,
            model: req.model,
            ...(req.effort ? { effort: req.effort } : {}),
            ...(req.fast === undefined ? {} : { fast: req.fast }),
            ...(systemPrompt ? { systemPrompt } : {}),
            ...(req.maxOutputTokens === undefined ? {} : { maxOutputTokens: req.maxOutputTokens }),
            ...(req.outputSchema ? { outputSchema: req.outputSchema } : {}),
            tools: toolSpecs as InferenceToolSpec[],
            nativeTools,
            disableOpenCodeTools, disabledTools: this.config.disabledTools,
            prompt: session.prompt,
            ...(session.resume ? { resume: session.resume } : {}),
          };
          workerStarted = true;
          const called = new Set<string>();
          const questions = new Set<string>();
          return runIsolated(job, {
            dataDir: this.context!.dataDir,
            dbPath: session.dbPath,
            workspaceDir: req.workspaceDir,
            signal,
            onMessage: async (message, send) => {
              if (message.type === "event") {
                if (message.event.type === "finish" || message.event.type === "tool_call_start") return;
                if (message.event.type === "tool_call_end" &&
                    (message.event.mediation !== "native" || !enabled.includes(message.event.name) || !called.has(message.event.callId))) return;
                if (message.event.type === "tool_call_end") questions.delete(message.event.callId);
                if (message.event.type === "text_delta") text += message.event.text;
                if (message.event.type === "reasoning_delta") reasoning += message.event.text;
                if (message.event.type === "usage") usage = message.event.usage;
                if (message.event.type === "compaction") {
                  const report = await session.compacted(message.event.report.summary ?? null, message.event.report.usage);
                  compactions.push(report);
                  safeCallback(options.onEvent, { type: "compaction", report });
                  return;
                }
                safeCallback(options.onEvent, message.event);
                return;
              }

              const task = (async () => {
                if (message.type === "question") {
                  let answer: string | undefined;
                  if (questions.has(message.callId) && options.requestUserInput && !signal.aborted) {
                    try {
                      answer = await waitForAbort(options.requestUserInput({
                        toolCallId: message.callId, prompt: message.prompt, options: message.options,
                      }, signal), signal);
                    } catch { /* A cancelled question is dismissed in OpenCode. */ }
                  }
                  send({ type: "answer", callId: message.callId, answer });
                  return;
                }
                if (called.has(message.callId)) throw new OpenCodeError("provider_error", "OpenCode reused a tool call id.");
                called.add(message.callId);
                if (message.type === "approval") {
                  let approved = false;
                  let approvalStarted = false;
                  const validApproval = typeof message.callId === "string" && message.callId.trim().length > 0 &&
                    typeof message.name === "string" && message.name.trim().length > 0 &&
                    typeof message.input === "object" && message.input !== null && !Array.isArray(message.input);
                  if (validApproval && enabled.includes(message.name) && options.requestApproval && !signal.aborted) {
                    safeCallback(options.onEvent, {
                      type: "tool_call_start", callId: message.callId, name: message.name, input: message.input, mediation: "native",
                    });
                    approvalStarted = true;
                    try {
                      approved = await waitForAbort(options.requestApproval({
                        toolCallId: message.callId,
                        prompt: `Allow OpenCode to use ${message.name}?\n${JSON.stringify(message.input)}`,
                        metadata: { provider: PROVIDER, toolName: message.name, nativeTool: message.name },
                      }, signal), signal);
                    } catch {
                      approved = false;
                    }
                  }
                  // A rejected ACP permission can interrupt the turn before tool completion.
                  if (approved !== true && approvalStarted && !signal.aborted) {
                    safeCallback(options.onEvent, {
                      type: "tool_call_end", callId: message.callId, name: message.name, mediation: "native",
                      result: validToolFailure("TOOL_PERMISSION_DENIED", "Windline denied this native tool call."),
                    });
                  }
                  if (approved === true && message.name === "question") questions.add(message.callId);
                  send({ type: "decision", callId: message.callId, approved: approved === true && !signal.aborted });
                  return;
                }
                const spec = toolSpecs.find((item) => item.name === message.name);
                const validator = compiledTools.get(message.name);
                safeCallback(options.onEvent, {
                  type: "tool_call_start",
                  callId: message.callId,
                  name: message.name,
                  input: message.input,
                  mediation: "windline",
                });
                let toolResult: ToolResult;
                if (!spec || !validator) {
                  toolResult = validToolFailure("TOOL_NOT_FOUND", "The requested Windline tool is unavailable.");
                } else if (!validator(message.input)) {
                  toolResult = validToolFailure("TOOL_INVALID_INPUT", "The tool input did not match its schema.");
                } else if (!options.tools) {
                  toolResult = validToolFailure("TOOL_NOT_FOUND", "No Windline tool bridge is available.");
                } else if (signal.aborted) {
                  toolResult = validToolFailure("TOOL_RUN_CANCELLED", "The tool call was cancelled.", true);
                } else {
                  try {
                    const callPromise = Promise.resolve(options.tools.call(message.callId, message.name, message.input, signal));
                    toolResult = await waitForAbort(callPromise, signal);
                  } catch {
                    if (!signal.aborted) this.warn("Tool bridge call failed.");
                    toolResult = signal.aborted
                      ? validToolFailure("TOOL_RUN_CANCELLED", "The tool call was cancelled.", true)
                      : validToolFailure("TOOL_EXECUTION_ERROR", "The tool call failed.");
                  }
                  try { validateToolResult(toolResult); }
                  catch { toolResult = validToolFailure("TOOL_INVALID_OUTPUT", "The tool returned an invalid result."); }
                }
                safeCallback(options.onEvent, {
                  type: "tool_call_end",
                  callId: message.callId,
                  name: message.name,
                  mediation: "windline",
                  result: toolResult,
                });
                send({ type: "result", callId: message.callId, result: toolResult });
              })();
              pendingToolCalls.add(task);
              try { await task; }
              finally { pendingToolCalls.delete(task); }
            },
          });
        };

        let activeSession = prepared;
        try {
          let reply = await runPrepared(activeSession);
          if (reply.kind === "missing") {
            this.warn("Native session missing. Retrying with handoff history.");
            activeSession = await activeSession.fallback();
            reply = await runPrepared(activeSession);
            if (reply.kind === "missing") throw new OpenCodeError("provider_error", "OpenCode could not restore the session after a fresh start.");
          }
          if (reply.kind !== "run") throw new OpenCodeError("provider_error", "The OpenCode worker returned the wrong result for an inference run.");
          validateRunResult(reply.result, req.outputSchema, outputValidator);
          effortUsed = reply.result.effortUsed;
          usage = reply.result.usage ?? usage;
          if (reply.result.reason === "stop" || reply.result.reason === "length") {
            await activeSession.commit(reply.nativeId, reply.result.usage?.contextTokens, reply.contextWindow);
          } else {
            await activeSession.invalidate();
          }
          const combinedCompactions = [...(reply.result.compactions ?? [])];
          for (const report of compactions) {
            if (!combinedCompactions.some((item) => item.coversThroughMessageId === report.coversThroughMessageId && item.summary === report.summary)) combinedCompactions.push(report);
          }
          return {
            ...reply.result,
            ...(effortUsed ? { effortUsed } : {}),
            ...(usage ? { usage } : {}),
            ...(combinedCompactions.length ? { compactions: combinedCompactions } : {}),
          };
        } catch (error) {
          if (workerStarted) await activeSession.invalidate().catch(() => this.warn("Session cache invalidation failed."));
          throw error;
        }
      }), signal);
      return result;
    } catch (error) {
      return {
        ...errorResult(error, signal.aborted),
        text,
        ...(reasoning ? { reasoning } : {}),
        ...(usage ? { usage } : {}),
      };
    }
  }

  private async compact(call: CallInfo, req: InferenceCompactRequest, options: InferenceCompactOptions): Promise<InferenceCompactResult> {
    let controller: AbortController | undefined;
    try {
      this.requireReady();
      validateCompactRequest(req);
      validateModelId(req.model);
      this.requirePermission(call, inferencePermissions.run);
      this.requirePermission(call, inferencePermissions.providerRun(PROVIDER));
      controller = this.makeController(options.signal);
      const auth = await waitForAbort(resolveAuth(this.context!, req.model), controller.signal);
      const result = await waitForAbort(withSession({
        dataDir: this.context!.dataDir,
        req,
        opts: { signal: controller.signal },
        authKey: auth.fingerprint,
        config: withConfig({ ...this.config, handoffTokenCap: this.settingsValues().handoffTokenCap }),
        nativeTools: (await waitForAbort(this.enabledNativeTools(), controller.signal)).map((tool) => tool.name),
      }, async (session) => {
        if (!session.resume) return { status: "unavailable" } as const;
        try {
          const reply = await runIsolated({ kind: "compact", auth, disableOpenCodeTools: this.disableOpenCodeTools, disabledTools: this.config.disabledTools, model: req.model, resume: session.resume }, {
            dataDir: this.context!.dataDir,
            dbPath: session.dbPath,
            workspaceDir: req.workspaceDir,
            signal: controller!.signal,
            onMessage: (message, send) => {
              if (message.type === "approval") send({ type: "decision", callId: message.callId, approved: false });
              if (message.type === "call") {
                send({ type: "result", callId: message.callId, result: validToolFailure("TOOL_NOT_FOUND", "Tools are disabled during compaction.") });
              }
            },
          });
          if (reply.kind === "missing") {
            await session.invalidate();
            return { status: "unavailable" } as const;
          }
          if (reply.kind !== "compact") throw new OpenCodeError("provider_error", "The OpenCode worker returned the wrong result for compaction.");
          const report = await session.compacted(reply.summary, reply.usage);
          const event = {
            owner: report.owner,
            provider: report.provider,
            ...(req.runId ? { runId: req.runId } : {}),
            caller: call.caller,
            ...(req.ownerUserId ? { ownerUserId: req.ownerUserId } : {}),
            coversThroughMessageId: report.coversThroughMessageId,
            ...(report.tokensBefore === undefined ? {} : { tokensBefore: report.tokensBefore }),
            ...(report.tokensAfter === undefined ? {} : { tokensAfter: report.tokensAfter }),
            ...(report.usage ? { usage: report.usage } : {}),
          };
          await this.context!.emit("inference@1", "Compaction", event);
          return { status: "compacted", report } as const;
        } catch (error) {
          await session.invalidate().catch(() => this.warn("Session cache invalidation failed."));
          throw error;
        }
      }), controller.signal);
      return result;
    } catch (error) {
      throw this.asError(error, controller?.signal.aborted);
    } finally {
      if (controller) this.releaseController(controller);
    }
  }

  private requirePermission(call: CallInfo, permission: string, delegation?: string): void {
    if (delegation) {
      try { this.context!.tokens.verifyDelegation(delegation, { expectedPlugin: this.context!.name }); }
      catch { throw new OpenCodeError("permission_denied", "The inference delegation is invalid for this provider."); }
    }
    const result = delegation
      ? this.context!.permissions.check({ permission, delegation, caller: call.caller })
      : this.context!.permissions.check({ permission, principal: call.caller });
    if (!result.allowed) throw permissionError(permission);
  }

  private requireReady(): void {
    if (!this.context) throw new OpenCodeError("provider_unavailable", "The OpenCode provider has not initialized.");
    if (this.closed) throw new OpenCodeError("provider_unavailable", "The OpenCode provider is shutting down.");
  }

  private makeController(parent?: AbortSignal): AbortController {
    const controller = new AbortController();
    if (parent?.aborted) controller.abort();
    else if (parent) {
      const abort = () => controller.abort();
      parent.addEventListener("abort", abort, { once: true });
      this.parentAbortHandlers.set(controller, () => parent.removeEventListener("abort", abort));
    }
    this.activeControllers.add(controller);
    return controller;
  }

  private releaseController(controller: AbortController): void {
    this.activeControllers.delete(controller);
    this.parentAbortHandlers.get(controller)?.();
    this.parentAbortHandlers.delete(controller);
  }

  private asError(error: unknown, signalAborted = false): OpenCodeError {
    const mapped = toInferenceError(error, signalAborted);
    return new OpenCodeError(mapped.code, mapped.message, mapped.retryable, mapped.providerCode, mapped.retryAfterMs);
  }
}
