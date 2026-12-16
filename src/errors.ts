import type { InferenceError, InferenceErrorCode } from "@windline/sdk";

export class OpenCodeError extends Error {
  readonly inferenceError: InferenceError;
  readonly code: InferenceErrorCode;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly providerCode?: string;

  constructor(code: InferenceErrorCode, message: string, retryable = false, providerCode?: string, retryAfterMs?: number) {
    super(message);
    this.name = "OpenCodeError";
    this.code = code;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
    this.providerCode = providerCode;
    this.inferenceError = {
      code,
      message,
      retryable,
      ...(providerCode ? { providerCode } : {}),
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    };
  }
}

const messages: Record<InferenceErrorCode, string> = {
  context_overflow: "The request exceeds the model context window.",
  rate_limit: "OpenCode is rate limited. Retry the request later.",
  auth: "OpenCode authentication failed or is unavailable.",
  permission_denied: "OpenCode denied this inference operation.",
  model_not_found: "The requested OpenCode model is unavailable.",
  invalid_request: "OpenCode rejected the inference request.",
  cancelled: "The OpenCode request was cancelled.",
  provider_unavailable: "The OpenCode runtime is unavailable.",
  provider_error: "OpenCode inference failed.",
};

const codes = new Set<InferenceErrorCode>([
  "context_overflow", "rate_limit", "auth", "permission_denied", "model_not_found",
  "invalid_request", "cancelled", "provider_unavailable", "provider_error",
]);

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function safeProviderCode(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isInteger(value)) return String(value);
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80);
  return cleaned || undefined;
}

export function toInferenceError(error: unknown, signalAborted = false): InferenceError {
  if (signalAborted || (error instanceof Error && error.name === "AbortError")) {
    return { code: "cancelled", message: messages.cancelled, retryable: false };
  }
  if (error instanceof OpenCodeError) return error.inferenceError;

  const object = record(error);
  const nested = record(object?.inferenceError);
  const candidate = nested ?? object;
  if (candidate && typeof candidate.code === "string" && codes.has(candidate.code as InferenceErrorCode)) {
    const code = candidate.code as InferenceErrorCode;
    return {
      code,
      message: messages[code],
      retryable: candidate.retryable === true,
      ...(typeof candidate.retryAfterMs === "number" && Number.isFinite(candidate.retryAfterMs) && candidate.retryAfterMs >= 0
        ? { retryAfterMs: candidate.retryAfterMs }
        : {}),
      ...(safeProviderCode(candidate.providerCode) ? { providerCode: safeProviderCode(candidate.providerCode) } : {}),
    };
  }

  const rawCode = typeof object?.code === "string" ? object.code.toLowerCase() : "";
  const rawMessage = typeof object?.message === "string" ? object.message.toLowerCase() : "";
  const statusValue = object?.status ?? object?.statusCode ?? object?.status_code;
  const status = typeof statusValue === "number" ? statusValue : undefined;
  const retryAfterValue = object?.retryAfterMs ?? record(object?.data)?.retryAfterMs;
  const retryAfterMs = typeof retryAfterValue === "number" && Number.isFinite(retryAfterValue) && retryAfterValue >= 0
    ? retryAfterValue
    : undefined;
  let code: InferenceErrorCode = "provider_error";
  let retryable = false;

  if (rawCode === "enoent" || /spawn .*enoent|executable.*not found/.test(`${rawCode} ${rawMessage}`)) {
    code = "provider_unavailable";
    retryable = true;
  } else if (status === 401 || /unauthori[sz]ed|authentication failed/.test(`${rawCode} ${rawMessage}`)) {
    code = "auth";
  } else if (status === 403 || /permission_denied|access denied|forbidden/.test(`${rawCode} ${rawMessage}`)) {
    code = "permission_denied";
  } else if (status === 429 || /rate.?limit|free.?limit|overloaded/.test(`${rawCode} ${rawMessage}`)) {
    code = "rate_limit";
    retryable = true;
  } else if (status === 413 || /context.?window|context.?length|prompt.?too.?long/.test(`${rawCode} ${rawMessage}`)) {
    code = "context_overflow";
  } else if (/model.?not.?found/.test(`${rawCode} ${rawMessage}`)) {
    code = "model_not_found";
  } else if (status === 400 || /invalid.?request|bad.?request/.test(`${rawCode} ${rawMessage}`)) {
    code = "invalid_request";
  } else if (status !== undefined && status >= 500) {
    retryable = true;
  }

  return {
    code,
    message: messages[code],
    retryable,
    ...(code === "rate_limit" && retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(safeProviderCode(rawCode || status) ? { providerCode: safeProviderCode(rawCode || status) } : {}),
  };
}

export function throwInference(code: InferenceErrorCode, retryable = false): never {
  throw new OpenCodeError(code, messages[code], retryable);
}
