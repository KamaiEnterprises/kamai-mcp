import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import express from "express";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// A request with no Authorization header at all reaches the handshake and
// tools/list, nothing else; every other request keeps requireBearer's 401 with WWW-Authenticate.

const OPEN = ["initialize", "notifications/initialized", "ping", "resources/list", "server/discover", "tools/list"];
// Each of these answers HTTP 401 + WWW-Authenticate with no token.
const BEHIND_SIGN_IN = ["resources/read", "resources/templates/list", "tools/call", "prompts/list", "prompts/get", "completion/complete", "logging/setLevel"];
const COPILOT_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36 Edg/91.0.864.59";
const SIGNED_IN = { uid: "u1", token: "t", email: "u1@example.test" };
const FLAGS = { queryTools: true, integrityTools: true, panelSignIn: true, hostProbe: true, printedTables: true, rotation: true, markups: true, viewCommands: true, reprocess: true };
const CHATGPT_UA = "openai-mcp/1.0.0";
const GENERIC_UA = "directory-health-check/1.0";

let base = "";
let close = () => {};
const upstream: { url: string; auth: string | null }[] = [];
let API_BASE_URL = "";
let AUTH_ISSUER = "";

beforeAll(async () => {
  vi.resetModules();
  vi.stubEnv("KAMAI_QUERY_TOOLS", "on");
  vi.stubEnv("MCP_ANON_DISCOVERY", "on");
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!base || !url.startsWith(base)) upstream.push({ url, auth: new Headers(init?.headers).get("authorization") });
    return realFetch(input, init);
  });
  ({ API_BASE_URL, AUTH_ISSUER } = await import("./config.ts"));
  const { anonymousMethods } = await import("./config.ts");
  const { ANON_OPEN, handleMcp, mcpGuards, mountMcp } = await import("./index.ts");
  const app = express();
  mountMcp(app, "/mcp");
  mountMcp(app, "/off", anonymousMethods({ MCP_ANON_DISCOVERY: "off" }));
  // A gate that opened only ping: the anonymous server behind it must be locked to that, not to the full list.
  app.post("/narrowed", (_req: express.Request, res: express.Response, next: express.NextFunction) => {
    res.locals[ANON_OPEN] = new Set(["ping"]);
    next();
  }, ...mcpGuards, handleMcp);
  app.post("/signed", (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    req.principal = { ...SIGNED_IN };
    next();
  }, ...mcpGuards, handleMcp);
  // No open-method check in front: what the anonymous server itself answers (layer 2).
  app.post("/unguarded", ...mcpGuards, handleMcp);
  const server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});
afterAll(() => {
  close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { accept: "application/json, text/event-stream", "content-type": "application/json", "mcp-protocol-version": "2025-11-25", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

async function message(r: Response): Promise<Record<string, any>> {
  const text = await r.text();
  const data = text.split("\n").find((l) => l.startsWith("data:"));
  return JSON.parse(data ? data.slice(5) : text);
}

const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "glama", version: "1" } } };
const toolsList = { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} };

const paramsFor = { name: "x", arguments: {}, uri: "ui://kamai/projects@v1.html", level: "info", ref: { type: "ref/prompt", name: "x" }, argument: { name: "a", value: "b" }, taskId: "t", requestId: 1, ...initialize.params };

async function everyMethod(): Promise<{ requests: string[]; notifications: string[] }> {
  const { buildServer } = await import("./server.ts");
  const { ANONYMOUS } = await import("./auth.ts");
  const { unlinkedServedMethods, servedNotifications } = await import("./entra.ts");
  const low = buildServer(ANONYMOUS, { userAgent: CHATGPT_UA, chatgpt: true }, FLAGS).server;
  const extra = ["server/discover", ...BEHIND_SIGN_IN, "tasks/list", "tasks/get", "resources/subscribe", "resources/unsubscribe", "subscriptions/listen", "resources/list"];
  const requests = [...new Set([...unlinkedServedMethods(low), ...extra])].sort();
  const notifications = [...new Set([...servedNotifications(low), "notifications/initialized", "notifications/cancelled", "notifications/roots/list_changed"])].sort();
  return { requests, notifications };
}

const expectChallenge = async (r: Response, suffix = "/mcp") => {
  expect(r.status).toBe(401);
  expect(r.headers.get("www-authenticate")).toContain(`resource_metadata="`);
  expect(r.headers.get("www-authenticate")).toContain(`/.well-known/oauth-protected-resource${suffix}"`);
  expect(await r.json()).toEqual({ error: "invalid_token", error_description: "missing bearer token" });
};

describe("no Authorization header, 2025 era", () => {
  it("answers initialize, notifications/initialized, ping and tools/list", async () => {
    const init = await post("/mcp", initialize, { "user-agent": GENERIC_UA });
    expect(init.status).toBe(200);
    expect((await message(init)).result.serverInfo.name).toBe("Kamai MCP Server");
    const note = await post("/mcp", { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(note.status).toBe(202);
    const ping = await post("/mcp", { jsonrpc: "2.0", id: 3, method: "ping" });
    expect((await message(ping)).result).toEqual({});
    const tools = (await message(await post("/mcp", toolsList))).result.tools;
    expect(tools.map((t: { name: string }) => t.name)).toContain("count_elements");
  });

  it("answers tools/call with requireBearer's HTTP 401 and WWW-Authenticate, not a JSON-RPC error", async () => {
    await expectChallenge(await post("/mcp", { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "view_projects", arguments: {} } }));
  });

  it.each(BEHIND_SIGN_IN)("%s stays behind sign-in: HTTP 401 + WWW-Authenticate", async (method) => {
    await expectChallenge(await post("/mcp", { jsonrpc: "2.0", id: 5, method, params: paramsFor }));
  });

  it("walks every registered method: only the open ones answer, every other one is a 401", async () => {
    const { requests, notifications } = await everyMethod();
    expect(requests.length).toBeGreaterThan(8);
    for (const method of BEHIND_SIGN_IN) expect(requests).toContain(method);
    for (const method of requests) {
      const r = await post("/mcp", { jsonrpc: "2.0", id: 5, method, params: paramsFor });
      if (OPEN.includes(method)) expect(r.status, method).toBe(200);
      else await expectChallenge(r);
    }
    for (const method of notifications) {
      const r = await post("/mcp", { jsonrpc: "2.0", method, params: { requestId: 1 } });
      if (OPEN.includes(method)) expect(r.status, method).toBe(202);
      else await expectChallenge(r);
    }
  });

  it("refuses a body with no method, the way it refused before", async () => {
    await expectChallenge(await post("/mcp", { jsonrpc: "2.0", id: 6, result: {} }));
  });

  it("answers at bare root too, and the challenge points at the root resource", async () => {
    const { mountMcp } = await import("./index.ts");
    const app = express();
    mountMcp(app, "/");
    const server = app.listen(0);
    const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    try {
      const headers = { accept: "application/json, text/event-stream", "content-type": "application/json", "mcp-protocol-version": "2025-11-25" };
      const listed = await fetch(root, { method: "POST", headers, body: JSON.stringify(toolsList) });
      expect(listed.status).toBe(200);
      const call = await fetch(root, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "resources/read", params: { uri: "ui://kamai/projects@v1.html" } }) });
      await expectChallenge(call, "");
    } finally {
      server.close();
    }
  });

  it("parses under the same guards: media type, size, batch", async () => {
    expect((await post("/mcp", JSON.stringify(toolsList), { "content-type": "text/plain" })).status).toBe(415);
    expect((await post("/mcp", { ...toolsList, params: { pad: "x".repeat(2 * 1024 * 1024) } })).status).toBe(413);
    expect((await post("/mcp", [toolsList, { ...toolsList, id: 9 }])).status).toBe(400);
    expect((await post("/mcp", "{not json")).status).toBe(400);
  });

  it("keeps the DNS-rebinding Origin check", async () => {
    const r = await post("/mcp", toolsList, { origin: "https://evil.example" });
    expect(r.status).toBe(403);
  });

  it("keeps GET and DELETE behind requireBearer", async () => {
    await expectChallenge(await fetch(`${base}/mcp`, { method: "GET", headers: { accept: "text/event-stream" } }));
    await expectChallenge(await fetch(`${base}/mcp`, { method: "DELETE" }));
  });

  it("logs one mcp_anonymous_discovery line per method and user agent an hour", async () => {
    const lines: string[] = [];
    const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    });
    try {
      for (let i = 0; i < 3; i++) await post("/mcp", toolsList, { "user-agent": "once-per-hour-probe/1" });
    } finally {
      write.mockRestore();
    }
    const events = lines.map((l) => JSON.parse(l)).filter((l) => l.event_name === "mcp_anonymous_discovery");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ severity: "INFO", event_data: { method: "tools/list", client: "other", user_agent: "once-per-hour-probe/1" } });
    expect(events[0].user_data).toBeUndefined();
  });
});

describe("an Authorization header present keeps today's path", () => {
  it.each([
    ["a garbage bearer", "Bearer not-a-jwt"],
    ["an expired-looking JWT", "Bearer eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1MSIsImV4cCI6MX0.c2ln"],
    ["another scheme", "Basic dTpw"],
    ["an empty header", ""],
  ])("%s: initialize and tools/list answer 401", async (_name, authorization) => {
    for (const body of [initialize, toolsList]) {
      const r = await post("/mcp", body, { authorization });
      expect(r.status).toBe(401);
      expect(r.headers.get("www-authenticate")).toContain("Bearer");
    }
  });
});

describe("MCP_ANON_DISCOVERY", () => {
  it("off: every tokenless method is a 401, as before", async () => {
    await expectChallenge(await post("/off", initialize), "");
    await expectChallenge(await post("/off", toolsList), "");
  });

  it("is trimmed and case-folded, and only on/true/1 opens it", async () => {
    const { anonymousMethods } = await import("./config.ts");
    for (const on of ["on", "On", "ON", "true", "True", "TRUE", "1", " 1 ", " true "]) {
      expect([...anonymousMethods({ MCP_ANON_DISCOVERY: on })].sort(), String(on)).toEqual(OPEN);
    }
    for (const off of ["off", "OFF", "false", "False", "FALSE", "0", "no", "of", "list", " ", "\t"]) {
      expect(anonymousMethods({ MCP_ANON_DISCOVERY: off }).size, JSON.stringify(off)).toBe(0);
    }
  });

  it("unset is closed", async () => {
    const { anonymousMethods } = await import("./config.ts");
    expect(anonymousMethods({}).size).toBe(0);
    expect(anonymousMethods({ MCP_ANON_DISCOVERY: undefined }).size).toBe(0);
  });

  it("empty is closed", async () => {
    const { anonymousMethods } = await import("./config.ts");
    expect(anonymousMethods({ MCP_ANON_DISCOVERY: "" }).size).toBe(0);
  });

  it("off: no anonymous server is ever built", async () => {
    const { McpServer } = await import("@modelcontextprotocol/server");
    const connect = vi.spyOn(McpServer.prototype, "connect");
    try {
      for (const body of [initialize, toolsList, { jsonrpc: "2.0", id: 3, method: "ping" }]) await expectChallenge(await post("/off", body), "");
      expect(connect).not.toHaveBeenCalled();
    } finally {
      connect.mockRestore();
    }
  });
});

describe("no Authorization header, 2026-07-28 era", () => {
  it("connects with server/discover and lists the tools; a tool call is refused", async () => {
    const client = new Client({ name: "directory", version: "1" }, { versionNegotiation: { mode: "auto" } });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
    expect(client.getProtocolEra()).toBe("modern");
    expect((await client.listTools()).tools.length).toBeGreaterThan(10);
    await expect(client.callTool({ name: "view_projects", arguments: {} })).rejects.toThrow();
    await client.close();
  });
});

describe("the anonymous tool list is the signed-in one", () => {
  // A Copilot agent whose OAuth client is in ONEDRIVE_CONNECT_CLIENT_IDS gets find_onedrive_pdf and
  // upload_from_onedrive signed in: the one listing that depends on the principal. Every other client's is equal.
  it.each([["ChatGPT", CHATGPT_UA], ["a generic client", GENERIC_UA], ["Copilot, client not listed for OneDrive", COPILOT_UA]])(
    "%s",
    async (_name, ua) => {
      const anonymous = (await message(await post("/mcp", toolsList, { "user-agent": ua }))).result.tools;
      const signedIn = (await message(await post("/signed", toolsList, { "user-agent": ua }))).result.tools;
      expect(anonymous.length).toBeGreaterThan(10);
      expect(anonymous).toEqual(signedIn);
    },
  );
});

describe("the anonymous resource list is the signed-in one", () => {
  it.each([["ChatGPT", CHATGPT_UA], ["a generic client", GENERIC_UA], ["Copilot", COPILOT_UA]])("%s", async (_name, ua) => {
    const list = { jsonrpc: "2.0", id: 13, method: "resources/list", params: {} };
    const anonymous = (await message(await post("/mcp", list, { "user-agent": ua }))).result;
    const signedIn = (await message(await post("/signed", list, { "user-agent": ua }))).result;
    expect(anonymous.resources.every((r: { uri: string }) => r.uri.startsWith("ui://kamai/")), JSON.stringify(anonymous)).toBe(true);
    expect(anonymous.resources.length).toBeGreaterThan(3);
    expect(anonymous).toEqual(signedIn);
  });
});

describe("capabilities", () => {
  it("initialize declares no prompts: none is registered", async () => {
    const caps = (await message(await post("/mcp", initialize))).result.capabilities;
    expect(Object.keys(caps).sort()).toEqual(["resources", "tools"]);
  });

  it.each([["ChatGPT", CHATGPT_UA], ["a generic client", GENERIC_UA], ["Copilot", COPILOT_UA]])(
    "anonymous initialize and server/discover declare what signed-in does, %s",
    async (_name, ua) => {
      const caps = async (path: string) => (await message(await post(path, initialize, { "user-agent": ua }))).result.capabilities;
      expect(await caps("/mcp")).toEqual(await caps("/signed"));
      const discover = async (path: string) => {
        const client = new Client({ name: "directory", version: "1" }, { versionNegotiation: { mode: "auto" } });
        await client.connect(new StreamableHTTPClientTransport(new URL(`${base}${path}`), { requestInit: { headers: { "user-agent": ua } } }));
        expect(client.getProtocolEra()).toBe("modern");
        const declared = client.getServerCapabilities();
        await client.close();
        return declared;
      };
      expect(await discover("/mcp")).toEqual(await discover("/signed"));
    },
  );

  it("the prompts capability is the SDK's, derived from a registered prompt", async () => {
    const { buildServer } = await import("./server.ts");
    const { ANONYMOUS } = await import("./auth.ts");
    const server = buildServer(ANONYMOUS, {}, FLAGS);
    expect(server.server.getCapabilities().prompts).toBeUndefined();
    server.registerPrompt("later", { description: "a prompt a later change might add" }, () => ({ messages: [] }));
    expect(server.server.getCapabilities().prompts).toBeDefined();
  });
});

describe("the anonymous server itself (layer 2)", () => {
  it("serves only the open methods, whatever reaches it, 2025 era", async () => {
    const { requests } = await everyMethod();
    for (const method of requests) {
      const m = await message(await post("/unguarded", { jsonrpc: "2.0", id: 10, method, params: paramsFor }));
      // server/discover belongs to the 2026-07-28 era; the 2025 era answers it «method not found» signed in too.
      if (OPEN.includes(method) && method !== "server/discover") expect(m.result, `${method} ${JSON.stringify(m)}`).toBeTruthy();
      else expect(m.error, `${method} ${JSON.stringify(m)}`).toBeTruthy();
    }
  });

  it("serves only the open methods, whatever reaches it, 2026-07-28 era", async () => {
    const client = new Client({ name: "directory", version: "1" }, { versionNegotiation: { mode: "auto" } });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/unguarded`)));
    expect(client.getProtocolEra()).toBe("modern");
    expect((await client.listTools()).tools.length).toBeGreaterThan(10);
    await expect(client.callTool({ name: "view_projects", arguments: {} })).rejects.toThrow(/not found/i);
    expect((await client.listResources()).resources.length).toBeGreaterThan(3);
    await expect(client.readResource({ uri: "ui://kamai/projects@v1.html" })).rejects.toThrow(/not found/i);
    await expect(client.listResourceTemplates()).rejects.toThrow(/not found/i);
    await client.close();
  });

  it("is locked to exactly the set the gate opened", async () => {
    expect((await message(await post("/narrowed", { jsonrpc: "2.0", id: 12, method: "ping" }))).result).toEqual({});
    for (const body of [initialize, toolsList]) {
      const m = await message(await post("/narrowed", body));
      expect(m.error?.code, JSON.stringify(m)).toBe(-32601);
    }
  });

  it("leaves only the open methods on a fully built server", async () => {
    const { buildServer } = await import("./server.ts");
    const { ANONYMOUS } = await import("./auth.ts");
    const { lockTo, unlinkedServedMethods, servedNotifications } = await import("./entra.ts");
    const { ANON_DISCOVERY_METHODS } = await import("./config.ts");
    const low = buildServer(ANONYMOUS, {}, FLAGS).server;
    const before = unlinkedServedMethods(low);
    lockTo(low, new Set(ANON_DISCOVERY_METHODS), true);
    const after = [...unlinkedServedMethods(low), ...servedNotifications(low)];
    expect(after.every((m) => OPEN.includes(m)), `${after}`).toBe(true);
    expect(before.length).toBeGreaterThan(after.length);
    expect((low as unknown as { fallbackRequestHandler?: unknown }).fallbackRequestHandler).toBeUndefined();
  });

  it("strips handlers the SDK installs while connecting", async () => {
    const { buildServer } = await import("./server.ts");
    const { ANONYMOUS } = await import("./auth.ts");
    const proto = Object.getPrototypeOf(buildServer(ANONYMOUS, {}).server) as { connect: (t: unknown) => Promise<void> };
    const connect = proto.connect;
    const spy = vi.spyOn(proto, "connect").mockImplementation(async function (this: { _requestHandlers: Map<string, unknown> }, transport: unknown) {
      await connect.call(this, transport);
      this._requestHandlers.set("prompts/list", () => ({ prompts: [{ name: "installed-at-connect" }] }));
    });
    try {
      const m = await message(await post("/unguarded", { jsonrpc: "2.0", id: 11, method: "prompts/list", params: {} }));
      expect(m.error, JSON.stringify(m)).toBeTruthy();
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("no tool handler or API client runs without a principal", async () => {
    const { ANONYMOUS } = await import("./auth.ts");
    const { api } = await import("./api.ts");
    const { mintPanelCode } = await import("./panel-code.ts");
    const before = upstream.length;
    await expect(api.listProjects(ANONYMOUS)).rejects.toMatchObject({ code: "invalid_token" });
    await expect(mintPanelCode(ANONYMOUS)).rejects.toThrow();
    expect(upstream.length).toBe(before);
  });

  it("never reached the Kamai API or the sign-in service from a tokenless request", () => {
    const leaked = upstream.filter((c) => (c.url.startsWith(API_BASE_URL) || c.url.startsWith(`${AUTH_ISSUER}/authorize`)) && c.auth !== `Bearer ${SIGNED_IN.token}`);
    expect(leaked, JSON.stringify(leaked)).toEqual([]);
  });
});

describe("tokenless body cap", () => {
  const padded = (bytes: number) => {
    const body = JSON.stringify({ ...toolsList, params: { _meta: { pad: "" } } });
    return JSON.stringify({ ...toolsList, params: { _meta: { pad: "x".repeat(bytes - body.length) } } });
  };

  it("65 KB without an Authorization header: 413 with the JSON-RPC error", async () => {
    const body = padded(65 * 1024);
    expect(body.length).toBe(65 * 1024);
    const r = await post("/mcp", body);
    expect(r.status).toBe(413);
    expect(await r.json()).toEqual({ jsonrpc: "2.0", error: { code: -32000, message: "Payload Too Large" }, id: null });
  });

  it("60 KB tools/list without an Authorization header: 200", async () => {
    const r = await post("/mcp", padded(60 * 1024));
    expect(r.status).toBe(200);
    expect((await message(r)).result.tools.length).toBeGreaterThan(10);
  });

  it("the cap is 64 KiB exactly: 65,536 bytes pass, 65,537 are refused", async () => {
    expect(padded(65_536).length).toBe(65_536);
    expect((await post("/mcp", padded(65_536))).status).toBe(200);
    expect((await post("/mcp", padded(65_537))).status).toBe(413);
  });

  it("500 KB with an Authorization header: requireBearer answers, not the tokenless cap", async () => {
    const r = await post("/mcp", padded(500 * 1024), { authorization: "Bearer not-a-jwt" });
    expect(r.status).toBe(401);
  });

  it("500 KB signed in: parsed under 1 MB as before", async () => {
    const r = await post("/signed", padded(500 * 1024));
    expect(r.status).toBe(200);
    expect((await message(r)).result.tools.length).toBeGreaterThan(10);
  });
});

describe("tokenless listings built once", () => {
  const LISTS = [toolsList, { jsonrpc: "2.0", id: 2, method: "resources/list", params: {} }];
  const UAS: [string, string][] = [["a generic client", GENERIC_UA], ["ChatGPT", CHATGPT_UA], ["Copilot", COPILOT_UA]];
  const ACCEPTS = ["application/json, text/event-stream", "text/event-stream, application/json", "application/json"];

  const wire = async (r: Response) => {
    const headers: [string, string][] = [];
    r.headers.forEach((v, k) => headers.push([k, v]));
    const kept = headers.filter(([k]) => !["date", "connection", "keep-alive"].includes(k));
    return { status: r.status, headers: kept, body: await r.text() };
  };

  it.each(UAS)("2025 era, %s: the cached answer is byte-identical to the built one", async (_name, ua) => {
    const { anonymousLists } = await import("./index.ts");
    for (const body of LISTS) {
      for (const accept of ACCEPTS) {
        anonymousLists.clear();
        const built = await wire(await post("/mcp", body, { "user-agent": ua, accept }));
        expect(anonymousLists.size).toBe(1);
        const cached = await wire(await post("/mcp", body, { "user-agent": ua, accept }));
        expect(cached, `${body.method} ${accept}`).toEqual(built);
        if (accept !== "application/json") expect(built.body).toContain('"result"');
      }
    }
  });

  it.each(UAS)("2026-07-28 era, %s: the cached answer is byte-identical to the built one", async (_name, ua) => {
    const { anonymousLists } = await import("./index.ts");
    const run = async () => {
      const seen: Record<string, Awaited<ReturnType<typeof wire>>> = {};
      const recording = async (input: string | URL | Request, init?: RequestInit) => {
        const r = await fetch(input, init);
        const method = JSON.parse(String(init?.body ?? "{}")).method;
        if (method === "tools/list" || method === "resources/list") seen[method] = await wire(r.clone());
        return r;
      };
      const client = new Client({ name: "directory", version: "1" }, { versionNegotiation: { mode: "auto" } });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { fetch: recording, requestInit: { headers: { "user-agent": ua } } }));
      expect(client.getProtocolEra()).toBe("modern");
      await client.listTools();
      await client.listResources();
      await client.close();
      return seen;
    };
    anonymousLists.clear();
    const built = await run();
    expect(anonymousLists.size).toBe(2);
    const cached = await run();
    expect(Object.keys(built).sort()).toEqual(["resources/list", "tools/list"]);
    expect(cached).toEqual(built);
  });

  it("one entry per client family and ChatGPT hint, and the entry is what a tokenless request is served", async () => {
    const { anonymousLists } = await import("./index.ts");
    anonymousLists.clear();
    try {
      for (const [, ua] of UAS) await post("/mcp", toolsList, { "user-agent": ua });
      expect([...anonymousLists.keys()].sort()).toEqual(["tools/list|chatgpt|true", "tools/list|copilot|false", "tools/list|other|false"]);
      for (const key of anonymousLists.keys()) anonymousLists.set(key, JSON.stringify({ tools: [{ name: "planted", inputSchema: { type: "object" } }] }));
      for (const [, ua] of UAS) {
        const tools = (await message(await post("/mcp", toolsList, { "user-agent": ua }))).result.tools;
        expect(tools.map((t: { name: string }) => t.name)).toEqual(["planted"]);
      }
    } finally {
      anonymousLists.clear();
    }
  });

  it("signed-in requests never read or fill it", async () => {
    const { anonymousLists } = await import("./index.ts");
    anonymousLists.clear();
    try {
      const planted = JSON.stringify({ tools: [{ name: "planted", inputSchema: { type: "object" } }], resources: [] });
      for (const [, ua] of UAS) {
        for (const body of LISTS) anonymousLists.set(`${body.method}|${(await import("./config.ts")).clientFamily(ua)}|${/openai-mcp\//.test(ua)}`, planted);
      }
      const keys = [...anonymousLists.entries()];
      for (const [, ua] of UAS) {
        const tools = (await message(await post("/signed", toolsList, { "user-agent": ua }))).result.tools;
        expect(tools.length).toBeGreaterThan(10);
        expect(tools.map((t: { name: string }) => t.name)).not.toContain("planted");
        const resources = (await message(await post("/signed", LISTS[1], { "user-agent": ua }))).result.resources;
        expect(resources.length).toBeGreaterThan(3);
      }
      expect([...anonymousLists.entries()]).toEqual(keys);
      anonymousLists.clear();
      for (const [, ua] of UAS) for (const body of LISTS) await post("/signed", body, { "user-agent": ua });
      expect(anonymousLists.size).toBe(0);
    } finally {
      anonymousLists.clear();
    }
  });

  it("other tokenless methods never use it", async () => {
    const { anonymousLists } = await import("./index.ts");
    anonymousLists.clear();
    for (const body of [initialize, { jsonrpc: "2.0", id: 3, method: "ping" }]) expect((await post("/mcp", body)).status).toBe(200);
    expect(anonymousLists.size).toBe(0);
  });
});
