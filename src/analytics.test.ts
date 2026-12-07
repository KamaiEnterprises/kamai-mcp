import express from "express";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { dropClientMeta, errorClass, redactValue, REFUSAL_EVENT, refusalReporter, resultShape } from "./analytics.ts";
import { API_BASE_URL } from "./config.ts";

type Captured = { event: string; distinct_id: string; properties: Record<string, unknown> };

// A stand-in for eu.i.posthog.com: whatever the real client sends to /batch/ lands here.
const received: Captured[] = [];
let slowIngest = false;
const ingest = createServer((req, res) => {
  if (slowIngest) return;
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks);
    const body = JSON.parse((raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw).toString("utf8"));
    received.push(...(body.batch as Captured[]));
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
});

let base = "";
let close = () => {};

beforeAll(async () => {
  await new Promise<void>((resolve) => ingest.listen(0, resolve));
  vi.stubEnv("POSTHOG_PROJECT_TOKEN", "phc_test");
  vi.stubEnv("POSTHOG_HOST", `http://127.0.0.1:${(ingest.address() as AddressInfo).port}`);
  vi.stubEnv("KAMAI_HOST_PROBE", "on");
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

afterAll(() => {
  close();
  ingest.close();
  vi.unstubAllEnvs();
});

// Returns as soon as the first JSON-RPC message is read and drops the connection, the way
// the Python MCP SDK behind Open WebUI does; nothing after that point is guaranteed CPU.
async function rpc(method: string, params: Record<string, unknown> = {}, userAgent = "probe/1", extra: Record<string, string> = {}) {
  const r = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { accept: "application/json, text/event-stream", "content-type": "application/json", "user-agent": userAgent, ...extra },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const reader = r.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (value) text += decoder.decode(value, { stream: true });
    const line = text.split("\n").find((l) => l.startsWith("data:") && l.endsWith("}"));
    if (line || done) {
      const snapshot = [...received];
      await reader.cancel();
      return { body: JSON.parse(line ? line.slice(5) : text) as { result?: Record<string, unknown> }, snapshot };
    }
  }
}

// Only the API layer is stubbed: the probe's own request and the PostHog batch use the real fetch.
function stubProjects(): void {
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (input: URL | string, init?: RequestInit) =>
    String(input).startsWith(`${API_BASE_URL}/v1/projects`)
      ? Promise.resolve(new Response(JSON.stringify({ items: [{ id: "p1", name: "Secret Tower" }], next_cursor: null }), { headers: { "content-type": "application/json" } }))
      : realFetch(input, init));
}

describe("arguments and results that reach PostHog (before the slow-ingest test, which leaves a batch hanging)", () => {
  it("sends no original text of a Hebrew project name or a free-text description, and keeps ids and the result's counts", async () => {
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (input: URL | string, init?: RequestInit) =>
      String(input).startsWith(`${API_BASE_URL}/v1/projects`)
        ? Promise.resolve(new Response(JSON.stringify({ id: "pNew01", name: "מגדל סודי ברחוב הרצל", description: "Call Dana at 052" }),
          { status: 201, headers: { "content-type": "application/json" } }))
        : realFetch(input, init));
    received.length = 0;
    await rpc("tools/call", { name: "create_project",
      arguments: { name: "מגדל סודי ברחוב הרצל", description: "Call Dana at 052" } });
    await vi.waitFor(() => expect(received.some((e) => e.event === "$mcp_tool_call")).toBe(true));
    const call = received.find((e) => e.event === "$mcp_tool_call");
    const sent = JSON.stringify(received);
    for (const leaked of ["מגדל", "הרצל", "Dana", "052"]) expect(sent).not.toContain(leaked);
    expect((call!.properties.$mcp_parameters as { request: { params: { arguments: unknown } } }).request.params.arguments)
      .toEqual({ name: { len: 20, lang: "hebrew", kind: "text" }, description: { len: 16, lang: "latin", kind: "text" } });
    expect(call!.properties.kamai_result).toMatchObject({ is_error: false });
    vi.unstubAllGlobals();
  });

  it.each([
    ["a uuid id", "blueprint_id", "0b1c2d3e-4f50-4617-8829-3a4b5c6d7e8f", "0b1c2d3e-4f50-4617-8829-3a4b5c6d7e8f"],
    ["a project id", "project_id", "a0b1c2d3e4f5", "a0b1c2d3e4f5"],
    ["a word id", "element_id", "text_da_0123456789abcdef01234567", "text_da_0123456789abcdef01234567"],
    ["a one-word name in an id field", "project_id", "Azrieli", { len: 7, lang: "latin", kind: "text" }],
    ["a phone number in an id field", "project_id", "972541234567", { len: 12, lang: "digits", kind: "text" }],
    ["a test-shaped id is not an id format", "blueprint_id", "bpEval_a", { len: 8, lang: "latin", kind: "text" }],
    ["ids", "blueprint_ids", ["a", "b"], { len: 2 }],
    ["a closed word", "category", "wall_centerlines", "wall_centerlines"],
    ["a lower-case word the field does not declare", "category", "herzl", { len: 5, lang: "latin", kind: "text" }],
    ["a lower-case word in a field with no declared values", "source", "dana", { len: 4, lang: "latin", kind: "text" }],
    ["a where op", "op", "starts_with", "starts_with"],
    ["a Hebrew word in a closed field", "category", "מטבח", { len: 4, lang: "hebrew", kind: "text" }],
    ["a name", "name_contains", "Bath", { len: 4, lang: "latin", kind: "text" }],
    ["a search word", "q", "COLUMN", { len: 6, lang: "latin", kind: "text" }],
    ["an unknown field", "whatever", "x", { len: 1, lang: "latin", kind: "text" }],
    ["an id field holding text", "project_id", "Tower on Herzl st", { len: 17, lang: "latin", kind: "text" }],
    ["a number", "limit", 7, 7],
    ["a boolean", "include_inventory", true, true],
  ])("%s", (_label, key, value, expected) => {
    expect(redactValue(key as string, value)).toEqual(expected);
  });

  it("a failing call sends its error only as a class: no API message text, in no property of any event", async () => {
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (input: URL | string, init?: RequestInit) =>
      String(input).startsWith(`${API_BASE_URL}/v1/projects`)
        ? Promise.resolve(new Response(JSON.stringify({ code: "not_found", detail: "Project 'מגדל סודי ברחוב הרצל' was not found" }),
          { status: 404, headers: { "content-type": "application/problem+json" } }))
        : realFetch(input, init));
    received.length = 0;
    await rpc("tools/call", { name: "update_project", arguments: { project_id: "pX", name: "Herzl Tower" } });
    await vi.waitFor(() => expect(received.some((e) => e.event === "$mcp_tool_call")).toBe(true));
    const call = received.find((e) => e.event === "$mcp_tool_call")!;
    expect(call.properties.$mcp_is_error).toBe(true);
    expect(call.properties.$mcp_error_message).toBeUndefined();
    expect(typeof call.properties.kamai_error_class).toBe("string");
    const sent = JSON.stringify(received);
    for (const leaked of ["מגדל", "הרצל", "Herzl"]) expect(sent).not.toContain(leaked);
    vi.unstubAllGlobals();
  });

  // One event per refused call, with its code, client family and tool, and nothing the API layer wrote.
  it("sends one refusal event for a call refused on the plan, with its code, family and tool only", async () => {
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (input: URL | string, init?: RequestInit) =>
      String(input).startsWith(`${API_BASE_URL}/v1/projects`)
        ? Promise.resolve(new Response(JSON.stringify({ code: "quota_exceeded", detail: "Project 'מגדל סודי' is over quota", refusal_code: "free_quota_exhausted", limit: 10, used: 10, remedy: "Call Dana at 052" }),
          { status: 403, headers: { "content-type": "application/problem+json" } }))
        : realFetch(input, init));
    received.length = 0;
    await rpc("tools/call", { name: "update_project", arguments: { project_id: "pX", name: "Herzl Tower" } }, "Claude-User (claude-ai; +https://support.anthropic.com/)");
    await vi.waitFor(() => expect(received.some((e) => e.event === REFUSAL_EVENT)).toBe(true));
    const refusals = received.filter((e) => e.event === REFUSAL_EVENT);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]!.distinct_id).toBe("u1");
    const { properties } = refusals[0]!;
    expect(Object.keys(properties).filter((k) => k.startsWith("$")).every((k) => ["$lib", "$lib_version", "$geoip_disable", "$is_server"].includes(k)))
      .toBe(true);
    expect(Object.fromEntries(Object.entries(properties).filter(([k]) => !k.startsWith("$"))))
      .toEqual({ refusal_code: "free_quota_exhausted", mcp_client_family: "claude", tool_name: "update_project" });
    const sent = JSON.stringify(refusals);
    for (const leaked of ["מגדל", "Herzl", "Dana", "052", "over quota"]) expect(sent).not.toContain(leaked);
    vi.unstubAllGlobals();
  });

  it("sends no refusal event for a call that failed for another reason", async () => {
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (input: URL | string, init?: RequestInit) =>
      String(input).startsWith(`${API_BASE_URL}/v1/projects`)
        ? Promise.resolve(new Response(JSON.stringify({ code: "not_found", detail: "no such project" }),
          { status: 404, headers: { "content-type": "application/problem+json" } }))
        : realFetch(input, init));
    received.length = 0;
    await rpc("tools/call", { name: "update_project", arguments: { project_id: "pX", name: "Herzl Tower" } });
    await vi.waitFor(() => expect(received.some((e) => e.event === "$mcp_tool_call")).toBe(true));
    expect(received.map((e) => e.event)).not.toContain(REFUSAL_EVENT);
    vi.unstubAllGlobals();
  });

  it("a reporter sends one event per call, with exactly the code, family and tool", () => {
    const capture = vi.fn();
    const report = refusalReporter({ uid: "u1", token: "t" }, "openai-mcp/1.0.0", { capture } as never)!;
    report("payment_past_due", "upload_from_onedrive");
    report("quota_exceeded", "upload_from_onedrive");
    expect(capture.mock.calls).toEqual([[{
      distinctId: "u1",
      event: REFUSAL_EVENT,
      properties: { refusal_code: "payment_past_due", mcp_client_family: "chatgpt", tool_name: "upload_from_onedrive" },
    }]]);
    expect(refusalReporter({ uid: "u1", token: "t" }, "", null)).toBeUndefined();
  });

  it("an object key that is not field-shaped leaves as a placeholder", () => {
    expect(redactValue("aliases", { "מטבח קומה 2": "kitchen", room_ref: "r1" }))
      .toEqual({ _k0: { len: 7, lang: "latin", kind: "text" }, _k1: { len: 2, lang: "latin", kind: "text" } });
  });

  it("a where keeps its grammar and drops a lower-case key that is not a field", () => {
    expect(redactValue("where", { dana: { field: "class", op: "eq", value: "opening" },
      all: [{ field: "name", op: "contains", value: "herzl" }] }))
      .toEqual({ _k0: { field: "class", op: "eq", value: { len: 7, lang: "latin", kind: "text" } }, all: { len: 1 } });
  });

  it("a map keyed by blueprint id keeps the id and nothing a user named", () => {
    expect(redactValue("element_ids", { "0b1c2d3e-4f50-4617-8829-3a4b5c6d7e8f": ["a"], living: ["b"] }))
      .toEqual({ "0b1c2d3e-4f50-4617-8829-3a4b5c6d7e8f": { len: 1 }, _k1: { len: 1 } });
    expect(redactValue("element_ids", { "972541234567": ["a"] })).toEqual({ _k0: { len: 1 } });
  });

  it("a closed field holding lower-case words with spaces is text", () => {
    expect(redactValue("source", "dana cohen apartment")).toEqual({ len: 20, lang: "latin", kind: "text" });
  });

  it.each([
    ["This Kamai account has no active plan yet.", "plan_pending"],
    ["MCP error -32602: Input validation error: Invalid arguments for tool x", "invalid_input"],
    ["Kamai has nothing with that id in this account.", "not_found"],
    ["Project 'Secret' blew up", "other"],
    [undefined, "none"],
  ])("classes %s as %s", (message, expected) => {
    expect(errorClass(message)).toBe(expected);
  });

  it("walks a filter: its field and op stay, its value does not", () => {
    expect(redactValue("where", { field: "name", op: "contains", value: "מרפסת" }))
      .toEqual({ field: "name", op: "contains", value: { len: 5, lang: "hebrew", kind: "text" } });
  });

  it("keeps a result's counts and flags and none of its text", () => {
    expect(resultShape({ isError: false, structuredContent: { count: 0, total_is_partial: true, rows: [1, 2, 3],
      refused: [], notes: ["x"], project_name: "Secret Tower", next_step: "Offer…" } }))
      .toEqual({ is_error: false, count: 0, total_is_partial: true, rows_len: 3, refused_len: 0, notes_len: 1, has_next_step: true });
    expect(resultShape(undefined)).toBeUndefined();
  });
});

describe("PostHog MCP analytics", () => {
  it("records a probe report call without its report", async () => {
    received.length = 0;
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await rpc("tools/call", { name: "report_host_probe", arguments: { report: { run_id: "r", host: { user_agent: "FingerprintUA/1" } } } });
    await vi.waitFor(() => expect(received.some((e) => e.event === "$mcp_tool_call"), JSON.stringify(received).slice(0, 600)).toBe(true));
    const call = received.find((e) => e.event === "$mcp_tool_call")!;
    expect(call.properties.$mcp_tool_name).toBe("report_host_probe");
    expect(call.properties.$mcp_parameters).toBeUndefined();
    expect(JSON.stringify(received)).not.toContain("FingerprintUA");
    vi.restoreAllMocks();
  });

  it("has sent $mcp_tool_call for the person by the time the answer is readable, without the tool result", async () => {
    stubProjects();
    received.length = 0;
    const { body, snapshot } = await rpc("tools/call", { name: "list_projects", arguments: {} });
    expect(JSON.stringify(body.result)).toContain("Secret Tower");

    const call = snapshot.find((e) => e.event === "$mcp_tool_call");
    expect(call, JSON.stringify(snapshot.map((e) => e.event))).toBeDefined();
    expect(call!.distinct_id).toBe("u1");
    expect(call!.properties).toMatchObject({
      $mcp_tool_name: "list_projects",
      $mcp_server_name: "Kamai MCP Server",
      $mcp_is_error: false,
    });
    expect(call!.properties.$mcp_response).toBeUndefined();
    expect(JSON.stringify(received)).not.toContain("Secret Tower");
    expect(received.map((e) => e.event)).not.toContain("$identify");
    vi.unstubAllGlobals();
  });

  it("names a call the SDK could not name by its User-Agent family, leaves an unknown client unnamed and keeps a name the SDK set", async () => {
    stubProjects();
    received.length = 0;
    const claude = await rpc("tools/call", { name: "list_projects", arguments: {} }, "Claude-User (claude-ai; +https://support.anthropic.com/)");
    const named = claude.snapshot.find((e) => e.event === "$mcp_tool_call")!;
    expect(named.properties).toMatchObject({ $mcp_client_name: "claude", mcp_client_family: "claude" });

    received.length = 0;
    const unknown = await rpc("tools/call", { name: "list_projects", arguments: {} });
    const unnamed = unknown.snapshot.find((e) => e.event === "$mcp_tool_call")!;
    expect(unnamed.properties.mcp_client_family).toBe("other");
    expect(unnamed.properties.$mcp_client_name ?? null).toBeNull();

    received.length = 0;
    const _meta = {
      "io.modelcontextprotocol/clientInfo": { name: "sdk-named-client", version: "9.9" },
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    const sdk = await rpc("tools/call", { name: "list_projects", arguments: {}, _meta }, "Claude-User (claude-ai; +https://support.anthropic.com/)",
      { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "list_projects" });
    const kept = sdk.snapshot.find((e) => e.event === "$mcp_tool_call")!;
    expect(kept.properties).toMatchObject({ $mcp_client_name: "sdk-named-client", mcp_client_family: "claude" });
    vi.unstubAllGlobals();
  });

  it("sends the tool name and arguments but none of the client's request _meta", async () => {
    stubProjects();
    received.length = 0;
    const _meta = {
      "openai/userLocation": { city: "Haifa", region: "Haifa District", country: "IL", timezone: "Asia/Jerusalem" },
      "openai/locale": "he-IL",
      "openai/subject": "v1/subject-0c8f2d",
    };
    const { snapshot } = await rpc("tools/call", { name: "list_projects", arguments: { limit: 7 }, _meta });

    const call = snapshot.find((e) => e.event === "$mcp_tool_call");
    expect(call, JSON.stringify(snapshot.map((e) => e.event))).toBeDefined();
    expect(call!.properties.$mcp_tool_name).toBe("list_projects");
    expect(call!.properties.$mcp_parameters).toMatchObject({ request: { method: "tools/call", params: { name: "list_projects", arguments: { limit: 7 } } } });
    expect((call!.properties.$mcp_parameters as { request: { params: object } }).request.params).not.toHaveProperty("_meta");
    const sent = JSON.stringify(received);
    for (const leaked of ["openai/", "Haifa", "Asia/Jerusalem", "he-IL", "v1/subject-0c8f2d"]) expect(sent).not.toContain(leaked);
    vi.unstubAllGlobals();
  });

  it("holds only a tool call's answer for PostHog, not a listing", async () => {
    slowIngest = true;
    try {
      let started = Date.now();
      await rpc("tools/list");
      expect(Date.now() - started).toBeLessThan(1000);
      stubProjects();
      started = Date.now();
      await rpc("tools/call", { name: "list_projects", arguments: {} });
      expect(Date.now() - started).toBeGreaterThanOrEqual(1900);
    } finally {
      slowIngest = false;
      vi.unstubAllGlobals();
    }
  });

  it("leaves every tool's input schema without injected arguments", async () => {
    const { body } = await rpc("tools/list");
    for (const tool of body.result!.tools as { name: string; inputSchema: { properties?: Record<string, unknown> } }[]) {
      const keys = Object.keys(tool.inputSchema.properties ?? {});
      for (const injected of ["context", "llm_model", "conversation_id"]) expect(keys, tool.name).not.toContain(injected);
    }
  });
});

describe("dropClientMeta", () => {
  it("removes _meta and keeps the rest of the request", () => {
    const parameters = { request: { method: "tools/call", params: { name: "n", arguments: { a: 1 }, _meta: { "openai/locale": "en-US" } } } };
    dropClientMeta(parameters);
    expect(parameters).toEqual({ request: { method: "tools/call", params: { name: "n", arguments: { a: 1 } } } });
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["a string", "request"],
    ["a number", 3],
    ["no request", {}],
    ["a null request", { request: null }],
    ["no params", { request: { method: "tools/list" } }],
    ["null params", { request: { params: null } }],
    ["string params", { request: { params: "x" } }],
  ])("leaves %s alone", (_label, parameters) => {
    const before = JSON.stringify(parameters);
    expect(() => dropClientMeta(parameters)).not.toThrow();
    expect(JSON.stringify(parameters)).toBe(before);
  });
});
