import type { InferenceError } from "@windline/sdk";

type ErrorShape = {
  name?: unknown;
  message?: unknown;
  code?: unknown;
  type?: unknown;
  reason?: unknown;
  status?: unknown;
  statusCode?: unknown;
  retryAfterMs?: unknown;
  retryAfter?: unknown;
  cause?: unknown;
  _tag?: unknown;
  inferenceError?: unknown;
  providerCode?: unknown;
  retryable?: unknown;
};

const asRecord = (value: unknown): ErrorShape | undefined =>
  typeof value === "object" && value !== null ? value as ErrorShape : undefined;

function errorText(error: unknown): string {
  const seen = new Set<unknown>();
  const parts: string[] = [];
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current) && parts.length < 4) {
    seen.add(current);
    const record = asRecord(current);
    const text = typeof record?.message === "string" ? record.message : typeof current === "string" ? current : "";
    if (text) parts.push(text);
    current = record?.cause;
  }
  return parts.join(": ").toLowerCase();
}

function retryDelay(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.round(value);
  if (typeof value === "string") {
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1_000);
    const date = Date.parse(value);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  return undefined;
}

/** Parses OpenCode's provider Retry-After header as milliseconds. */
export function retryAfterMsFromHeader(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1_000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

function isInferenceCode(value: unknown): value is InferenceError["code"] {
  return typeof value === "string" && [
    "context_overflow", "rate_limit", "auth", "permission_denied", "model_not_found",
    "invalid_request", "cancelled", "provider_unavailable", "provider_error",
  ].includes(value);
}

function safeProviderCode(error: unknown): string | undefined {
  const record = asRecord(error);
  const nested = asRecord(record?.inferenceError);
  const value = nested?.providerCode ?? record?.type ?? record?.code ?? record?._tag ?? record?.reason;
  if (typeof value !== "string") return undefined;
  return value.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80) || undefined;
}

function providerCode(error: unknown): { providerCode?: string } {
  const value = safeProviderCode(error);
  return value ? { providerCode: value } : {};
}

function safeMessage(code: InferenceError["code"]): string {
  switch (code) {
    case "context_overflow": return "The request exceeds the model context window.";
    case "rate_limit": return "OpenCode provider rate limit reached.";
    case "auth": return "OpenCode provider authentication failed.";
    case "permission_denied": return "OpenCode denied the inference operation.";
    case "model_not_found": return "The requested OpenCode model is unavailable.";
    case "invalid_request": return "OpenCode rejected the inference request.";
    case "cancelled": return "The OpenCode request was cancelled.";
    case "provider_unavailable": return "The OpenCode provider is temporarily unavailable.";
    case "provider_error": return "The OpenCode provider returned an error.";
  }
}

/** Classifies OpenCode errors without returning provider text that may contain credentials or prompts. */
export function nativeError(error: unknown, observedRetryAfterMs?: number): InferenceError {
  const record = asRecord(error);
  const nested = asRecord(record?.inferenceError);
  const structured = nested && isInferenceCode(nested.code)
    ? { error: nested, code: nested.code, nested: true }
    : record && isInferenceCode(record.code)
      ? { error: record, code: record.code, nested: false }
      : undefined;
  if (structured) {
    const inference = structured.error;
    return {
      code: structured.code,
      message: safeMessage(structured.code),
      retryable: inference.retryable === true,
      ...(typeof inference.retryAfterMs === "number" && Number.isFinite(inference.retryAfterMs) && inference.retryAfterMs >= 0
        ? { retryAfterMs: inference.retryAfterMs }
        : observedRetryAfterMs === undefined ? {} : { retryAfterMs: observedRetryAfterMs }),
      ...(structured.nested ? providerCode(error) : {}),
    };
  }

  const status = record?.statusCode ?? record?.status;
  const code = String(record?.code ?? record?._tag ?? "").toLowerCase();
  const type = String(record?.type ?? "").toLowerCase();
  const name = String(record?.name ?? "").toLowerCase();
  const lower = `${code} ${type} ${name} ${errorText(error)}`;

  if (name.includes("abort") || code.includes("cancel") || lower.includes("interrupted")) {
    return { code: "cancelled", message: safeMessage("cancelled"), retryable: false };
  }
  if (status === 401 || status === 403 || /provider\.auth|unauthori[sz]ed|invalid api key|authentication/.test(lower)) {
    return { code: "auth", message: safeMessage("auth"), retryable: false, ...providerCode(error) };
  }
  if (/permission[._ -]rejected|permission denied/.test(lower)) {
    return { code: "permission_denied", message: safeMessage("permission_denied"), retryable: false, ...providerCode(error) };
  }
  if (/context[._ -]overflow|context.?length|context.?window|too many tokens|prompt is too long|maximum context/.test(lower)) {
    return { code: "context_overflow", message: safeMessage("context_overflow"), retryable: false, ...providerCode(error) };
  }
  if (status === 429 || /provider\.quota|rate.?limit|too many requests|free.?limit/.test(lower)) {
    const retryAfterMs = retryDelay(record?.retryAfterMs ?? record?.retryAfter);
    return {
      code: "rate_limit",
      message: safeMessage("rate_limit"),
      retryable: true,
      ...(retryAfterMs === undefined && observedRetryAfterMs === undefined
        ? {}
        : { retryAfterMs: retryAfterMs ?? observedRetryAfterMs }),
      ...providerCode(error),
    };
  }
  if (/provider\.(?:timeout|transport)|econn|enotfound|network|fetch failed|connection (?:reset|refused)|timed? ?out|timeout/.test(lower)) {
    return { code: "provider_unavailable", message: safeMessage("provider_unavailable"), retryable: true, ...providerCode(error) };
  }
  if (/provider\.invalid-request|invalid request|invalid_request/.test(lower)) {
    return { code: "invalid_request", message: safeMessage("invalid_request"), retryable: false, ...providerCode(error) };
  }
  if (/provider\.internal/.test(lower)) {
    return { code: "provider_error", message: safeMessage("provider_error"), retryable: false, ...providerCode(error) };
  }
  if (status === 404 || /model.?not.?found|unknown model/.test(lower)) {
    return { code: "model_not_found", message: safeMessage("model_not_found"), retryable: false, ...providerCode(error) };
  }
  return { code: "provider_error", message: safeMessage("provider_error"), retryable: false, ...providerCode(error) };
}
