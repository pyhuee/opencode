import type { OpenCodeEvent } from "@opencode/sdk";
import type { InferenceError, InferenceFinishReason, TokenUsage } from "@windline/sdk";
import { nativeError } from "./native-errors.js";

export const STREAM_EVENT_TYPES = [
  "form.created",
  "session.text.delta",
  "session.reasoning.delta",
  "session.usage.updated",
  "session.step.ended",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
] as const;

export interface StreamSnapshot {
  text: string;
  reasoning: string;
  reason?: InferenceFinishReason;
  usage?: TokenUsage;
  error?: InferenceError;
  completed: boolean;
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

type NativeUsage = {
  input?: number;
  output?: number;
  reasoning?: number;
  cache?: { read?: number; write?: number };
};

function usageFromNative(value: NativeUsage | undefined): TokenUsage | undefined {
  if (!value) return undefined;
  const inputTokens = finite(value.input);
  const outputTokens = finite(value.output);
  const reasoningTokens = finite(value.reasoning);
  const cacheReadTokens = finite(value.cache?.read);
  const cacheWriteTokens = finite(value.cache?.write);
  if (inputTokens === undefined && outputTokens === undefined && reasoningTokens === undefined &&
    cacheReadTokens === undefined && cacheWriteTokens === undefined) return undefined;
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    contextTokens: (inputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0),
  };
}

function addUsage(left: TokenUsage | undefined, right: TokenUsage | undefined): TokenUsage | undefined {
  if (!left) return right;
  if (!right) return left;
  const inputTokens = left.inputTokens + right.inputTokens;
  const outputTokens = left.outputTokens + right.outputTokens;
  const reasoningTokens = left.reasoningTokens === undefined && right.reasoningTokens === undefined
    ? undefined
    : (left.reasoningTokens ?? 0) + (right.reasoningTokens ?? 0);
  const cacheReadTokens = left.cacheReadTokens === undefined && right.cacheReadTokens === undefined
    ? undefined
    : (left.cacheReadTokens ?? 0) + (right.cacheReadTokens ?? 0);
  const cacheWriteTokens = left.cacheWriteTokens === undefined && right.cacheWriteTokens === undefined
    ? undefined
    : (left.cacheWriteTokens ?? 0) + (right.cacheWriteTokens ?? 0);
  return {
    inputTokens,
    outputTokens,
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    // Input/output counters add across steps; contextTokens describes the last prompt, not their sum.
    contextTokens: right.contextTokens ?? left.contextTokens,
  };
}

function subtractUsage(current: TokenUsage | undefined, baseline: TokenUsage | undefined): TokenUsage | undefined {
  if (!current) return undefined;
  const inputTokens = Math.max(0, current.inputTokens - (baseline?.inputTokens ?? 0));
  const outputTokens = Math.max(0, current.outputTokens - (baseline?.outputTokens ?? 0));
  const difference = (value: number | undefined, previous: number | undefined): number | undefined =>
    value === undefined && previous === undefined ? undefined : Math.max(0, (value ?? 0) - (previous ?? 0));
  const reasoningTokens = difference(current.reasoningTokens, baseline?.reasoningTokens);
  const cacheReadTokens = difference(current.cacheReadTokens, baseline?.cacheReadTokens);
  const cacheWriteTokens = difference(current.cacheWriteTokens, baseline?.cacheWriteTokens);
  return {
    inputTokens,
    outputTokens,
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    contextTokens: inputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0),
  };
}

export function usageFromSession(value: NativeUsage | undefined): TokenUsage | undefined {
  return usageFromNative(value);
}

/** Converts OpenCode's per-step events and session-cumulative usage into one turn snapshot. */
export class StreamCollector {
  private text = "";
  private reasoning = "";
  private reason: InferenceFinishReason | undefined;
  private error: InferenceError | undefined;
  private completed = false;
  private stepUsage: TokenUsage | undefined;
  private cumulativeUsage: TokenUsage | undefined;
  private lastEmittedUsage: TokenUsage | undefined;

  constructor(
    private readonly sessionID: string,
    private readonly baselineUsage: TokenUsage | undefined,
    private readonly emit: (event:
      | { type: "text_delta"; text: string }
      | { type: "reasoning_delta"; text: string }
      | { type: "usage"; usage: TokenUsage }) => void,
  ) {}

  private currentUsage(): TokenUsage | undefined {
    const steps = this.stepUsage;
    const cumulative = this.cumulativeUsage;
    if (!cumulative) return steps;
    if (!steps) return cumulative;
    return {
      inputTokens: cumulative.inputTokens,
      outputTokens: cumulative.outputTokens,
      ...(cumulative.reasoningTokens === undefined ? steps.reasoningTokens === undefined ? {} : { reasoningTokens: steps.reasoningTokens } : { reasoningTokens: cumulative.reasoningTokens }),
      ...(cumulative.cacheReadTokens === undefined ? steps.cacheReadTokens === undefined ? {} : { cacheReadTokens: steps.cacheReadTokens } : { cacheReadTokens: cumulative.cacheReadTokens }),
      ...(cumulative.cacheWriteTokens === undefined ? steps.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: steps.cacheWriteTokens } : { cacheWriteTokens: cumulative.cacheWriteTokens }),
      // Cumulative session usage sums context across steps; contextTokens is the final prompt only.
      contextTokens: steps.contextTokens ?? cumulative.contextTokens,
    };
  }

  private emitUsage(): void {
    const usage = this.currentUsage();
    if (!usage || JSON.stringify(usage) === JSON.stringify(this.lastEmittedUsage)) return;
    this.lastEmittedUsage = usage;
    this.emit({ type: "usage", usage });
  }

  handle(event: OpenCodeEvent): void {
    const data = "data" in event ? event.data as Record<string, unknown> : undefined;
    if (!data || (typeof data.sessionID === "string" && data.sessionID !== this.sessionID)) return;

    switch (event.type) {
      case "session.text.delta": {
        const delta = typeof data.delta === "string" ? data.delta : "";
        if (!delta) return;
        this.text += delta;
        this.emit({ type: "text_delta", text: delta });
        return;
      }
      case "session.reasoning.delta": {
        const delta = typeof data.delta === "string" ? data.delta : "";
        if (!delta) return;
        this.reasoning += delta;
        this.emit({ type: "reasoning_delta", text: delta });
        return;
      }
      case "session.usage.updated": {
        this.cumulativeUsage = subtractUsage(usageFromNative(data.tokens as NativeUsage | undefined), this.baselineUsage);
        this.emitUsage();
        return;
      }
      case "session.step.ended": {
        this.stepUsage = addUsage(this.stepUsage, usageFromNative(data.tokens as NativeUsage | undefined));
        this.emitUsage();
        if (data.finish === "length") this.reason = "length";
        if (data.finish === "error") {
          this.error ??= nativeError({ type: "provider.step-error", status: data.rawFinish });
          this.reason = "error";
        }
        return;
      }
      case "session.execution.succeeded":
        this.reason = this.reason === "error" || this.reason === "length" ? this.reason : "stop";
        this.completed = true;
        return;
      case "session.execution.failed":
        this.error = nativeError(data.error);
        this.reason = "error";
        this.completed = true;
        return;
      case "session.execution.interrupted":
        this.reason = "cancelled";
        this.completed = true;
        return;
    }
  }

  snapshot(): StreamSnapshot {
    return {
      text: this.text,
      reasoning: this.reasoning,
      ...(this.reason === undefined ? {} : { reason: this.reason }),
      ...(this.currentUsage() === undefined ? {} : { usage: this.currentUsage() }),
      ...(this.error === undefined ? {} : { error: this.error }),
      completed: this.completed,
    };
  }
}
