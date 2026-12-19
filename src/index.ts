import {
  type InferenceScopeProvider,
  type PluginContext,
  type PluginRunInvocation,
} from "@windline/sdk";
import { runCli } from "./cli.js";
import { createConfigExtension } from "./config.js";
import { OpenCodeRuntime, PROVIDER } from "./runtime.js";

const inferenceEditableFields = {
  "inference@1:RunStart": ["/model", "/effort", "/fast", "/maxOutputTokens"],
  "inference@1:Compaction": [],
} as const;

const inferenceEventSchemas = {
  "inference@1:RunStart": {
    type: "object",
    properties: {
      provider: { type: "string", const: PROVIDER },
      runId: { type: "string", minLength: 1 },
      caller: { type: "string", minLength: 1 },
      ownerUserId: { type: "string", minLength: 1 },
      model: { type: "string", minLength: 1 },
      effort: { enum: ["low", "medium", "high", "xhigh", "max"] },
      fast: { type: "boolean" },
      maxOutputTokens: { type: "integer", minimum: 1 },
      messageCount: { type: "integer", minimum: 0 },
      hasSystemPrompt: { type: "boolean" },
      hasTools: { type: "boolean" },
      hasOutputSchema: { type: "boolean" },
      allowNativeTools: { type: "boolean" },
    },
    required: ["provider", "caller", "model", "messageCount", "hasSystemPrompt", "hasTools", "hasOutputSchema", "allowNativeTools"],
    additionalProperties: false,
  },
  "inference@1:Compaction": {
    type: "object",
    properties: {
      owner: { type: "string", const: "harness" },
      provider: { type: "string", const: PROVIDER },
      runId: { type: "string", minLength: 1 },
      caller: { type: "string", minLength: 1 },
      ownerUserId: { type: "string", minLength: 1 },
      coversThroughMessageId: { type: "string", minLength: 1 },
      tokensBefore: { type: "integer", minimum: 0 },
      tokensAfter: { type: "integer", minimum: 0 },
      usage: {
        type: "object",
        properties: {
          inputTokens: { type: "number", minimum: 0 },
          outputTokens: { type: "number", minimum: 0 },
          reasoningTokens: { type: "number", minimum: 0 },
          cacheReadTokens: { type: "number", minimum: 0 },
          cacheWriteTokens: { type: "number", minimum: 0 },
          contextTokens: { type: "number", minimum: 0 },
        },
        required: ["inputTokens", "outputTokens"],
        additionalProperties: false,
      },
    },
    required: ["owner", "provider", "caller", "coversThroughMessageId"],
    additionalProperties: false,
  },
} as const;

const editableFields = { ...inferenceEditableFields } as const;
const eventSchemas = { ...inferenceEventSchemas } as const;

const methodNames = ["getCapabilities", "listModels", "run", "compact"] as const satisfies ReadonlyArray<keyof InferenceScopeProvider>;
let runtime: OpenCodeRuntime | undefined;
let activeContext: PluginContext | undefined;
const configuration = createConfigExtension(() => activeContext);

const inferenceScope = new Proxy(Object.create(null) as InferenceScopeProvider, {
  ownKeys: () => [...methodNames],
  getOwnPropertyDescriptor(_target, property) {
    if (typeof property !== "string" || !methodNames.includes(property as typeof methodNames[number])) return undefined;
    return {
      configurable: true,
      enumerable: true,
      value: (...args: unknown[]) => {
        if (!runtime) throw new Error("windline-opencode has not finished initializing.");
        const implementation = runtime.scope()[property as keyof InferenceScopeProvider] as (...values: unknown[]) => unknown;
        return implementation(...args);
      },
    };
  },
});

export default {
  config: configuration,
  scopes: { "inference@1": inferenceScope },
  editableFields,
  eventSchemas,
  async init(context: PluginContext): Promise<void> {
    activeContext = context;
    const opened = new OpenCodeRuntime();
    await opened.open(context);
    runtime = opened;
  },
  async unload(): Promise<void> {
    await runtime?.close();
    runtime = undefined;
    activeContext = undefined;
  },
  async run(invocation: PluginRunInvocation): Promise<number> {
    const current = runtime;
    if (!current) {
      console.error("windline-opencode has not finished initializing.");
      return 1;
    }
    return runCli(invocation, () => current.cliModels());
  },
};
