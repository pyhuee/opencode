import { afterEach, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { createLocalOpenAIApi, requestText } from "./fixtures/openai-api.js";
import {
  createWindlineHome,
  grantAgentAndProviderPermissions,
  offlineConfig,
  offlineModel,
  providerName,
  runCoreCli,
  type WindlineHome,
} from "./support/harness.js";
import { readNativeSessions } from "./support/native-database.js";

const homes: WindlineHome[] = [];
const apis: Array<Awaited<ReturnType<typeof createLocalOpenAIApi>>> = [];
const sdkStartTimeoutMs = 300_000;

afterEach(async () => {
  for (const api of apis.splice(0)) await api.close();
  for (const home of homes.splice(0)) await home.dispose();
});

it("recalls an exact nonce across separate Core CLI send and resume processes on one native session", async () => {
  const nonce = `offline-recall-${randomBytes(20).toString("hex")}`;
  const firstInput = `Remember this exact token for my next turn: ${nonce}. Reply with only ACK.`;
  const secondInput = "Reply with only the exact token I asked you to remember.";
  const api = await createLocalOpenAIApi((_request, index) => ({
    type: "text",
    text: index === 0 ? "ACK" : nonce,
  }));
  apis.push(api);

  const home = await createWindlineHome({
    config: offlineConfig(api.baseURL),
    installAgent: true,
  });
  homes.push(home);
  await grantAgentAndProviderPermissions(home.home);

  // Catalog availability is checked before the first Agent turn. Inference then
  // targets only the test's loopback OpenAI-compatible endpoint.
  const catalogResult = await runCoreCli(home.env, ["plugin", "opencode", "models", "--json"]);
  expectCliSuccess(catalogResult, "OpenCode model catalog");
  const catalog = parseJson<Array<{ id: string }>>(catalogResult.stdout, "OpenCode model catalog");
  expect(catalog.map(({ id }) => id)).toContain(offlineModel);
  expect(api.requests).toHaveLength(0);

  const projectResult = await runCoreCli(home.env, [
    "plugin", "agent", "project", "create",
    "--name", "OpenCode loopback resume fixture",
    "--workspace", home.workspace,
    "--provider", providerName,
    "--model", offlineModel,
    "--json",
  ]);
  expectCliSuccess(projectResult, "Agent project creation");
  const project = parseJson<{ id: string }>(projectResult.stdout, "Agent project creation");

  const sessionResult = await runCoreCli(home.env, [
    "plugin", "agent", "session", "create",
    "--project", project.id,
    "--provider", providerName,
    "--model", offlineModel,
    "--json",
  ]);
  expectCliSuccess(sessionResult, "Agent session creation");
  const session = parseJson<{ id: string }>(sessionResult.stdout, "Agent session creation");

  // These are distinct Core CLI processes, and each one starts an isolated SDK
  // runtime. Leave enough time for cold OpenCode startup on slower CI runners.
  const sent = await runCoreCli(home.env, [
    "plugin", "agent", "session", "send", session.id, firstInput, "--json",
  ], undefined, sdkStartTimeoutMs);
  expectCliSuccess(sent, "Agent session send");
  expect(parseJson<{ sessionId: string; outcome: string; text: string }>(sent.stdout, "Agent session send"))
    .toMatchObject({ sessionId: session.id, outcome: "completed", text: "ACK" });

  const afterSend = await readNativeSessions(home.providerDataDir);
  expect(afterSend).toHaveLength(1);
  expect(afterSend[0]!.id).toMatch(/^ses_[A-Za-z0-9]{26}$/);
  expect(afterSend[0]!.model).toMatchObject({ providerID: "openai", id: "gpt-5.4-mini" });
  expect(afterSend[0]!.userTexts.filter((text) => text === firstInput)).toHaveLength(1);

  const resumed = await runCoreCli(home.env, [
    "plugin", "agent", "session", "resume", session.id, "--json",
  ], `${secondInput}\n`, sdkStartTimeoutMs);
  expectCliSuccess(resumed, "Agent session resume");
  const turns = parseJsonLines<Array<{ sessionId: string; outcome: string; text: string }>>(resumed.stdout, "Agent session resume");
  expect(turns).toHaveLength(1);
  expect(turns[0]).toMatchObject({ sessionId: session.id, outcome: "completed", text: nonce });

  expect(api.requests).toHaveLength(2);
  for (const request of api.requests) {
    const destination = new URL(request.url, api.baseURL);
    expect(destination.hostname).toBe("127.0.0.1");
    expect(destination.port).toBe(new URL(api.baseURL).port);
    expect(["/v1/responses", "/v1/chat/completions"]).toContain(destination.pathname);
  }
  expect(requestText(api.requests[0]!)).toContain(nonce);
  expect(requestText(api.requests[1]!)).toContain(secondInput);

  const afterResume = await readNativeSessions(home.providerDataDir);
  expect(afterResume).toHaveLength(1);
  expect(afterResume[0]!.id).toBe(afterSend[0]!.id);
  expect(afterResume[0]!.databasePath).toBe(afterSend[0]!.databasePath);
  expect(afterResume[0]!.model).toMatchObject({ providerID: "openai", id: "gpt-5.4-mini" });
  expect(afterResume[0]!.userTexts.filter((text) => text === firstInput)).toHaveLength(1);
  expect(afterResume[0]!.userTexts.filter((text) => text === secondInput)).toHaveLength(1);
}, 660_000);

function expectCliSuccess(result: { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; timedOut: boolean }, label: string): void {
  expect(result.timedOut, `${label} timed out.\n${result.stderr}`).toBe(false);
  expect({ code: result.code, signal: result.signal, stderr: result.stderr }, `${label} failed.\n${result.stderr}\n${result.stdout}`)
    .toEqual({ code: 0, signal: null, stderr: "" });
}

function parseJson<T>(text: string, label: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${label} did not return valid JSON: ${text}`);
  }
}

function parseJsonLines<T extends unknown[]>(text: string, label: string): T {
  try {
    return text.trim().split("\n").map((line) => JSON.parse(line)) as T;
  } catch {
    throw new Error(`${label} did not return valid JSON lines: ${text}`);
  }
}
