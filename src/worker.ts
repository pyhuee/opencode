import type { InferenceError } from "@windline/sdk";
import type { FromChild, Job, Reply, ToChild } from "./protocol.js";
import { nativeError } from "./native-errors.js";
import { runNativeJob } from "./native.js";
import { createToolBridge } from "./tools.js";

type IpcProcess = NodeJS.Process & {
  send?: (message: unknown) => boolean;
  connected?: boolean;
  disconnect?: () => void;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates the small worker control protocol before accepting parent messages. */
export function isToChild(value: unknown): value is ToChild {
  if (!isRecord(value) || typeof value.type !== "string") return false;
  if (value.type === "cancel") return true;
  if (value.type === "start") {
    return isRecord(value.job) && ["tools", "models", "run", "compact"].includes(String(value.job.kind));
  }
  if (value.type === "decision") return typeof value.callId === "string" && typeof value.approved === "boolean";
  if (value.type === "answer") return typeof value.callId === "string" && (value.answer === undefined || typeof value.answer === "string");
  if (value.type === "result") {
    return typeof value.callId === "string" && isRecord(value.result) && Array.isArray(value.result.content);
  }
  return false;
}

function send(message: FromChild): void {
  const ipc = process as IpcProcess;
  if (ipc.connected === false || typeof ipc.send !== "function") return;
  ipc.send(message);
}

export async function executeJob(
  job: Job,
  signal: AbortSignal,
  emit: (message: FromChild) => void,
  onRuntime?: (runtime: Parameters<NonNullable<Parameters<typeof runNativeJob>[1]["onRuntime"]>>[0]) => void,
): Promise<Reply> {
  const toolBridge = job.kind === "run"
    ? createToolBridge(job.tools, (message) => emit(message))
    : undefined;
  try {
    return await runNativeJob(job, {
      signal,
      ...(toolBridge ? { toolBridge } : {}),
      emit: (event) => emit({ type: "event", event }),
      ...(onRuntime ? { onRuntime } : {}),
    });
  } finally {
    toolBridge?.close("The OpenCode worker finished.");
  }
}

function genericWorkerError(): InferenceError {
  return {
    code: "provider_error",
    message: "The OpenCode worker could not complete the request.",
    retryable: false,
  };
}

function startWorker(): void {
  const ipc = process as IpcProcess;
  let started = false;
  let disconnected = false;
  let controller: AbortController | undefined;
  let activeToolBridge: ReturnType<typeof createToolBridge> | undefined;
  let runtime: { close(): Promise<void> } | undefined;

  const finishProcess = () => {
    ipc.disconnect?.();
    setTimeout(() => process.exit(0), 25).unref?.();
  };

  process.on("disconnect", () => {
    disconnected = true;
    controller?.abort();
    activeToolBridge?.close("The OpenCode parent disconnected.");
    void runtime?.close().catch(() => undefined);
    const timer = setTimeout(() => process.exit(0), 1_000);
    timer.unref?.();
  });

  process.on("message", (raw: unknown) => {
    if (!isToChild(raw)) {
      send({ type: "error", error: genericWorkerError() });
      finishProcess();
      return;
    }
    if (raw.type === "cancel") {
      controller?.abort();
      activeToolBridge?.close("The OpenCode request was cancelled.");
      return;
    }
    if (raw.type === "decision") {
      activeToolBridge?.decide(raw.callId, raw.approved);
      return;
    }
    if (raw.type === "answer") {
      activeToolBridge?.answer(raw.callId, raw.answer);
      return;
    }
    if (raw.type === "result") {
      activeToolBridge?.accept(raw.callId, raw.result);
      return;
    }
    if (started) {
      send({ type: "error", error: genericWorkerError() });
      finishProcess();
      return;
    }
    started = true;
    controller = new AbortController();
    if (raw.job.kind === "run") {
      activeToolBridge = createToolBridge(raw.job.tools, (message) => send(message));
    }
    const bridge = activeToolBridge;
    void runNativeJob(raw.job, {
      signal: controller.signal,
      ...(bridge ? { toolBridge: bridge } : {}),
      emit: (event) => send({ type: "event", event }),
      onRuntime: (value) => { runtime = value; },
    }).then((reply) => {
      if (!disconnected) send({ type: "done", reply });
    }).catch((error: unknown) => {
      if (!disconnected) send({ type: "error", error: nativeError(error) });
    }).finally(() => {
      activeToolBridge?.close("The OpenCode worker finished.");
      finishProcess();
    });
  });
}

if (import.meta.main) startWorker();
