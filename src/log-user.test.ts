import { CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY } from "@modelcontextprotocol/server";
import express from "express";
import type { AddressInfo } from "node:net";
import { SignJWT, generateKeyPair, jwtVerify } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";

import { rejectionOf, requireBearer } from "./auth.ts";
import { handleMcp, isVersionProbe, mcpGuards, requestedVersion } from "./index.ts";
import { claimedEmail, once, spend } from "./log.ts";

const ISS = "https://auth.example";
const AUD = "https://mcp.example";

async function refusal(sign: (jwt: SignJWT) => SignJWT, signer?: CryptoKey) {
  const ours = await generateKeyPair("RS256");
  const token = await sign(new SignJWT({ email: "user@example.com", client_id: "mcpc_1" })
    .setProtectedHeader({ alg: "RS256" }).setSubject("uid-1").setIssuer(ISS)).sign(signer ?? ours.privateKey);
  try {
    await jwtVerify(token, ours.publicKey, { issuer: ISS, audience: AUD });
  } catch (err) {
    return rejectionOf(err, token);
  }
  throw new Error("token verified");
}

function capture(name: string) {
  const lines: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  });
  return () => lines.map((l) => JSON.parse(l)).filter((e) => e.event_name === name);
}

afterEach(() => vi.restoreAllMocks());

describe("who a refused token names", () => {
  it("names the verified user of an expired token", async () => {
    const r = await refusal((j) => j.setAudience(AUD).setIssuedAt(1_700_000_000).setExpirationTime(1_700_000_100));
    expect(r).toEqual({ reason: "expired", client_id: "mcpc_1", user: { id: "uid-1", email: "user@example.com" } });
  });

  it("names the verified user of a token for another audience", async () => {
    const r = await refusal((j) => j.setAudience("https://other.example").setExpirationTime("1h"));
    expect(r.reason).toBe("claim_aud");
    expect(r.user).toEqual({ id: "uid-1", email: "user@example.com" });
  });

  it("never gives a token with a foreign signature a verified email", async () => {
    const theirs = await generateKeyPair("RS256");
    const r = await refusal((j) => j.setAudience(AUD).setExpirationTime("1h"), theirs.privateKey);
    expect(r.reason).toBe("jws_signature_verification_failed");
    expect(r.user).toEqual({ email_claimed: "user@example.com", email_verified: false });
    expect(r.client_id).toBeUndefined();
  });

  it("drops a claimed address that is not address-shaped", () => {
    expect(claimedEmail(" User@Example.com ")).toEqual({ email_claimed: "user@example.com", email_verified: false });
    expect(claimedEmail("a@b.c\r\nforged")).toBeUndefined();
    expect(claimedEmail(`${"a".repeat(250)}@b.cc`)).toBeUndefined();
    expect(claimedEmail("not an address")).toBeUndefined();
    expect(claimedEmail(42)).toBeUndefined();
    for (const code of [0x200b, 0x200f, 0x202a, 0x202e, 0x2066, 0x2069, 0xfeff]) {
      expect(claimedEmail(`us${String.fromCharCode(code)}er@example.com`), code.toString(16)).toBeUndefined();
    }
  });

  it("names nobody for a token that is not a JWT", () => {
    expect(rejectionOf(new Error("Invalid Compact JWS"), "garbage")).toEqual({ reason: "rejected" });
  });
});

describe("mcp_auth_rejected", () => {
  const challenge = () => {
    const res = { status() { return this; }, set() { return this; }, json() { return this; } };
    return res as unknown as Parameters<typeof requireBearer>[1];
  };

  it("logs a missing bearer without a user, once an hour per client", async () => {
    const events = capture("mcp_auth_rejected");
    const req = { path: "/mcp", headers: { "user-agent": "probe-once/1.0" } } as unknown as Parameters<typeof requireBearer>[0];
    await requireBearer(req, challenge(), () => {});
    await requireBearer(req, challenge(), () => {});
    const lines = events();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ severity: "INFO", event_data: { reason: "missing_bearer", user_agent: "probe-once/1.0", path: "/mcp" } });
    expect(lines[0].user_data).toBeUndefined();
  });

  it("caps anonymous lines at 60 an hour however often the user agent changes", async () => {
    const events = capture("mcp_auth_rejected");
    for (let i = 0; i < 200; i++) {
      const req = { path: "/mcp", headers: { "user-agent": `rotating-${i}` } } as unknown as Parameters<typeof requireBearer>[0];
      await requireBearer(req, challenge(), () => {});
    }
    expect(events().length).toBeGreaterThan(0);
    expect(events().length).toBeLessThanOrEqual(60);
  });

  it("makes a flood visible: one WARNING when the cap is reached, the hidden count with the next window", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
      const flood = async (tag: string, n: number) => {
        for (let i = 0; i < n; i++) {
          const req = { path: "/mcp", headers: { "user-agent": `${tag}-${i}` } } as unknown as Parameters<typeof requireBearer>[0];
          await requireBearer(req, challenge(), () => {});
        }
      };
      await flood("opens-the-window", 1);
      const warnings = capture("mcp_auth_rejected_suppressed");
      await flood("flood-a", 69);
      expect(warnings()).toEqual([expect.objectContaining({ severity: "WARNING", event_data: { phase: "cap_reached", limit: 60 } })]);
      vi.setSystemTime(new Date("2030-01-01T01:00:01Z"));
      await flood("flood-b", 1);
      expect(warnings()[1]).toMatchObject({
        severity: "WARNING",
        event_data: { phase: "window_closed", limit: 60, window_start: "2030-01-01T00:00:00.000Z", suppressed: 10 },
      });
      expect(warnings()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("puts no token into the line", async () => {
    const events = capture("mcp_auth_rejected");
    const token = "e30.e30.c2ln";
    const req = { path: "/", headers: { authorization: `Bearer ${token}`, "user-agent": "no-token-in-line/1.0" } } as unknown as Parameters<typeof requireBearer>[0];
    await requireBearer(req, challenge(), () => {});
    expect(JSON.stringify(events())).not.toContain(token);
  });
});

async function withApp(run: (base: string) => Promise<void>, real = false): Promise<void> {
  const app = express();
  app.post("/mcp", (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    req.principal = { uid: "u1", email: "u1@example.com", token: "t" };
    next();
  }, ...mcpGuards, real ? handleMcp : (_req: express.Request, res: express.Response) => {
    res.json({ jsonrpc: "2.0", id: 1, result: {} });
  });
  const server = app.listen(0);
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.close();
  }
}

const post = (base: string, body: string, type = "application/json") =>
  fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": type, "user-agent": "Claude-User" }, body });

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("mcp_request_refused", () => {
  it("names the signed-in caller of a refused request, once an hour per error", () =>
    withApp(async (base) => {
      const events = capture("mcp_request_refused");
      const batch = JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", id: 2, method: "ping" }]);
      expect((await post(base, batch)).status).toBe(400);
      expect((await post(base, batch)).status).toBe(400);
      expect((await post(base, "{}", "text/plain")).status).toBe(415);
      await settle();
      const lines = events();
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatchObject({
        severity: "WARNING",
        event_data: { status: 400, error: "Batch requests are not supported", user_agent: "Claude-User" },
        user_data: { id: "u1", email: "u1@example.com" },
      });
      expect(lines[1].event_data.status).toBe(415);
    }));

  const modern = (base: string, version: string, params: Record<string, unknown>) =>
    fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "user-agent": "Claude-User", "mcp-protocol-version": version, "mcp-method": "server/discover" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params }),
    });
  const envelope = (version: string) =>
    ({ _meta: { [PROTOCOL_VERSION_META_KEY]: version, [CLIENT_INFO_META_KEY]: { name: "probe", version: "1" }, [CLIENT_CAPABILITIES_META_KEY]: {} } });

  it("logs a probe of a protocol newer than ours at INFO, decided by the version it names", () =>
    withApp(async (base) => {
      const events = capture("mcp_request_refused");
      expect((await modern(base, "2099-01-01", envelope("2099-01-01"))).status).toBe(400);
      await settle();
      expect(events().map((l) => [l.severity, l.event_data.method])).toEqual([["INFO", "server/discover"]]);
    }, true));

  it("logs a version we speak on a malformed request at WARNING: a client bug, not a probe", () =>
    withApp(async (base) => {
      const events = capture("mcp_request_refused");
      expect((await modern(base, "2026-07-28", {})).status).toBe(400);
      await settle();
      const lines = events();
      expect(lines.map((l) => [l.severity, l.event_data.method])).toEqual([["WARNING", "server/discover"]]);
      expect(lines[0].event_data.error).toMatch(/_meta/);
    }, true));

  it("serves a valid 2026-07-28 server/discover and logs no refusal", () =>
    withApp(async (base) => {
      const events = capture("mcp_request_refused");
      expect((await modern(base, "2026-07-28", envelope("2026-07-28"))).status).toBe(200);
      await settle();
      expect(events()).toHaveLength(0);
    }, true));

  it("leaves a refused tool call or read to mcp_request, which names the caller too", () =>
    withApp(async (base) => {
      const refused = capture("mcp_request_refused");
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "x".repeat(5000) } });
      expect((await post(base, body)).status).toBe(400);
      await settle();
      expect(refused()).toHaveLength(0);
    }));

  it("logs nothing for a request that succeeds", () =>
    withApp(async (base) => {
      const events = capture("mcp_request_refused");
      expect((await post(base, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }))).status).toBe(200);
      await settle();
      expect(events()).toHaveLength(0);
    }));
});

describe("isVersionProbe", () => {
  it.each([
    [400, "2099-01-01", true],
    [400, "2026-07-28", false],
    [400, "2025-11-25", false],
    [400, undefined, false],
    [415, "2099-01-01", false],
  ])("%s %s → %s", (status, version, expected) => {
    expect(isVersionProbe(status as number, version)).toBe(expected);
  });
});

describe("requestedVersion", () => {
  const req = (header: string | undefined, params: Record<string, unknown> | undefined) =>
    ({ get: (name: string) => (name.toLowerCase() === "mcp-protocol-version" ? header : undefined), body: { params } }) as unknown as express.Request;
  it.each([
    ["the header alone", "2099-01-01", {}, "2099-01-01"],
    ["the _meta envelope alone", undefined, { _meta: { [PROTOCOL_VERSION_META_KEY]: "2099-01-01" } }, "2099-01-01"],
    ["initialize's params.protocolVersion alone", undefined, { protocolVersion: "2099-01-01" }, "2099-01-01"],
    ["the header over _meta", "2025-11-25", { _meta: { [PROTOCOL_VERSION_META_KEY]: "2099-01-01" } }, "2025-11-25"],
    ["_meta over params.protocolVersion", undefined, { _meta: { [PROTOCOL_VERSION_META_KEY]: "2099-01-01" }, protocolVersion: "2025-11-25" }, "2099-01-01"],
    ["nothing named", undefined, undefined, undefined],
    ["a non-string", undefined, { protocolVersion: 7 }, undefined],
  ])("%s", (_case, header, params, expected) => {
    expect(requestedVersion(req(header as string | undefined, params as Record<string, unknown> | undefined))).toBe(expected);
  });
});

describe("log throttles", () => {
  it("a budget allows its limit an hour, says when it starts hiding and how many it hid", () => {
    const t = 1_000_000;
    const got = [0, 1, 2, 3, 4].map((i) => spend("test-budget", 3, t + i));
    expect(got.map((g) => g.allow)).toEqual([true, true, true, false, false]);
    expect(got.map((g) => g.capReached)).toEqual([false, false, false, true, false]);
    const next = spend("test-budget", 3, t + 3_600_000);
    expect(next).toEqual({ allow: true, capReached: false, closed: { window_start: new Date(t).toISOString(), suppressed: 2 } });
    expect(spend("test-budget", 3, t + 7_200_000).closed).toBeUndefined();
  });

  it("a flood of new keys evicts the oldest ones, not every remembered caller", () => {
    const t = 5_000_000;
    expect(once("real-caller-first", t)).toBe(true);
    expect(once("real-caller-last", t)).toBe(true);
    for (let i = 0; i < 10_000; i++) once(`flood-${i}`, t);
    expect(once("flood-0", t)).toBe(false);
    expect(once("flood-9999", t)).toBe(false);
    expect(once("real-caller-first", t)).toBe(true);
  });
});
