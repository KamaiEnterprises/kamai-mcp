import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import express from "express";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const ALLOWED = ["initialize", "ping", "resources/list", "resources/read", "resources/templates/list", "server/discover", "tools/call", "tools/list"];

// Copilot's Entra SSO on SDK v2: a Microsoft account with no Kamai binding reaches only the handshake, the listings and
// the static widgets; every tools/call is the connect link; nothing else a v2 server registers is served. Both eras.

let base = "";
let close = () => {};
let CONNECT_TEXT = "";
const apiCalls: { url: string; auth: string | null }[] = [];

beforeAll(async () => {
  vi.resetModules();
  process.env.KAMAI_QUERY_TOOLS = "on";
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!base || !url.startsWith(base)) apiCalls.push({ url, auth: new Headers(init?.headers).get("authorization") });
    return realFetch(input, init);
  });
  ({ CONNECT_TEXT } = await import("./entra.ts"));
  const { handleMcp, mcpGuards } = await import("./index.ts");
  const app = express();
  app.post("/mcp", (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    req.principal = { uid: "", token: "", entraUnlinked: true };
    next();
  }, ...mcpGuards, handleMcp);
  const server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});
afterAll(() => {
  delete process.env.KAMAI_QUERY_TOOLS;
  close();
  vi.unstubAllGlobals();
});

const post = (body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}/mcp`, {
    method: "POST",
    headers: { accept: "application/json, text/event-stream", "content-type": "application/json", "mcp-protocol-version": "2025-11-25", ...headers },
    body: JSON.stringify(body),
  });

async function message(r: Response): Promise<Record<string, any>> {
  const text = await r.text();
  const data = text.split("\n").find((l) => l.startsWith("data:"));
  return JSON.parse(data ? data.slice(5) : text);
}

describe("an unlinked Microsoft account, 2025-era", () => {
  it("lists the tools and answers a tool call with the connect link", async () => {
    const tools = (await message(await post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }))).result.tools;
    expect(tools.length).toBeGreaterThan(10);
    const call = await message(await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tools[0].name, arguments: {} } }));
    expect(call.result).toEqual({ content: [{ type: "text", text: CONNECT_TEXT }], isError: true });
    const unknown = await message(await post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "no_such_tool", arguments: {} } }));
    expect(unknown.result?.content?.[0]?.text).toBe(CONNECT_TEXT);
  });

  it("reads a static widget but nothing outside ui://", async () => {
    const list = (await message(await post({ jsonrpc: "2.0", id: 4, method: "resources/list", params: {} }))).result.resources;
    const ui = list.find((r: { uri: string }) => r.uri.startsWith("ui://"));
    const read = await message(await post({ jsonrpc: "2.0", id: 5, method: "resources/read", params: { uri: ui.uri } }));
    expect(read.result.contents[0].text.length).toBeGreaterThan(100);
    const other = await message(await post({ jsonrpc: "2.0", id: 6, method: "resources/read", params: { uri: "https://evil.example/x" } }));
    expect(other.error).toBeTruthy();
  });

  it.each(["prompts/list", "prompts/get", "completion/complete", "logging/setLevel", "tasks/list", "tasks/get", "resources/subscribe"])(
    "does not serve %s",
    async (method) => {
      const m = await message(await post({ jsonrpc: "2.0", id: 7, method, params: { name: "x", level: "info", ref: { type: "ref/prompt", name: "x" }, argument: { name: "a", value: "b" }, taskId: "t", uri: "ui://kamai/projects@v1.html" } }));
      expect(m.error, JSON.stringify(m)).toBeTruthy();
    },
  );

  it("never reaches the Kamai API at all, query tools on", async () => {
    const tools = (await message(await post({ jsonrpc: "2.0", id: 8, method: "tools/list", params: {} }))).result.tools;
    expect(tools.map((t: { name: string }) => t.name)).toContain("count_elements");
    expect(apiCalls, JSON.stringify(apiCalls)).toEqual([]);
  });
});

describe("an unlinked Microsoft account, 2026-07-28 era", () => {
  it("connects with server/discover, lists the tools, and gets the connect link on a call", async () => {
    const client = new Client({ name: "copilot-like", version: "1" }, { versionNegotiation: { mode: "auto" } });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
    expect(client.getProtocolEra()).toBe("modern");
    const tools = (await client.listTools()).tools;
    expect(tools.length).toBeGreaterThan(10);
    const result = await client.callTool({ name: tools[0]!.name, arguments: {} });
    expect(result).toMatchObject({ content: [{ type: "text", text: CONNECT_TEXT }], isError: true });
    await client.close();
    expect(apiCalls).toEqual([]);
  });
});

describe("the lock itself", () => {
  it("leaves only the allowed methods on a fully built server, whatever it registered", async () => {
    const { buildServer } = await import("./server.ts");
    const { lockToConnectLink, unlinkedServedMethods } = await import("./entra.ts");
    const server = buildServer({ uid: "", token: "" }, {}, { queryTools: true, integrityTools: true, panelSignIn: true, hostProbe: true });
    const before = unlinkedServedMethods(server.server);
    lockToConnectLink(server.server);
    const after = unlinkedServedMethods(server.server);
    expect(after.every((m) => ALLOWED.includes(m)), `${after}`).toBe(true);
    expect(before.length).toBeGreaterThanOrEqual(after.length);
  });
});

// The SDK may install handlers while connecting, so the lock runs again after
// connect. Here connect installs one; the served set after connect must still be the allowed one, in both eras.
describe("handlers installed during connect", () => {
  const connected: object[] = [];
  beforeAll(async () => {
    const { buildServer } = await import("./server.ts");
    const proto = Object.getPrototypeOf(buildServer({ uid: "", token: "" }, {}).server) as { connect: (t: unknown) => Promise<void> };
    const connect = proto.connect;
    vi.spyOn(proto, "connect").mockImplementation(async function (this: { _requestHandlers: Map<string, unknown> }, transport: unknown) {
      await connect.call(this, transport);
      this._requestHandlers.set("prompts/list", () => ({ prompts: [{ name: "installed-at-connect" }] }));
      connected.push(this);
    });
  });
  afterAll(() => vi.restoreAllMocks());

  it("are not served to an unlinked account, 2025-era", async () => {
    const m = await message(await post({ jsonrpc: "2.0", id: 9, method: "prompts/list", params: {} }));
    expect(connected.length).toBeGreaterThan(0);
    expect(m.error, JSON.stringify(m)).toBeTruthy();
    expect(JSON.stringify(m)).not.toContain("installed-at-connect");
  });

  it("are not served to an unlinked account, 2026-07-28 era", async () => {
    const before = connected.length;
    const client = new Client({ name: "copilot-like", version: "1" }, { versionNegotiation: { mode: "auto" } });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
    const result = await client.callTool({ name: "view_projects", arguments: {} });
    expect(result).toMatchObject({ content: [{ type: "text", text: CONNECT_TEXT }], isError: true });
    await client.close();
    expect(connected.length).toBeGreaterThan(before);
  });

  it("leave only the allowed methods on every connected server", async () => {
    const { unlinkedServedMethods } = await import("./entra.ts");
    expect(connected.length).toBeGreaterThan(1);
    for (const low of connected) {
      const served = unlinkedServedMethods(low);
      expect(served.every((m) => ALLOWED.includes(m)), `${served}`).toBe(true);
    }
  });
});
