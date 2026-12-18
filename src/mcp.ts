import type { ToolBridge } from "./tools.js";

export function serveTools(bridge: ToolBridge, signal: AbortSignal) {
  const path = "/" + crypto.randomUUID();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== path) return new Response(null, { status: 404 });
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const { id, method, params } = (await req.json()) as any;
      if (id == null) return new Response(null, { status: 202 });
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
      if (method === "initialize")
        return reply({
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "windline", version: "1" },
        });
      if (method === "tools/list")
        return reply({
          tools: bridge.definitions.map((d) => ({
            name: d.name.replace(/^windline_/, ""),
            description: d.description,
            inputSchema: d.input,
          })),
        });
      const tool = bridge.definitions.find((d) => d.name === "windline_" + params?.name);
      if (method === "tools/call" && tool) {
        try {
          const result = await tool.execute(params.arguments ?? {}, { id: crypto.randomUUID(), signal });
          return reply({
            content: result.content.map((p) =>
              p.type === "file" ? { type: "image", mimeType: p.mime, data: p.uri.split(",")[1] } : p,
            ),
          });
        } catch {
          return reply({ isError: true, content: [{ type: "text", text: "Windline tool failed." }] });
        }
      }
      return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method" } });
    },
  });
  return {
    definition: { type: "http", name: "windline", url: String(new URL(path, server.url)), headers: [] },
    stop: () => server.stop(true),
  };
}
