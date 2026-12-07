import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import express from "express";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// SDK v2: one HTTP entry serves both protocol eras, stateless.
let base = "";
let close = () => {};

beforeAll(async () => {
  vi.resetModules();
  const { handleMcp, mcpGuards } = await import("./index.ts");
  const app = express();
  app.post("/mcp", (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    req.principal = { uid: "u1", token: "t" };
    next();
  }, ...mcpGuards, handleMcp);
  const server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});
afterAll(() => close());

const post = (body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}/mcp`, {
    method: "POST",
    headers: { accept: "application/json, text/event-stream", "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

async function message(r: Response): Promise<Record<string, any>> {
  const text = await r.text();
  const data = text.split("\n").find((l) => l.startsWith("data:"));
  return JSON.parse(data ? data.slice(5) : text);
}

describe("protocol eras over one stateless entry", () => {
  it("a 2025-11-25 client: initialize negotiates 2025-11-25 and gets no session id", async () => {
    const r = await post({ jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "old", version: "1" } } });
    expect(r.status).toBe(200);
    expect(r.headers.get("mcp-session-id")).toBeNull();
    const m = await message(r);
    expect(m.result.protocolVersion).toBe("2025-11-25");
    expect(m.result.serverInfo.name).toBe("Kamai MCP Server");
  });

  it("a 2025-11-25 client lists the tools without a handshake (stateless)", async () => {
    const r = await post({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, { "mcp-protocol-version": "2025-11-25" });
    expect(r.status).toBe(200);
    expect((await message(r)).result.tools.length).toBeGreaterThan(10);
  });

  it("a 2026-07-28 client: the v2 client connects (server/discover) and lists the same tools", async () => {
    const client = new Client({ name: "new", version: "1" }, { versionNegotiation: { mode: "auto" } });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
    expect(client.getProtocolEra()).toBe("modern");
    expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
    expect(client.getServerVersion()?.name).toBe("Kamai MCP Server");
    const modern = (await client.listTools()).tools.map((t) => t.name).sort();
    const legacy = (await message(await post({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} },
      { "mcp-protocol-version": "2025-11-25" }))).result.tools.map((t: { name: string }) => t.name).sort();
    expect(modern).toEqual(legacy);
    await client.close();
  });

  it("an unknown future protocol version gets a clean 400, not a crash or a hang", async () => {
    const r = await post({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} }, { "mcp-protocol-version": "2099-01-01" });
    expect(r.status).toBe(400);
    const m = await message(r);
    expect(m.error?.code, JSON.stringify(m)).toBeLessThan(0);
  });

  it("refuses a browser Origin other than our own (DNS rebinding), and takes requests without one", async () => {
    const init = { jsonrpc: "2.0", id: 6, method: "tools/list", params: {} };
    expect((await post(init, { "mcp-protocol-version": "2025-11-25", origin: "https://evil.example" })).status).toBe(403);
    expect((await post(init, { "mcp-protocol-version": "2025-11-25" })).status).toBe(200);
  });

  it("cache hints: 60 s private on discover and the lists, 0 on resources/read, none in the 2025 era", async () => {
    const seen: Record<string, Record<string, unknown>> = {};
    const tap = async (url: string | URL | Request, init?: RequestInit) => {
      const r = await fetch(url, init);
      const method = JSON.parse(String(init?.body ?? "{}")).method;
      if (method && r.ok) seen[method] = (await message(r.clone())).result;
      return r;
    };
    const client = new Client({ name: "new", version: "1" }, { versionNegotiation: { mode: "auto" } });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { fetch: tap }));
    await client.listTools();
    const { resources } = await client.listResources();
    await client.readResource({ uri: resources[0]!.uri });
    await client.close();
    for (const method of ["server/discover", "tools/list", "resources/list"]) {
      expect(seen[method], method).toMatchObject({ ttlMs: 60_000, cacheScope: "private" });
    }
    expect(seen["resources/read"]).toMatchObject({ ttlMs: 0, cacheScope: "private" });
    const legacy = (await message(await post({ jsonrpc: "2.0", id: 5, method: "tools/list", params: {} },
      { "mcp-protocol-version": "2025-11-25" }))).result;
    expect(legacy).not.toHaveProperty("ttlMs");
    expect(legacy).not.toHaveProperty("cacheScope");
  });

  it("refuses subscriptions/listen: nothing here pushes server to client, so no stream is held open", async () => {
    const client = new Client({ name: "new", version: "1" }, { versionNegotiation: { mode: "auto" } });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
    await expect(client.listen({ toolsListChanged: true } as never, { timeout: 5000 })).rejects.toThrow(/[Ss]ubscription limit/);
    await client.close();
  });
});

describe("an unknown widget (QA -234 diff 2)", () => {
  it("is resource-not-found, -32602 on the wire in the 2025 era too", async () => {
    const r = await post({ jsonrpc: "2.0", id: 7, method: "resources/read", params: { uri: "ui://kamai/nope@v1.html" } },
      { "mcp-protocol-version": "2025-11-25" });
    const m = await message(r);
    expect(m.error?.code).toBe(-32602);
    expect(m.error?.message).toMatch(/Unknown Kamai widget: nope/);
    expect(m.error?.data?.uri).toBe("ui://kamai/nope@v1.html");
  });
});

describe("an unknown input key: handled as on SDK 1.30", () => {
  it("a raw-shape tool strips it, a strict one refuses it", async () => {
    const { connect, errorText, stubApi } = await import("./testing/harness.ts");
    const calls = stubApi({ "PATCH /v1/projects/p1": { body: { id: "p1", name: "X", description: "" } } });
    const client = await connect({ queryTools: true });
    const stripped = await client.callTool({ name: "update_project", arguments: { project_id: "p1", name: "X", surprise: 1 } });
    expect(stripped.isError).toBeFalsy();
    expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([{ name: "X" }]);
    const refused = await client.callTool({ name: "list_blueprints", arguments: { surprise: 1 } });
    expect(refused.isError).toBe(true);
    expect(errorText(refused)).toMatch(/Input validation error/);
    vi.unstubAllGlobals();
  });
});
