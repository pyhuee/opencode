import type { InferenceError, ModelInfo, ReasoningEffort } from "@windline/sdk";
import type { OpenCode } from "@opencode/sdk";
import type { Auth } from "./protocol.js";
import { isOpenCodeProviderId, validateOpenCodeApiKey, validateOpenCodeBaseURL } from "./auth.js";

const PLUGIN_PROVIDER = "windline-opencode";
const WORKER_PLUGIN_ID = "windline-opencode-worker";
const WORKER_PLUGIN_UNAVAILABLE_MESSAGE = "The isolated OpenCode worker plugin is unavailable.";
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const satisfies readonly ReasoningEffort[];
const READY_TIMEOUT_MS = 5_000;
const READY_POLL_MS = 25;

type OpenCodeModel = Awaited<ReturnType<OpenCode.Interface["model"]["list"]>>["data"][number];
type OpenCodeVariant = OpenCodeModel["variants"][number];
type VariantMetadata = { id: string; effort?: ReasoningEffort };

function inferenceError(code: InferenceError["code"], message: string, retryable = false): never {
  throw { code, message, retryable } satisfies InferenceError;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeStatus(error: unknown): number | undefined {
  if (!isRecord(error)) return undefined;
  const direct = error.status;
  if (typeof direct === "number") return direct;
  const cause = isRecord(error.cause) ? error.cause : undefined;
  return typeof cause?.status === "number" ? cause.status : undefined;
}

function sdkError(error: unknown): InferenceError {
  const reason = isRecord(error) && typeof error.reason === "string" ? error.reason : "";
  const status = safeStatus(error);
  if (status === 401 || status === 403) {
    return { code: "auth", message: "OpenCode provider authentication failed.", retryable: false };
  }
  if (status === 429) {
    return { code: "rate_limit", message: "OpenCode provider rate limit reached.", retryable: true };
  }
  if (reason === "Transport") {
    return { code: "provider_unavailable", message: "The isolated OpenCode runtime is unavailable.", retryable: true };
  }
  return { code: "provider_error", message: "OpenCode model discovery failed.", retryable: status !== undefined && status >= 500 };
}

function workerUnavailable(): never {
  throw {
    code: "provider_unavailable",
    message: WORKER_PLUGIN_UNAVAILABLE_MESSAGE,
    retryable: true,
  } satisfies InferenceError;
}

function workerPluginStatus(data: unknown[]): "active" | "failed" | "pending" | "invalid" {
  const matches = data.filter((item) => isRecord(item) && item.id === WORKER_PLUGIN_ID);
  if (matches.length === 0) return "pending";
  if (matches.length !== 1) return "invalid";

  const plugin = matches[0];
  if (!isRecord(plugin) || !isRecord(plugin.source) || plugin.source.type !== "sdk") return "invalid";
  if (!isRecord(plugin.state)) return "pending";
  if (plugin.state.status === "active") return "active";
  if (plugin.state.status === "failed") return "failed";
  return "pending";
}

export async function waitForWorkerPlugin(oc: OpenCode.Interface, directory: string): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) workerUnavailable();

    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      Promise.resolve().then(() => oc.plugin.list({ location: { directory } })).then(
        (result) => ({ type: "result" as const, result }),
        () => ({ type: "error" as const }),
      ),
      new Promise<{ type: "timeout" }>((resolve) => {
        timer = setTimeout(() => resolve({ type: "timeout" }), remaining);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (outcome.type === "timeout") workerUnavailable();

    if (outcome.type === "result") {
      const data = isRecord(outcome.result) && Array.isArray(outcome.result.data) ? outcome.result.data : [];
      const status = workerPluginStatus(data);
      if (status === "active" && Date.now() < deadline) return;
      if (status === "failed" || status === "invalid") workerUnavailable();
    }

    const delay = Math.min(READY_POLL_MS, deadline - Date.now());
    if (delay <= 0) workerUnavailable();
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

function canonicalEffort(value: unknown): ReasoningEffort | undefined {
  return typeof value === "string" && EFFORTS.includes(value as ReasoningEffort)
    ? value as ReasoningEffort
    : undefined;
}

function variantEffort(variant: OpenCodeVariant): ReasoningEffort | undefined {
  const settings = variant.settings as Record<string, unknown> | undefined;
  if (!settings) return undefined;
  for (const key of ["reasoningEffort", "effort", "thinkingLevel"]) {
    const effort = canonicalEffort(settings[key]);
    if (effort) return effort;
  }
  const reasoning = settings.reasoning;
  return isRecord(reasoning) ? canonicalEffort(reasoning.effort) : undefined;
}

function effortMetadata(variants: readonly OpenCodeVariant[]): {
  efforts: ReasoningEffort[];
  ids: string[];
  byEffort: Partial<Record<ReasoningEffort, string>>;
} {
  const byEffort: Partial<Record<ReasoningEffort, string>> = {};
  const ids: string[] = [];
  for (const variant of variants) {
    if (typeof variant.id !== "string" || !variant.id || variant.id.includes("#")) continue;
    ids.push(variant.id);
    const effort = variantEffort(variant);
    if (!effort) continue;
    const existing = byEffort[effort];
    if (!existing || variant.id === effort) byEffort[effort] = variant.id;
  }
  const efforts = EFFORTS.filter((effort) => byEffort[effort] !== undefined);
  return { efforts: [...efforts], ids: [...new Set(ids)], byEffort };
}

function mapModel(model: OpenCodeModel): ModelInfo | undefined {
  if (typeof model.providerID !== "string" || !isOpenCodeProviderId(model.providerID)) return undefined;
  if (typeof model.id !== "string" || !model.id || model.id.includes("#")) return undefined;
  if (model.type !== undefined && model.type !== "chat") return undefined;
  if (model.enabled === false) return undefined;

  const effortInfo = effortMetadata(Array.isArray(model.variants) ? model.variants : []);
  const input = Array.isArray(model.capabilities?.input) ? model.capabilities.input : [];
  const contextWindow = model.limit?.context;
  const maxOutputTokens = model.limit?.output;
  const metadata = {
    openCodeVariants: effortInfo.ids,
    effortVariants: effortInfo.byEffort,
  };
  return {
    provider: PLUGIN_PROVIDER,
    id: `${model.providerID}/${model.id}`,
    label: typeof model.name === "string" && model.name.length > 0 ? model.name : `${model.providerID}/${model.id}`,
    ...(typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0 ? { contextWindow } : {}),
    ...(typeof maxOutputTokens === "number" && Number.isFinite(maxOutputTokens) && maxOutputTokens > 0 ? { maxOutputTokens } : {}),
    supportsTools: model.capabilities?.tools === true,
    supportsStreaming: true,
    supportsImages: input.some((modality) => typeof modality === "string" && modality.toLowerCase().startsWith("image")),
    ...(effortInfo.efforts.length ? { efforts: effortInfo.efforts } : {}),
    metadata,
  };
}

/** Requires the SDK worker plugin to be active before returning the chat model catalog. */
export async function discover(oc: OpenCode.Interface, directory: string): Promise<ModelInfo[]> {
  await waitForWorkerPlugin(oc, directory);
  try {
    const result = await oc.model.list({ location: { directory } });
    return Array.isArray(result.data) ? result.data.flatMap((model) => {
      const mapped = mapModel(model);
      return mapped ? [mapped] : [];
    }) : [];
  } catch (error) {
    throw sdkError(error);
  }
}

/** Builds the OpenCode 2.x root config overlay using structured provider settings. */
export function providerConfig(auth: Auth): Record<string, unknown> {
  const providers: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [providerID, credentials] of Object.entries(auth.providers).sort(([a], [b]) => a.localeCompare(b))) {
    if (!isOpenCodeProviderId(providerID)) {
      inferenceError("invalid_request", "The OpenCode provider id is invalid.");
    }
    const apiKey = validateOpenCodeApiKey(credentials?.apiKey, providerID);
    const baseURL = validateOpenCodeBaseURL(credentials?.baseURL, providerID);
    providers[providerID] = {
      settings: {
        apiKey,
        ...(baseURL ? { baseURL, transport: "http" } : {}),
      },
    };
  }
  return { providers };
}

function parseModelReference(value: string): { providerID: string; modelID: string; variant?: string; base: string } {
  const providerEnd = value.indexOf("/");
  const variantStart = value.indexOf("#", providerEnd + 1);
  const base = variantStart < 0 ? value : value.slice(0, variantStart);
  const providerID = providerEnd < 0 ? "" : value.slice(0, providerEnd);
  const modelID = providerEnd < 0 ? "" : base.slice(providerEnd + 1);
  const variant = variantStart < 0 ? undefined : value.slice(variantStart + 1);
  if (!providerID || !modelID || (variantStart >= 0 && !variant) || (variant !== undefined && variant.includes("#"))) {
    inferenceError("invalid_request", "Model ids must use provider/model or provider/model#variant.");
  }
  return { providerID, modelID, ...(variant ? { variant } : {}), base };
}

function selectEffort(info: ModelInfo, requested?: ReasoningEffort): { variant?: string; effortUsed?: ReasoningEffort } {
  if (!requested) return {};
  if (!EFFORTS.includes(requested)) inferenceError("invalid_request", "The requested reasoning effort is invalid.");
  const supported = (info.efforts ?? []).filter((effort): effort is ReasoningEffort => EFFORTS.includes(effort));
  if (!supported.length) return {};
  const requestedIndex = EFFORTS.indexOf(requested);
  const effortUsed = supported.find((effort) => EFFORTS.indexOf(effort) >= requestedIndex) ?? supported.at(-1)!;
  const variants = isRecord(info.metadata?.effortVariants) ? info.metadata.effortVariants : undefined;
  const variant = typeof variants?.[effortUsed] === "string" ? variants[effortUsed] as string : effortUsed;
  return { variant, effortUsed };
}

/** Selects an OpenCode provider/model ref and rounds unsupported reasoning effort upward. */
export function selectModel(
  models: ModelInfo[],
  id: string,
  effort?: ReasoningEffort,
): { info: ModelInfo; ref: { providerID: string; id: string; variant?: string }; effortUsed?: ReasoningEffort } {
  const parsed = parseModelReference(id);
  const info = models.find((model) => model.id === parsed.base);
  if (!info) inferenceError("model_not_found", "The requested OpenCode model was not found.");

  if (parsed.variant) {
    const variants = Array.isArray(info.metadata?.openCodeVariants)
      ? info.metadata.openCodeVariants.filter((variant): variant is string => typeof variant === "string")
      : undefined;
    if (variants && !variants.includes(parsed.variant)) {
      inferenceError("model_not_found", "The requested OpenCode model variant was not found.");
    }
    if (effort) inferenceError("invalid_request", "Choose a model variant or a reasoning effort, not both.");
    return {
      info,
      ref: { providerID: parsed.providerID, id: parsed.modelID, variant: parsed.variant },
    };
  }

  const selected = selectEffort(info, effort);
  return {
    info,
    ref: {
      providerID: parsed.providerID,
      id: parsed.modelID,
      ...(selected.variant ? { variant: selected.variant } : {}),
    },
    ...(selected.effortUsed ? { effortUsed: selected.effortUsed } : {}),
  };
}
