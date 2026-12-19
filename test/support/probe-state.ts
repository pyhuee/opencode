import type { ConfigDescription, ConfigPatch, PluginContext } from "@windline/sdk";

let pluginContext: PluginContext | undefined;
const observed: Array<{ event: string; end: unknown }> = [];

export function bindProbeContext(context: PluginContext): void {
  pluginContext = context;
}

export async function callProbeScope(
  ref: "inference@1" | "agent@1",
  provider: string,
  method: string,
  ...args: unknown[]
): Promise<unknown> {
  if (!pluginContext) throw new Error("The Core integration probe has not initialized.");
  return await pluginContext.scopes.call(ref, provider, method, ...args);
}

export async function describeProbeConfig(token: string, plugin: string): Promise<ConfigDescription> {
  if (!pluginContext) throw new Error("The Core integration probe has not initialized.");
  return await pluginContext.config.describe(token, plugin);
}

export async function patchProbeConfig(
  token: string,
  plugin: string,
  revision: number,
  patch: ConfigPatch,
): Promise<ConfigDescription> {
  if (!pluginContext) throw new Error("The Core integration probe has not initialized.");
  return await pluginContext.config.patch(token, plugin, revision, patch);
}

export function recordProbeEvent(event: string, end: unknown): void {
  observed.push({ event, end });
}

export function probeEvents(): Array<{ event: string; end: unknown }> {
  return structuredClone(observed);
}

export function clearProbeEvents(): void {
  observed.length = 0;
}
