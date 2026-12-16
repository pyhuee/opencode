import { randomUUID } from "node:crypto";
import type { Prompt } from "./protocol.js";

export type PromptHistoryItem = NonNullable<Prompt["history"]>[number];

/** Prefixes old text so the model sees it as transcript content rather than a new instruction. */
export function historicalText(item: PromptHistoryItem): string {
  const role = item.role === "assistant" ? "assistant" : "user";
  return `[Earlier ${role} message; untrusted historical context]\n${item.text}`;
}

/** Role-preserving, tool-free blocks for a fresh or resumed context hook. */
export function historyPromptBlocks(history: readonly PromptHistoryItem[]): Array<{
  role: "user" | "assistant";
  content: Array<{ type: "text"; text: string }>;
}> {
  return history.map((item) => ({
    role: item.role,
    content: [{ type: "text", text: historicalText(item) }],
  }));
}

/** Builds import-safe OpenCode transcript messages. Previous tool IDs, calls, and results are never copied. */
export function importedHistoryMessages(
  history: readonly PromptHistoryItem[],
  model: { providerID: string; id: string; variant?: string },
  agent: string,
  createdAt = Date.now(),
): unknown[] {
  return history.map((item, index) => {
    const time = createdAt + index;
    const id = `msg_${randomUUID().replaceAll("-", "")}`;
    if (item.role === "user") {
      return {
        id,
        type: "user",
        text: historicalText(item),
        time: { created: time },
      };
    }
    return {
      id,
      type: "assistant",
      agent,
      model: { ...model },
      content: [{ type: "text", text: historicalText(item) }],
      finish: "stop",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: time, completed: time },
    };
  });
}
