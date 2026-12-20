import Ajv2020 from "ajv/dist/2020.js";
import type {
  HandoffEntryPart,
  InferenceError,
  InferenceCompactRequest,
  InferenceMessageRole,
  InferenceRunOptions,
  InferenceRunRequest,
  InferenceRunResult,
  InferenceStreamEvent,
  InferenceToolSpec,
} from "@windline/sdk";
import { OpenCodeError } from "./errors.js";
import type { FromChild, Reply } from "./protocol.js";

const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const ROLES = new Set<InferenceMessageRole>(["user", "assistant", "system", "tool"]);
const FINISH_REASONS = new Set(["stop", "length", "cancelled", "error"]);
const INFERENCE_ERROR_CODE_SET = new Set([
  "context_overflow", "rate_limit", "auth", "permission_denied", "model_not_found",
  "invalid_request", "cancelled", "provider_unavailable", "provider_error",
]);
const TOOL_ERROR_CODES = new Set([
  "TOOL_NOT_FOUND", "TOOL_INVALID_INPUT", "TOOL_INVALID_OUTPUT", "TOOL_RUN_CANCELLED", "TOOL_PERMISSION_DENIED",
  "TOOL_TIMEOUT", "TOOL_ABORTED", "TOOL_EXECUTION_ERROR", "TOOL_PROVIDER_UNLOADED", "TOOL_PROVIDER_KIA",
  "TOOL_PROVIDER_MIA", "TOOL_OUTCOME_UNKNOWN",
]);
const MIME_TYPE = /^[\w.+-]+\/[\w.+-]+$/;
const BASE64_CHAR = new Uint8Array(128);
for (let c = 65; c <= 90; c++) BASE64_CHAR[c] = 1; // A-Z
for (let c = 97; c <= 122; c++) BASE64_CHAR[c] = 1; // a-z
for (let c = 48; c <= 57; c++) BASE64_CHAR[c] = 1; // 0-9
BASE64_CHAR[43] = 1; // +
BASE64_CHAR[47] = 1; // /

const sharedAjv = new Ajv2020({ allErrors: false, strict: false, validateFormats: false });
const MAX_SCHEMA_CACHE_ENTRIES = 512;
const schemaValidatorCache = new Map<string, (value: unknown) => boolean>();

function invalidRequest(): never {
  throw new OpenCodeError("invalid_request", "The inference request is malformed.");
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isBase64(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const len = value.length;
  if (len === 0) return true;
  if ((len & 3) !== 0) return false;
  let end = len;
  if (value.charCodeAt(len - 1) === 61) {
    end = len - 1;
    if (value.charCodeAt(len - 2) === 61) end = len - 2;
  }
  for (let i = 0; i < end; i++) {
    const code = value.charCodeAt(i);
    if (code >= 128 || BASE64_CHAR[code] !== 1) return false;
  }
  return true;
}

function isMimeType(value: unknown): value is string {
  return typeof value === "string" && MIME_TYPE.test(value);
}

function requireString(value: unknown): asserts value is string {
  if (!isString(value)) invalidRequest();
}

function requireBoolean(value: unknown): void {
  if (typeof value !== "boolean") invalidRequest();
}

function validateToolResultPart(value: unknown): void {
  if (!isObject(value) || typeof value.type !== "string") invalidRequest();
  if (value.type === "text") {
    if (typeof value.text !== "string") invalidRequest();
  } else if (value.type === "image") {
    if (!isBase64(value.data) || !isMimeType(value.mimeType)) invalidRequest();
  } else if (value.type === "resource") {
    if (!isString(value.uri)) invalidRequest();
    if (value.text !== undefined && typeof value.text !== "string") invalidRequest();
    if (value.mimeType !== undefined && !isMimeType(value.mimeType)) invalidRequest();
  } else invalidRequest();
}

function validateCompactionPart(value: Record<string, unknown>): void {
  if (value.owner !== "plugin" && value.owner !== "harness") invalidRequest();
  if (value.owner === "harness") requireString(value.provider);
  if (value.ownerPluginId !== undefined) requireString(value.ownerPluginId);
  if (value.summary !== undefined && value.summary !== null && typeof value.summary !== "string") invalidRequest();
  requireString(value.coversThroughMessageId);
}

function validateMessagePart(value: unknown, handoff: boolean): void {
  if (!isObject(value) || typeof value.type !== "string") invalidRequest();
  switch (value.type) {
    case "text":
    case "reasoning":
      if (typeof value.text !== "string") invalidRequest();
      return;
    case "image":
    case "file":
      if (handoff || !isBase64(value.data) || !isMimeType(value.mimeType)) invalidRequest();
      if (value.name !== undefined && typeof value.name !== "string") invalidRequest();
      return;
    case "attachment_ref":
      if (!handoff || !isString(value.attachmentId) || (value.kind !== "image" && value.kind !== "file") ||
          !isMimeType(value.mimeType) || typeof value.sizeBytes !== "number" || !Number.isFinite(value.sizeBytes) || value.sizeBytes < 0) invalidRequest();
      if (value.name !== undefined && typeof value.name !== "string") invalidRequest();
      if ((value.kind === "image") !== (value.mimeType as string).toLowerCase().startsWith("image/")) invalidRequest();
      return;
    case "tool_call":
      requireString(value.callId);
      requireString(value.name);
      if (value.mediation !== undefined && value.mediation !== "windline" && value.mediation !== "native") invalidRequest();
      return;
    case "tool_result":
      requireString(value.callId);
      requireString(value.name);
      if (!Array.isArray(value.content)) invalidRequest();
      for (const part of value.content) validateToolResultPart(part);
      if (value.isError !== undefined) requireBoolean(value.isError);
      if (value.cancelled !== undefined) requireBoolean(value.cancelled);
      if (value.errorCode !== undefined && !isString(value.errorCode)) invalidRequest();
      return;
    case "compaction":
      validateCompactionPart(value);
      return;
    default:
      invalidRequest();
  }
}

function validateToolSpecs(value: unknown): asserts value is InferenceToolSpec[] {
  if (!Array.isArray(value)) invalidRequest();
  const names = new Set<string>();
  for (const spec of value) {
    if (!isObject(spec) || !isString(spec.name) || spec.name.trim() !== spec.name || spec.name.length > 256 || /[\u0000-\u001f\u007f]/.test(spec.name) || names.has(spec.name) || typeof spec.description !== "string" || !isObject(spec.inputSchema)) invalidRequest();
    names.add(spec.name);
    compileSchema(spec.inputSchema);
  }
}

/** Read and validate a caller supplied tool registry before invoking it elsewhere. */
export function readToolSpecs(value: unknown): InferenceToolSpec[] {
  if (value === undefined) return [];
  if (!isObject(value) || typeof value.list !== "function" || typeof value.call !== "function") invalidRequest();
  let specs: unknown;
  try {
    specs = value.list.call(value);
  } catch {
    invalidRequest();
  }
  if (!Array.isArray(specs)) invalidRequest();
  const snapshot = cloneAndFreezeJson(specs);
  if (!Array.isArray(snapshot)) invalidRequest();
  validateToolSpecs(snapshot);
  return snapshot as InferenceToolSpec[];
}

function cloneAndFreezeJson(value: unknown, seen = new Set<object>()): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) invalidRequest();
    return value === 0 ? 0 : value;
  }
  if (typeof value !== "object") invalidRequest();
  if (seen.has(value)) invalidRequest();
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const out = new Array<unknown>(value.length);
      for (let i = 0; i < value.length; i += 1) {
        if (!(i in value)) invalidRequest();
        out[i] = cloneAndFreezeJson(value[i], seen);
      }
      return Object.freeze(out);
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) invalidRequest();
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const cloned = cloneAndFreezeJson((value as Record<string, unknown>)[key], seen);
      if (key === "__proto__") {
        Object.defineProperty(out, key, { value: cloned, enumerable: true, configurable: true, writable: true });
      } else {
        out[key] = cloned;
      }
    }
    return Object.freeze(out);
  } finally {
    seen.delete(value);
  }
}

function isJsonValue(value: unknown, seen = new Set<object>()): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  const valid = Array.isArray(value)
    ? value.every((item) => isJsonValue(item, seen))
    : (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) &&
      Object.values(value as Record<string, unknown>).every((item) => isJsonValue(item, seen));
  seen.delete(value);
  return valid;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function sameToolSpecs(left: readonly unknown[], right: readonly InferenceToolSpec[]): boolean {
  if (left.length !== right.length) return false;
  if (left.length === 0) return true;
  const leftCanonical: string[] = new Array(left.length);
  for (let i = 0; i < left.length; i += 1) {
    const spec = left[i];
    if (!isObject(spec) || typeof spec.name !== "string" || typeof spec.description !== "string" || !isObject(spec.inputSchema)) {
      return false;
    }
    leftCanonical[i] = canonicalJson({ name: spec.name, description: spec.description, inputSchema: spec.inputSchema });
  }
  leftCanonical.sort();
  const rightCanonical = right
    .map((spec) => canonicalJson({ name: spec.name, description: spec.description, inputSchema: spec.inputSchema }))
    .sort();
  return leftCanonical.every((spec, index) => spec === rightCanonical[index]);
}

function validateHandoffPart(part: unknown): part is HandoffEntryPart {
  validateMessagePart(part, true);
  return true;
}

function validateHandoff(
  value: unknown,
  options: InferenceRunOptions,
  toolSpecs: readonly InferenceToolSpec[],
  flags: { requireInput?: boolean; requireAttachments?: boolean; requireToolBridge?: boolean; skipToolValidation?: boolean } = {},
): void {
  if (!isObject(value) || value.version !== 1 || !isString(value.sessionId) || !Array.isArray(value.entries) || !Array.isArray(value.tools)) invalidRequest();
  if (!isObject(value.target) || !isString(value.target.provider) || !isString(value.target.model)) invalidRequest();
  if (value.target.effort !== undefined && !EFFORTS.includes(value.target.effort as (typeof EFFORTS)[number])) invalidRequest();
  if (value.target.fast !== undefined && typeof value.target.fast !== "boolean") invalidRequest();
  if (value.runId !== undefined && !isString(value.runId)) invalidRequest();
  if (value.systemPromptHash !== undefined && typeof value.systemPromptHash !== "string") invalidRequest();
  if (value.previous !== undefined) {
    if (!isObject(value.previous) || !isString(value.previous.provider) || !isString(value.previous.model) ||
        !isString(value.previous.lastEntryId) || typeof value.previous.providerChanged !== "boolean" || typeof value.previous.modelChanged !== "boolean") invalidRequest();
    if (value.previous.runId !== undefined && !isString(value.previous.runId)) invalidRequest();
  }
  if (value.estimates !== undefined) {
    if (!isObject(value.estimates) || Object.values(value.estimates).some((estimate) => typeof estimate !== "number" || !Number.isFinite(estimate) || estimate < 0)) invalidRequest();
  }
  if (!flags.skipToolValidation) validateToolSpecs(value.tools);

  const requireInput = flags.requireInput !== false;
  if (requireInput && (!isObject(value.input) || !isString(value.input.fromEntryId) || value.entries.length === 0)) invalidRequest();
  if (!requireInput && value.input !== undefined) invalidRequest();
  const ids = new Set<string>();
  let previousSeq = -Infinity;
  let compactionSeen = false;
  let attachmentRefs = false;
  let inputIndex = -1;
  for (const [index, entry] of value.entries.entries()) {
    if (!isObject(entry) || !isString(entry.id) || ids.has(entry.id) || !Number.isSafeInteger(entry.seq) || (entry.seq as number) < 0 || (entry.seq as number) <= previousSeq ||
        typeof entry.role !== "string" || !ROLES.has(entry.role as InferenceMessageRole) ||
        (entry.kind !== "message" && entry.kind !== "compaction") ||
        (entry.status !== "completed" && entry.status !== "interrupted" && entry.status !== "cancelled") ||
        !Array.isArray(entry.parts) || !isString(entry.hash) || typeof entry.createdAt !== "number" || !Number.isFinite(entry.createdAt) || entry.createdAt < 0) invalidRequest();
    if (entry.untrusted !== undefined && typeof entry.untrusted !== "boolean") invalidRequest();
    if (entry.origin !== undefined) {
      if (!isObject(entry.origin) || !isString(entry.origin.provider) || !isString(entry.origin.model)) invalidRequest();
      if (entry.origin.runId !== undefined && !isString(entry.origin.runId)) invalidRequest();
    }
    if (entry.kind === "compaction") {
      if (index !== 0 || compactionSeen) invalidRequest();
      compactionSeen = true;
    }
    for (const part of entry.parts) {
      validateHandoffPart(part);
      if (isObject(part) && part.type === "attachment_ref") attachmentRefs = true;
    }
    if (requireInput && entry.id === (value.input as Record<string, unknown>).fromEntryId) inputIndex = index;
    ids.add(entry.id);
    previousSeq = entry.seq as number;
  }
  if (requireInput && inputIndex < 0) invalidRequest();
  if (attachmentRefs && flags.requireAttachments !== false && typeof options.attachments?.read !== "function") invalidRequest();
  if (value.tools.length > 0 && flags.requireToolBridge !== false && (!options.tools || typeof options.tools.call !== "function" || toolSpecs.length === 0)) invalidRequest();
}

function validatePlainMessages(value: unknown): void {
  if (!Array.isArray(value) || value.length === 0) invalidRequest();
  const ids = new Set<string>();
  for (const message of value) {
    if (!isObject(message) || !isString(message.id) || ids.has(message.id) || typeof message.role !== "string" || !ROLES.has(message.role as InferenceMessageRole) || !Array.isArray(message.parts)) invalidRequest();
    if (message.untrusted !== undefined && typeof message.untrusted !== "boolean") invalidRequest();
    if (message.providerHint !== undefined) {
      if (!isObject(message.providerHint) || !isString(message.providerHint.provider) || !isString(message.providerHint.model)) invalidRequest();
    }
    for (const part of message.parts) validateMessagePart(part, false);
    ids.add(message.id);
  }
}

export function validateRequest(
  value: unknown,
  options: InferenceRunOptions = {},
  knownToolSpecs?: readonly InferenceToolSpec[],
): asserts value is InferenceRunRequest {
  if (!isObject(value) || !isString(value.model) || !value.model.trim()) invalidRequest();
  const toolSpecs = knownToolSpecs ?? readToolSpecs(options.tools);
  if (!knownToolSpecs) validateToolSpecs(toolSpecs);
  if (Boolean(value.messages) === Boolean(value.handoff)) invalidRequest();
  if (value.effort !== undefined && !EFFORTS.includes(value.effort as (typeof EFFORTS)[number])) invalidRequest();
  if (value.maxOutputTokens !== undefined && (!Number.isSafeInteger(value.maxOutputTokens) || (value.maxOutputTokens as number) < 1)) invalidRequest();
  for (const field of ["runId", "ownerUserId", "delegation", "cacheKey", "workspaceDir", "systemPrompt"] as const) {
    if (value[field] !== undefined && typeof value[field] !== "string") invalidRequest();
  }
  if (value.workspaceDir !== undefined && !(value.workspaceDir as string).trim()) invalidRequest();
  for (const field of ["fast", "allowNativeTools"] as const) {
    if (value[field] !== undefined && typeof value[field] !== "boolean") invalidRequest();
  }
  if (options.attachments !== undefined && typeof options.attachments.read !== "function") invalidRequest();
  if (value.messages !== undefined) validatePlainMessages(value.messages);
  const handoff = value.handoff;
  if (handoff !== undefined) {
    if (!isObject(handoff) || !Array.isArray(handoff.tools)) invalidRequest();
    if (!sameToolSpecs(handoff.tools, toolSpecs)) invalidRequest();
    validateHandoff(handoff, options, toolSpecs, { skipToolValidation: true });
  }
  if (value.outputSchema !== undefined) {
    if (!isObject(value.outputSchema)) invalidRequest();
    compileSchema(value.outputSchema);
  }
}

export function validateEditableFields(value: {
  model?: unknown;
  effort?: unknown;
  fast?: unknown;
  maxOutputTokens?: unknown;
}): void {
  if (!isString(value.model) || !value.model.trim()) invalidRequest();
  if (value.effort !== undefined && !EFFORTS.includes(value.effort as (typeof EFFORTS)[number])) invalidRequest();
  if (value.maxOutputTokens !== undefined && (!Number.isSafeInteger(value.maxOutputTokens) || (value.maxOutputTokens as number) < 1)) invalidRequest();
  if (value.fast !== undefined && typeof value.fast !== "boolean") invalidRequest();
}

export function validateCompactRequest(value: unknown): asserts value is InferenceCompactRequest {
  if (!isObject(value) || !isString(value.model) || !value.model.trim() || !isObject(value.handoff)) invalidRequest();
  if (value.runId !== undefined && !isString(value.runId)) invalidRequest();
  if (value.ownerUserId !== undefined && !isString(value.ownerUserId)) invalidRequest();
  if (value.workspaceDir !== undefined && (!isString(value.workspaceDir) || !value.workspaceDir.trim())) invalidRequest();
  if (value.trigger !== "auto" && value.trigger !== "overflow" && value.trigger !== "manual") invalidRequest();
  if (value.instructions !== undefined && typeof value.instructions !== "string") invalidRequest();
  validateHandoff(value.handoff, {}, [], { requireInput: false, requireAttachments: false, requireToolBridge: false });
}

export function compileSchema(schema: Record<string, unknown>): (value: unknown) => boolean {
  let key: string | undefined;
  try {
    key = JSON.stringify(schema);
  } catch {
    key = undefined;
  }
  if (key !== undefined) {
    const cached = schemaValidatorCache.get(key);
    if (cached !== undefined) {
      schemaValidatorCache.delete(key);
      schemaValidatorCache.set(key, cached);
      return cached;
    }
  }
  const isolated = key === undefined || key.includes('"$id"') || key.includes('"$dynamicAnchor"');
  const ajv = isolated ? new Ajv2020({ allErrors: false, strict: false, validateFormats: false }) : sharedAjv;
  try {
    const validator = ajv.compile(schema);
    if ((validator as typeof validator & { $async?: boolean }).$async) throw new Error("Async JSON Schema validators are not supported.");
    if (key !== undefined) {
      if (schemaValidatorCache.size >= MAX_SCHEMA_CACHE_ENTRIES) {
        const oldest = schemaValidatorCache.keys().next().value;
        if (oldest !== undefined) schemaValidatorCache.delete(oldest);
      }
      schemaValidatorCache.set(key, validator);
    }
    return validator;
  } catch {
    throw new OpenCodeError("invalid_request", "The supplied JSON Schema 2020-12 document is invalid.");
  }
}

function finiteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function validateRunResult(
  value: unknown,
  outputSchema?: Record<string, unknown>,
  outputValidator?: (candidate: unknown) => boolean,
): asserts value is InferenceRunResult {
  if (!isObject(value) || !FINISH_REASONS.has(String(value.reason)) || typeof value.text !== "string") {
    throw new OpenCodeError("provider_error", "OpenCode returned an invalid inference result.");
  }
  if (value.reason === "error") {
    if (!isObject(value.error) || typeof value.error.code !== "string" || !INFERENCE_ERROR_CODE_SET.has(value.error.code) || typeof value.error.message !== "string" || typeof value.error.retryable !== "boolean") {
      throw new OpenCodeError("provider_error", "OpenCode returned an invalid inference error.");
    }
  }
  if (value.reasoning !== undefined && typeof value.reasoning !== "string") throw new OpenCodeError("provider_error", "OpenCode returned invalid reasoning text.");
  if (value.effortUsed !== undefined && !EFFORTS.includes(value.effortUsed as (typeof EFFORTS)[number])) {
    throw new OpenCodeError("provider_error", "OpenCode returned an invalid reasoning effort.");
  }
  if (value.usage !== undefined) validateUsage(value.usage);
  if (value.compactions !== undefined && (!Array.isArray(value.compactions) || value.compactions.some((item) => !validCompaction(item)))) {
    throw new OpenCodeError("provider_error", "OpenCode returned an invalid compaction report.");
  }
  if (outputSchema !== undefined && value.reason === "stop" && (!Object.hasOwn(value, "structuredOutput") || value.structuredOutput === undefined)) {
    throw new OpenCodeError("provider_error", "OpenCode completed without the requested structured output.");
  }
  if (outputSchema !== undefined && Object.hasOwn(value, "structuredOutput")) {
    if (!isJsonValue(value.structuredOutput)) throw new OpenCodeError("provider_error", "OpenCode returned a non-JSON structured output value.");
    const validate = outputValidator ?? compileSchema(outputSchema);
    if (!validate(value.structuredOutput)) throw new OpenCodeError("provider_error", "OpenCode returned structured output that does not match the requested schema.");
  }
}

function validateUsage(value: unknown): asserts value is { inputTokens: number; outputTokens: number; reasoningTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; contextTokens?: number } {
  if (!isObject(value) || !finiteNonNegative(value.inputTokens) || !finiteNonNegative(value.outputTokens)) {
    throw new OpenCodeError("provider_error", "OpenCode returned invalid token usage.");
  }
  for (const key of ["reasoningTokens", "cacheReadTokens", "cacheWriteTokens", "contextTokens"] as const) {
    if (value[key] !== undefined && !finiteNonNegative(value[key])) throw new OpenCodeError("provider_error", "OpenCode returned invalid token usage.");
  }
}

function validCompaction(value: unknown): boolean {
  return isObject(value) && value.owner === "harness" && value.provider === "windline-opencode" &&
    typeof value.coversThroughMessageId === "string" && value.coversThroughMessageId.length > 0 &&
    (value.summary === undefined || value.summary === null || typeof value.summary === "string");
}

export function isInferenceStreamEvent(value: unknown): value is InferenceStreamEvent {
  if (!isObject(value) || typeof value.type !== "string") return false;
  switch (value.type) {
    case "text_delta":
    case "reasoning_delta":
      return typeof value.text === "string";
    case "usage":
      return isUsage(value.usage);
    case "compaction":
      return validCompaction(value.report);
    case "tool_call_start":
      return typeof value.callId === "string" && typeof value.name === "string" &&
        (value.mediation === "windline" || value.mediation === "native");
    case "tool_call_end":
      return typeof value.callId === "string" && typeof value.name === "string" &&
        (value.mediation === "windline" || value.mediation === "native") && isToolResult(value.result);
    case "finish":
      return FINISH_REASONS.has(String(value.reason));
    default:
      return false;
  }
}

function isUsage(value: unknown): boolean {
  if (!isObject(value) || !finiteNonNegative(value.inputTokens) || !finiteNonNegative(value.outputTokens)) return false;
  return (value.reasoningTokens === undefined || finiteNonNegative(value.reasoningTokens))
    && (value.cacheReadTokens === undefined || finiteNonNegative(value.cacheReadTokens))
    && (value.cacheWriteTokens === undefined || finiteNonNegative(value.cacheWriteTokens))
    && (value.contextTokens === undefined || finiteNonNegative(value.contextTokens));
}

function isToolResult(value: unknown): boolean {
  if (!isObject(value) || !Array.isArray(value.content)) return false;
  return value.content.every((part) => {
    if (!isObject(part)) return false;
    if (part.type === "text") return typeof part.text === "string";
    if (part.type === "image") return isBase64(part.data) && isMimeType(part.mimeType);
    if (part.type === "resource") return isString(part.uri) && (part.text === undefined || typeof part.text === "string") && (part.mimeType === undefined || isMimeType(part.mimeType));
    return false;
  }) && (value.isError === undefined || typeof value.isError === "boolean") &&
    (value.errorCode === undefined || TOOL_ERROR_CODES.has(String(value.errorCode))) &&
    (value.cancelled === undefined || typeof value.cancelled === "boolean");
}

export function validateToolResult(value: unknown): asserts value is import("@windline/sdk").ToolResult {
  if (!isToolResult(value)) throw new OpenCodeError("provider_error", "The Windline tool returned an invalid result.");
}

export function isFromChild(value: unknown): value is FromChild {
  if (!isObject(value) || typeof value.type !== "string") return false;
  if (value.type === "event") return isInferenceStreamEvent(value.event);
  if (value.type === "question") return isString(value.callId) && isString(value.prompt) &&
    (value.options === undefined || (Array.isArray(value.options) && value.options.every((item) =>
      isObject(item) && isString(item.label) && (item.description === undefined || typeof item.description === "string"))));
  if (value.type === "call" || value.type === "approval") return typeof value.callId === "string" && value.callId.length > 0 && typeof value.name === "string" && value.name.length > 0;
  if (value.type === "done") return isReply(value.reply);
  if (value.type === "error") return isInferenceError(value.error);
  return false;
}

function isInferenceError(value: unknown): value is InferenceError {
  return isObject(value) && typeof value.code === "string" && INFERENCE_ERROR_CODE_SET.has(value.code) && typeof value.message === "string" && typeof value.retryable === "boolean";
}

function isReply(value: unknown): value is Reply {
  if (!isObject(value) || typeof value.kind !== "string") return false;
  if (value.kind === "missing") return true;
  if (value.kind === "tools") return Array.isArray(value.tools) && value.tools.every((tool) =>
    isObject(tool) && isString(tool.name) && isString(tool.permission));
  if (value.kind === "models") return Array.isArray(value.models) && value.models.every((model) => isObject(model) && typeof model.provider === "string" && typeof model.id === "string" && typeof model.label === "string" && typeof model.supportsTools === "boolean");
  if (value.kind === "run") return typeof value.nativeId === "string" && value.nativeId.length > 0 && isObject(value.result) && typeof value.result.reason === "string" && typeof value.result.text === "string" &&
    (value.contextWindow === undefined || (Number.isSafeInteger(value.contextWindow) && (value.contextWindow as number) > 0));
  if (value.kind === "compact") return (value.summary === null || typeof value.summary === "string") && (value.usage === undefined || isUsage(value.usage));
  return false;
}
