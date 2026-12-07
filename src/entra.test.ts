import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

import express from "express";
import { SignJWT } from "jose";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

// Copilot's Entra SSO: a token Microsoft issued for our API is routed to the sign-in service's internal exchange; the
// answer is cached in this process for at most the shorter of the two lifetimes; an unbound Microsoft account may
// list tools and gets the connect link on every call.

type Answer = { status: number; body: Record<string, unknown> };
const answers = new Map<string, Answer>();
let fallback: Answer = { status: 500, body: {} };
let delayMs = 0;
const calls: { authorization?: string; body: Record<string, unknown> }[] = [];
const exchangeServer = createServer(async (req: IncomingMessage, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw || "{}");
  calls.push({ authorization: req.headers.authorization, body });
  const answer = answers.get(String(body.subject_token)) ?? fallback;
  if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
  res.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify(answer.body));
});
await new Promise<void>((r) => exchangeServer.listen(0, "127.0.0.1", () => r()));
const EXCHANGE = `http://127.0.0.1:${(exchangeServer.address() as AddressInfo).port}/internal/token-exchange`;
process.env.MCP_ENTRA_EXCHANGE_URL = EXCHANGE;
process.env.MCP_ENTRA_CONNECT_URL = "https://app.example.test/settings/accounts";
process.env.MCP_ENTRA_API_CLIENT_ID = "0C0D0E0F-1A2B-4C3D-8E4F-5A6B7C8D9E0F";

const { CONNECT_TEXT, ENTRA_SUBJECT_TYPE, EntraRefused, entraPrincipal, isEntraToken, plausibleEntraToken, setEntraIdTokenSourceForTests,
  keepRefusal, refusalAddressesForTests, refusalRetryAfter, releaseRefusal, reserveRefusal, resetRefusalsForTests } = await import("./entra.ts");
const { requireBearer } = await import("./auth.ts");
const { handleMcp, mcpGuards } = await import("./index.ts");

setEntraIdTokenSourceForTests(async (audience) => `mcp-sa-id-token:${audience}`);
afterAll(() => exchangeServer.close());
afterEach(() => {
  answers.clear();
  fallback = { status: 500, body: {} };
  delayMs = 0;
  calls.length = 0;
  setEntraIdTokenSourceForTests(async (audience) => `mcp-sa-id-token:${audience}`);
  vi.useRealTimers();
});

const TENANT = "11111111-2222-3333-4444-555555555555";
const key = new TextEncoder().encode("not-microsoft");
let serial = 0;
const entraToken = async (expIn = 3600, over: Record<string, unknown> = {}) => {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ tid: TENANT, oid: "oid-1", n: serial++, aud: "0c0d0e0f-1a2b-4c3d-8e4f-5a6b7c8d9e0f",
    azp: "ab3be6b7-f5df-413d-ac2d-abf1e3fd9c0b", ver: "2.0", ...over })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
    .setIssuedAt(now)
    .setExpirationTime(now + expIn)
    .sign(key);
};
const kamaiToken = async (expIn = 900) => {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ sso: "entra" }).setProtectedHeader({ alg: "HS256" }).setSubject("owner-uid").setExpirationTime(now + expIn).sign(key);
};
const verify = async (token: string) => ({ uid: "owner-uid", email: "owner@example.com", token });

describe("routing", () => {
  it("routes only a Microsoft-issued token", async () => {
    expect(isEntraToken(await entraToken())).toBe(true);
    const ours = await new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setIssuer("https://auth.kamai.io").sign(key);
    expect(isEntraToken(ours)).toBe(false);
    expect(isEntraToken("not-a-jwt")).toBe(false);
  });
});

describe("the cheap filter before the exchange", () => {
  it.each([
    [{ aud: "00000000-0000-0000-0000-000000000000" }],
    [{ aud: "api://auth-x/0c0d0e0f-1a2b-4c3d-8e4f-5a6b7c8d9e0f" }],
    [{ azp: "5e3ce6c0-2b1f-4285-8d4b-75ee78787346" }],
    [{ ver: "1.0" }],
  ])("finds %j implausible", async (over) => {
    expect(plausibleEntraToken(await entraToken(3600, over))).toBe(false);
  });

  it("finds an expired token implausible and a well-shaped one plausible", async () => {
    expect(plausibleEntraToken(await entraToken(-10))).toBe(false);
    expect(plausibleEntraToken(await entraToken())).toBe(true);
  });
});

describe("exchange", () => {
  it("trades the token with this service's own ID token and the Entra subject type", async () => {
    const token = await entraToken();
    answers.set(token, { status: 200, body: { access_token: await kamaiToken() } });
    const principal = await entraPrincipal(token, verify);
    expect(principal?.uid).toBe("owner-uid");
    expect(calls).toEqual([
      { authorization: `Bearer mcp-sa-id-token:${EXCHANGE}`, body: { subject_token_type: ENTRA_SUBJECT_TYPE, subject_token: token } },
    ]);
  });

  it("reuses the answer for the same token and asks again for a new one", async () => {
    const token = await entraToken();
    answers.set(token, { status: 200, body: { access_token: await kamaiToken() } });
    await entraPrincipal(token, verify);
    await entraPrincipal(token, verify);
    expect(calls).toHaveLength(1);
    const next = await entraToken();
    answers.set(next, { status: 200, body: { access_token: await kamaiToken() } });
    await entraPrincipal(next, verify);
    expect(calls).toHaveLength(2);
  });

  it("keeps an answer no longer than our token lives", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const token = await entraToken(3600);
    answers.set(token, { status: 200, body: { access_token: await kamaiToken(900) } });
    await entraPrincipal(token, verify);
    vi.setSystemTime(Date.now() + 880 * 1000);
    await entraPrincipal(token, verify);
    expect(calls).toHaveLength(2);
  });

  it("keeps an answer no longer than the Microsoft token lives", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const token = await entraToken(120);
    answers.set(token, { status: 200, body: { access_token: await kamaiToken(900) } });
    await entraPrincipal(token, verify);
    vi.setSystemTime(Date.now() + 100 * 1000);
    await entraPrincipal(token, verify);
    expect(calls).toHaveLength(2);
  });

  it.each([
    [{ status: 404, body: { error: "entra_not_linked" } }],
    [{ status: 403, body: { error: "entra_link_refused" } }],
  ])("answers null for an unbound account %j, and asks again after a minute", async (answer) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const token = await entraToken();
    answers.set(token, answer);
    expect(await entraPrincipal(token, verify)).toBeNull();
    expect(await entraPrincipal(token, verify)).toBeNull();
    expect(calls).toHaveLength(1);
    vi.setSystemTime(Date.now() + 61 * 1000);
    await entraPrincipal(token, verify);
    expect(calls).toHaveLength(2);
  });

  it.each([
    [{ status: 401, body: { error: "invalid_subject_token" } }, 401],
    [{ status: 403, body: { error: "subject_not_allowed" } }, 503],
    [{ status: 429, body: { error: "rate_limited" } }, 503],
    [{ status: 503, body: { error: "temporarily_unavailable" } }, 503],
  ])("refuses %j as %i and caches nothing", async (answer, status) => {
    const token = await entraToken();
    answers.set(token, answer);
    await expect(entraPrincipal(token, verify)).rejects.toMatchObject({ status });
    await expect(entraPrincipal(token, verify)).rejects.toBeInstanceOf(EntraRefused);
    expect(calls).toHaveLength(2);
  });

  it.each([
    [{ status: 404, body: {} }],
    [{ status: 404, body: { detail: "Not Found" } }],
    [{ status: 403, body: { error: "forbidden" } }],
  ])("treats %j as unavailable, not as an unlinked account, and caches nothing", async (answer) => {
    const token = await entraToken();
    answers.set(token, answer);
    await expect(entraPrincipal(token, verify)).rejects.toMatchObject({ status: 503 });
    await expect(entraPrincipal(token, verify)).rejects.toMatchObject({ status: 503 });
    expect(calls).toHaveLength(2);
  });

  it("answers 503 when our own fresh token cannot be verified, and caches nothing", async () => {
    const token = await entraToken();
    answers.set(token, { status: 200, body: { access_token: await kamaiToken() } });
    const failing = async () => {
      throw new Error("JWKS request timed out");
    };
    await expect(entraPrincipal(token, failing)).rejects.toMatchObject({ status: 503 });
    expect(await entraPrincipal(token, verify)).toMatchObject({ uid: "owner-uid" });
    expect(calls).toHaveLength(2);
  });

  it("never logs the Microsoft token or ours", async () => {
    const lines: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      lines.push(String(chunk));
      return true;
    });
    const token = await entraToken();
    const ours = await kamaiToken();
    answers.set(token, { status: 200, body: { access_token: ours } });
    await entraPrincipal(token, verify);
    const failing = await entraToken();
    answers.set(failing, { status: 500, body: {} });
    await entraPrincipal(failing, verify).catch(() => null);
    vi.restoreAllMocks();
    const all = lines.join("");
    for (const secret of [token, ours, failing, "mcp-sa-id-token"]) expect(all).not.toContain(secret);
  });
});

describe("an unbound Microsoft account on the MCP route", () => {
  async function withApp(run: (base: string) => Promise<void>): Promise<void> {
    const app = express();
    app.post("/mcp", requireBearer, ...mcpGuards, handleMcp);
    const server = app.listen(0);
    try {
      await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    } finally {
      server.close();
    }
  }
  const rpc = (base: string, token: string, method: string, params: Record<string, unknown> = {}, from = "203.0.113.7") =>
    fetch(`${base}/mcp`, {
      method: "POST",
      headers: { accept: "application/json, text/event-stream", "content-type": "application/json", authorization: `Bearer ${token}`,
        "x-forwarded-for": `${from}, 198.51.100.1` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  const result = async (res: Response) => {
    const text = await res.text();
    const line = text.split("\n").find((l) => l.startsWith("data:"));
    return JSON.parse(line ? line.slice(5) : text);
  };

  it("lists tools, and answers every call with the connect link instead of a 401", () =>
    withApp(async (base) => {
      const token = await entraToken();
      answers.set(token, { status: 404, body: { error: "entra_not_linked" } });
      const list = await rpc(base, token, "tools/list");
      expect(list.status).toBe(200);
      const tools = (await result(list)).result.tools as { name: string }[];
      expect(tools.length).toBeGreaterThan(0);
      const call = await rpc(base, token, "tools/call", { name: tools[0]!.name, arguments: {} });
      expect(call.status).toBe(200);
      expect((await result(call)).result).toEqual({ content: [{ type: "text", text: CONNECT_TEXT }], isError: true });
      expect(CONNECT_TEXT).toContain("https://app.example.test/settings/accounts");
    }));

  it("never sends a Kamai token to the exchange: other clients stay on the usual check", () =>
    withApp(async (base) => {
      const ours = await new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setIssuer("https://auth.kamai.io").setSubject("u").sign(key);
      const res = await rpc(base, ours, "tools/list");
      expect(res.status).toBe(401);
      expect(calls).toHaveLength(0);
    }));

  it("refuses an implausible Microsoft token without asking the exchange", () =>
    withApp(async (base) => {
      const res = await rpc(base, await entraToken(3600, { aud: "00000000-0000-0000-0000-000000000000" }), "tools/list");
      expect(res.status).toBe(401);
      expect(calls).toHaveLength(0);
    }));

  it("lets 1000 forged tokens from one address cost the exchange 20 calls, and a real user elsewhere still works", () =>
    withApp(async (base) => {
      fallback = { status: 401, body: { error: "invalid_subject_token" } };
      for (let i = 0; i < 1000; i++) expect((await rpc(base, await entraToken(), "tools/list", {}, "203.0.113.66")).status).toBe(i < 20 ? 401 : 429);
      expect(calls.length).toBe(20);
      const real = await entraToken();
      answers.set(real, { status: 404, body: { error: "entra_not_linked" } });
      expect((await rpc(base, real, "tools/list", {}, "20.190.0.1")).status).toBe(200);
    }));

  it("keys the address cap on the hop the load balancer saw, not on a caller-written one", () =>
    withApp(async (base) => {
      fallback = { status: 401, body: { error: "invalid_subject_token" } };
      for (let i = 0; i < 25; i++) {
        await fetch(`${base}/mcp`, {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/json", authorization: `Bearer ${await entraToken()}`,
            "x-forwarded-for": "20.190.0.1, 203.0.113.99, 198.51.100.1" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        });
      }
      const real = await entraToken();
      answers.set(real, { status: 404, body: { error: "entra_not_linked" } });
      expect((await rpc(base, real, "tools/list", {}, "20.190.0.1")).status).toBe(200);
    }));

  it("lets concurrent forged tokens from one address cost the exchange no more than the cap", () =>
    withApp(async (base) => {
      fallback = { status: 401, body: { error: "invalid_subject_token" } };
      delayMs = 150;
      const tokens = await Promise.all(Array.from({ length: 30 }, () => entraToken()));
      const statuses = await Promise.all(tokens.map((t) => rpc(base, t, "tools/list", {}, "203.0.113.77").then((r) => r.status)));
      expect(statuses.filter((s) => s === 401)).toHaveLength(20);
      expect(statuses.filter((s) => s === 429)).toHaveLength(10);
      expect(calls.length).toBe(20);
    }));

  it.each([
    ["a bare 404", { status: 404, body: {} }],
    ["our own token failing to verify", { status: 200, body: { access_token: "not-a-kamai-token" } }],
  ])("answers 503 for %s without spending the address's refusal budget", (_name, answer) =>
    withApp(async (base) => {
      fallback = answer as Answer;
      for (let i = 0; i < 25; i++) expect((await rpc(base, await entraToken(), "tools/list", {}, "203.0.113.88")).status).toBe(503);
      const real = await entraToken();
      answers.set(real, { status: 404, body: { error: "entra_not_linked" } });
      expect((await rpc(base, real, "tools/list", {}, "203.0.113.88")).status).toBe(200);
    }));

  it("still spends the budget on a token the exchange really refuses", () =>
    withApp(async (base) => {
      fallback = { status: 401, body: { error: "invalid_subject_token" } };
      for (let i = 0; i < 20; i++) expect((await rpc(base, await entraToken(), "tools/list", {}, "203.0.113.99")).status).toBe(401);
      const real = await entraToken();
      answers.set(real, { status: 404, body: { error: "entra_not_linked" } });
      const capped = await rpc(base, real, "tools/list", {}, "203.0.113.99");
      expect(capped.status).toBe(429);
      const retryAfter = Number(capped.headers.get("retry-after"));
      expect(retryAfter).toBeGreaterThan(590);
      expect(retryAfter).toBeLessThanOrEqual(600);
      expect(capped.headers.get("www-authenticate")).toBeNull();
      expect(calls.length).toBe(20);
    }));

  it("lets 21 concurrent real users behind one address through 20 at a time, with a 429 and never a 401", () =>
    withApp(async (base) => {
      fallback = { status: 404, body: { error: "entra_not_linked" } };
      delayMs = 150;
      const tokens = await Promise.all(Array.from({ length: 21 }, () => entraToken()));
      const answered = await Promise.all(tokens.map((t) => rpc(base, t, "tools/list", {}, "203.0.113.120")));
      const statuses = answered.map((r) => r.status);
      expect(statuses.filter((s) => s === 200)).toHaveLength(20);
      expect(statuses.filter((s) => s === 401)).toHaveLength(0);
      const capped = answered.filter((r) => r.status === 429);
      expect(capped).toHaveLength(1);
      expect(capped[0]!.headers.get("retry-after")).toBe("1");
      delayMs = 0;
      const after = await entraToken();
      expect((await rpc(base, after, "tools/list", {}, "203.0.113.120")).status).toBe(200);
    }));

  it("spends nothing on implausible tokens, so 25 of them do not lock out a real user behind the same address", () =>
    withApp(async (base) => {
      for (let i = 0; i < 25; i++) {
        expect((await rpc(base, await entraToken(3600, { aud: "00000000-0000-0000-0000-000000000000" }), "tools/list", {}, "203.0.113.130")).status)
          .toBe(401);
      }
      expect(calls).toHaveLength(0);
      const real = await entraToken();
      answers.set(real, { status: 404, body: { error: "entra_not_linked" } });
      expect((await rpc(base, real, "tools/list", {}, "203.0.113.130")).status).toBe(200);
    }));

  it("challenges a token the exchange rejects", () =>
    withApp(async (base) => {
      const token = await entraToken();
      answers.set(token, { status: 401, body: { error: "invalid_subject_token" } });
      const res = await rpc(base, token, "tools/list");
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain("invalid_token");
    }));

  it("answers 503, not a sign-in prompt, when the exchange is down", () =>
    withApp(async (base) => {
      const token = await entraToken();
      answers.set(token, { status: 503, body: {} });
      expect((await rpc(base, token, "tools/list")).status).toBe(503);
    }));
});

describe("the per-address refusal map under pressure", () => {
  const capAt = (address: string, now: number) => {
    for (let i = 0; i < 20; i++) {
      expect(reserveRefusal(address, now)).toBe(true);
      keepRefusal(address, now);
    }
    expect(reserveRefusal(address, now)).toBe(false);
  };
  afterEach(() => resetRefusalsForTests());

  it("keeps a capped address capped while 10,000 others come and go", () => {
    resetRefusalsForTests();
    const now = 1_000_000;
    capAt("198.51.100.1", now);
    for (let i = 0; i < 10_000; i++) {
      const other = `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;
      expect(reserveRefusal(other, now + 1)).toBe(true);
      releaseRefusal(other);
    }
    expect(refusalAddressesForTests()).toBeLessThanOrEqual(10_000);
    expect(reserveRefusal("198.51.100.1", now + 2)).toBe(false);
  });

  it("frees expired windows first, so a new address gets room without touching a live cap", () => {
    resetRefusalsForTests();
    for (let i = 0; i < 9_999; i++) {
      reserveRefusal(`10.0.${i >> 8}.${i & 255}`, 1_000);
      keepRefusal(`10.0.${i >> 8}.${i & 255}`, 1_000);
    }
    capAt("198.51.100.2", 2_000);
    expect(reserveRefusal("203.0.113.200", 2_000)).toBe(true);
    expect(refusalRetryAfter("198.51.100.2", 2_000)).toBe(600);
    expect(reserveRefusal("198.51.100.2", 2_000)).toBe(false);
  });

  it("lets a new address in when every entry is a live cap, by evicting the oldest cap", () => {
    resetRefusalsForTests();
    const now = 5_000;
    for (let i = 0; i < 10_000; i++) capAt(`10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`, now);
    expect(reserveRefusal("203.0.113.201", now)).toBe(true);
    expect(refusalAddressesForTests()).toBe(10_000);
    expect(reserveRefusal("10.0.0.0", now)).toBe(true);
    expect(reserveRefusal("10.0.39.15", now)).toBe(false);
  });

  it("never evicts an address with exchanges in flight, so its 21st concurrent request still gets 429", () => {
    resetRefusalsForTests();
    const now = 6_000;
    for (let i = 0; i < 20; i++) expect(reserveRefusal("198.51.100.9", now)).toBe(true);
    for (let i = 0; i < 9_999; i++) capAt(`10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`, now);
    for (let i = 0; i < 50; i++) expect(reserveRefusal(`172.16.0.${i}`, now)).toBe(true);
    expect(reserveRefusal("198.51.100.9", now)).toBe(false);
  });

  it("evicts an expired cap before a live address with a partial count (QA's probe)", () => {
    resetRefusalsForTests();
    capAt("198.51.100.12", 1_000);
    for (let i = 0; i < 5; i++) {
      expect(reserveRefusal("198.51.100.13", 1_700)).toBe(true);
      keepRefusal("198.51.100.13", 1_700);
    }
    for (let i = 0; i < 9_998; i++) capAt(`10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`, 1_700);
    expect(reserveRefusal("203.0.113.204", 1_700)).toBe(true);
    for (let i = 0; i < 15; i++) expect(reserveRefusal("198.51.100.13", 1_700)).toBe(true);
    expect(reserveRefusal("198.51.100.13", 1_700)).toBe(false);
  });

  it("keeps the in-flight count of an expired window, so the address stays limited when the map is full", () => {
    resetRefusalsForTests();
    for (let i = 0; i < 20; i++) expect(reserveRefusal("198.51.100.11", 8_000)).toBe(true);
    for (let i = 0; i < 9_999; i++) capAt(`10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`, 8_300);
    expect(reserveRefusal("203.0.113.203", 8_700)).toBe(true);
    expect(reserveRefusal("198.51.100.11", 8_700)).toBe(false);
  });

  it("waits a new address only when every entry has exchanges in flight", () => {
    resetRefusalsForTests();
    const now = 7_000;
    for (let i = 0; i < 10_000; i++) expect(reserveRefusal(`10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`, now)).toBe(true);
    expect(reserveRefusal("203.0.113.202", now)).toBe(false);
  });
});
