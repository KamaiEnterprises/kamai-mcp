import express from "express";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

// With MCP_ANON_DISCOVERY unset, a tokenless initialize answers 401, so Claude's
// «Add custom connector» goes to sign-in instead of «No sign-in».

let url = "";
let close = () => {};

beforeAll(async () => {
  vi.resetModules();
  vi.stubEnv("MCP_ANON_DISCOVERY", undefined);
  const { mountMcp } = await import("./index.ts");
  const app = express();
  mountMcp(app, "/mcp");
  const server = app.listen(0);
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  close = () => server.close();
});
afterAll(() => {
  close();
  vi.unstubAllEnvs();
});

it("unset: the process default opens nothing", async () => {
  expect(process.env.MCP_ANON_DISCOVERY).toBeUndefined();
  const { ANON_METHODS } = await import("./config.ts");
  expect(ANON_METHODS.size).toBe(0);
});

it("unset: a tokenless initialize gets 401 with WWW-Authenticate", async () => {
  const r = await fetch(url, {
    method: "POST",
    headers: { accept: "application/json, text/event-stream", "content-type": "application/json", "mcp-protocol-version": "2025-11-25" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "claude", version: "1" } } }),
  });
  expect(r.status).toBe(401);
  expect(r.headers.get("www-authenticate")).toContain("Bearer");
  expect(r.headers.get("www-authenticate")).toContain(`/.well-known/oauth-protected-resource/mcp"`);
  expect(await r.json()).toEqual({ error: "invalid_token", error_description: "missing bearer token" });
});
