import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import aggregate from "./query/__fixtures__/aggregate.json" with { type: "json" };

// Local mode speaks JSON-RPC over stdout, so nothing else may reach it: a log line there is a
// frame the host cannot parse. The API stub refuses room_scope_redraws as an API layer before
// room-scope/6 does, so the count logs its fallback on the way.

let api: Server;
let base = "";

beforeAll(async () => {
  api = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const reply = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.method === "GET" && req.url === "/v1/me") return reply(200, { uid: "u-local", email: "local@example.com" });
      if (req.method === "POST" && req.url === "/v1/projects/p1/query/aggregate") {
        const body = JSON.parse(raw || "{}") as Record<string, unknown>;
        if (body.room_scope_redraws) return reply(422, { code: "invalid_request", detail: "room_scope_redraws: Extra inputs are not permitted" });
        return reply(200, aggregate);
      }
      reply(404, { code: "not_found" });
    });
  });
  await new Promise<void>((done) => api.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((done) => api.close(() => done())));

describe("local stdio mode", () => {
  it("writes nothing to stdout but JSON-RPC, and its log lines to stderr", async () => {
    const child = spawn("bun", ["src/local.ts"], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, KAMAI_API_KEY: "k-local", MCP_API_BASE_URL: base, KAMAI_QUERY_TOOLS: "on" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stderr.on("data", (c) => (stderr += c));
    const answered = new Promise<void>((done, fail) => {
      child.stdout.on("data", (c) => {
        stdout += c;
        if (stdout.split("\n").some((line) => line.includes('"id":3'))) done();
      });
      child.on("exit", (code) => fail(new Error(`exited ${code}: ${stderr}`)));
    });
    const send = (msg: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    send({ method: "notifications/initialized" });
    send({ id: 2, method: "tools/list", params: {} });
    send({ id: 3, method: "tools/call", params: { name: "count_elements", arguments: { project_id: "p1", category: "rooms" } } });
    try {
      await answered;
    } finally {
      child.kill();
    }
    const frames = stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(frames.every((f) => f.jsonrpc === "2.0"), stdout).toBe(true);
    const call = frames.find((f) => f.id === 3) as { result?: { isError?: boolean } };
    expect(call.result?.isError, JSON.stringify(call)).toBeFalsy();
    expect(stderr).toContain('"event_name":"room_scope_redraws_fallback"');
  }, 30_000);
});
