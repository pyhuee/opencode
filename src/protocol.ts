import type {
  InferenceError,
  InferenceRunResult,
  InferenceStreamEvent,
  InferenceToolSpec,
  JsonSchema,
  ModelInfo,
  ReasoningEffort,
  TokenUsage,
  ToolResult,
} from "@windline/sdk";

export type { CompactionReport, ContextHandoff, HandoffEntry, HandoffEntryPart, TokenUsage } from "@windline/sdk";

export type Auth = {
  providers: Record<string, { apiKey: string; baseURL?: string }>;
  fingerprint: string;
  definitions?: Record<string, import("./profile.js").Provider>;
};

export type Prompt = {
  text: string;
  files: { uri: string; name?: string }[];
  history?: { role: "user" | "assistant"; text: string }[];
};

export const nativeToolIds: readonly string[] = [
  "read",
  "glob",
  "grep",
  "shell",
  "write",
  "edit",
  "patch",
  "webfetch",
  "websearch",
  "question",
];

export type NativeTool = { name: string; permission: string };

export type Job =
  | { kind: "tools" }
  | { kind: "models"; auth: Auth }
  | {
      kind: "run";
      auth: Auth;
      model: string;
      effort?: ReasoningEffort;
      fast?: boolean;
      systemPrompt?: string;
      maxOutputTokens?: number;
      outputSchema?: JsonSchema;
      tools: InferenceToolSpec[];
      nativeTools?: NativeTool[];
      disableOpenCodeTools?: boolean;
      disabledTools?: string[];
      prompt: Prompt;
      resume?: string;
    }
  | { kind: "compact"; disableOpenCodeTools?: boolean; disabledTools?: string[]; auth: Auth; model: string; resume: string };

export type Reply =
  | { kind: "tools"; tools: NativeTool[] }
  | { kind: "models"; models: ModelInfo[] }
  | { kind: "run"; nativeId: string; result: InferenceRunResult; contextWindow?: number }
  | { kind: "compact"; summary: string | null; usage?: TokenUsage }
  | { kind: "missing" };

export type ToChild =
  | { type: "start"; job: Job }
  | { type: "result"; callId: string; result: ToolResult }
  | { type: "decision"; callId: string; approved: boolean }
  | { type: "answer"; callId: string; answer?: string }
  | { type: "cancel" };

export type FromChild =
  | { type: "event"; event: InferenceStreamEvent }
  | { type: "approval"; callId: string; name: string; input: unknown }
  | { type: "question"; callId: string; prompt: string; options?: { label: string; description?: string }[] }
  | { type: "call"; callId: string; name: string; input: unknown }
  | { type: "done"; reply: Reply }
  | { type: "error"; error: InferenceError };
