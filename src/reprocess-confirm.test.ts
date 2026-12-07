import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import express from "express";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { connect, errorText, stubApi, structured } from "./testing/harness.ts";

// A run of an MCP quote needs a person's yes: the client's own form when it declares one, else Kamai's page.
const JTI = "q7Vb2kLx9TzR0aYp";
const TOKEN = `v1.k1.${Buffer.from(JSON.stringify({ exp: 1, iat: 0, ids: "d", jti: JTI, n: 2, pid: "p1", tap: "t", uid: "u1", v: 1 })).toString("base64url")}.sig`;
const CONFIRM_URL = `https://app.kamai.io/confirm-charge?t=${JTI}`;
const ID_TOKEN = `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url")}.s`;
const PROJECT = "GET /v1/projects/p1";
const RUN = "POST /v1/projects/p1/reprocess";
const CONFIRM = "POST /v1/projects/p1/reprocess/confirm";
const QUOTE = "POST /v1/projects/p1/reprocess/quote";
const project = {
  id: "p1", name: "Tower", description: "", jobs: [],
  blueprints: [{ id: "bp1", name: "A-101", ready: true }, { id: "bp2", name: null, ready: true }],
};
const run = { job_id: "root", project_id: "p1", accepted: ["bp1", "bp2"], rejected: [], charged: 1, free: ["bp2"], pages_left: 38 };
const pending = {
  status: 409,
  body: { code: "confirm_pending", detail: "Not run: this charge needs confirmation in Kamai. Nothing was charged.", confirm_url: CONFIRM_URL, token_id: JTI },
};
const ARGS = {
  project_id: "p1", project_name: "Tower", sheet_names: ["A-101", ""], pages_charged: 1, free_blueprint_ids: ["bp2"],
  blueprint_ids: ["bp1", "bp2"], confirm_token: TOKEN,
};
const IMPERATIVE = /ask the user|tell the user|you must|\bcall |please|make sure/i;

type Call = { method: string; path: string; headers: Record<string, string>; body: unknown };
type Reply = { status?: number; body: unknown };

let base = "";
let close = () => {};
let setIdTokenSource: (source?: (audience: string) => Promise<string>) => void = () => {};
const realFetch = globalThis.fetch;

function stubApiLayer(routes: Record<string, Reply | (() => Reply)>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (input: URL | string, init?: RequestInit) => {
    if (String(input).startsWith(base)) return realFetch(input, init);
    const url = new URL(String(input));
    const call = {
      method: init?.method ?? "GET", path: url.pathname,
      headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    const hit = routes[`${call.method} ${call.path}`];
    const reply = typeof hit === "function" ? hit() : hit ?? { status: 404, body: { detail: "Not Found" } };
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  });
  return calls;
}

async function modernClient(answer?: (message: string) => { action: "accept" | "decline" | "cancel"; content?: Record<string, string | number | boolean | string[]> }, autoFulfill = true) {
  const client = new Client(
    { name: "modern", version: "1" },
    { capabilities: answer ? { elicitation: { form: {} } } : {}, versionNegotiation: { mode: "auto" }, inputRequired: { autoFulfill } },
  );
  if (answer) client.setRequestHandler("elicitation/create", async (request) => answer((request.params as { message: string }).message));
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { fetch: realFetch }));
  expect(client.getProtocolEra()).toBe("modern");
  return client;
}

const posts = (calls: Call[]) => calls.filter((c) => c.method === "POST").map((c) => `${c.method} ${c.path}`);

beforeAll(async () => {
  vi.stubEnv("KAMAI_REPROCESS", "on");
  vi.resetModules();
  const { handleMcp, mcpGuards } = await import("./index.ts");
  ({ setIdTokenSource } = await import("./service-auth.ts"));
  const app = express();
  app.post("/mcp", (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    req.principal = { uid: "u1", token: "user-token" };
    next();
  }, ...mcpGuards, handleMcp);
  const server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});
afterAll(() => {
  close();
  vi.unstubAllEnvs();
  vi.resetModules();
});
afterEach(() => {
  vi.unstubAllGlobals();
  setIdTokenSource();
});

describe("reprocess_sheets without a confirmation form: Kamai's page", () => {
  it("a 2025 client: the run is sent, and the API layer's confirm_pending comes back as the page link and nothing charged", async () => {
    const calls = stubApi({ [PROJECT]: { body: project }, [RUN]: pending });
    const client = await connect({ reprocess: true });
    const r = await client.callTool({ name: "reprocess_sheets", arguments: ARGS });
    expect(r.isError).toBe(true);
    expect(errorText(r)).toBe(`Not run: this charge needs confirmation in Kamai: ${CONFIRM_URL}. Nothing was charged.`);
    expect(structured(r)).toEqual({ charged: 0, confirm_url: CONFIRM_URL });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([PROJECT, RUN]);
    expect(errorText(r)).not.toMatch(IMPERATIVE);
  });

  it("a 2026 client that declares no elicitation: the run is sent, no confirm and no ID token", async () => {
    const calls = stubApiLayer({ [PROJECT]: { body: project }, [RUN]: pending });
    const ids = vi.fn(async () => ID_TOKEN);
    setIdTokenSource(ids);
    const client = await modernClient();
    const r = await client.callTool({ name: "reprocess_sheets", arguments: ARGS });
    expect(errorText(r)).toContain(CONFIRM_URL);
    expect(structured(r)).toMatchObject({ confirm_url: CONFIRM_URL });
    expect(posts(calls)).toEqual([RUN]);
    expect(ids).not.toHaveBeenCalled();
    await client.close();
  });

  it("a 2025 client over stateless HTTP has no capabilities on the request: the run is sent, never a form", async () => {
    const calls = stubApiLayer({ [PROJECT]: { body: project }, [RUN]: pending });
    const r = await realFetch(`${base}/mcp`, {
      method: "POST",
      headers: { accept: "application/json, text/event-stream", "content-type": "application/json", "mcp-protocol-version": "2025-11-25" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "reprocess_sheets", arguments: ARGS } }),
    });
    const raw = await r.text();
    const message = JSON.parse(raw.split("\n").find((l) => l.startsWith("data:"))?.slice(5) ?? raw);
    expect(message.result.isError).toBe(true);
    expect(message.result.structuredContent).toEqual({ charged: 0, confirm_url: CONFIRM_URL });
    expect(posts(calls)).toEqual([RUN]);
  });

  it("an API layer from before the confirmation: the run answers as before", async () => {
    const calls = stubApiLayer({ [PROJECT]: { body: project }, [RUN]: { status: 202, body: run } });
    const client = await modernClient();
    const r = await client.callTool({ name: "reprocess_sheets", arguments: ARGS });
    expect(r.isError, errorText(r)).toBeFalsy();
    expect(structured(r)).toMatchObject({ charged: 1, pages_left: 38 });
    expect(posts(calls)).toEqual([RUN]);
    await client.close();
  });

  it("a confirm_url that is not Kamai's confirmation page is not passed on", async () => {
    stubApi({ [PROJECT]: { body: project }, [RUN]: { ...pending, body: { ...pending.body, confirm_url: "https://evil.example/x?t=1" } } });
    const client = await connect({ reprocess: true });
    const r = await client.callTool({ name: "reprocess_sheets", arguments: ARGS });
    expect(errorText(r)).toBe("Not run: this charge needs confirmation in Kamai. Nothing was charged.");
    expect(structured(r)).toEqual({ charged: 0, confirm_url: null });
  });

  it("quote_reprocess passes the API layer's token_id and confirm_url through", async () => {
    stubApi({ [PROJECT]: { body: project }, [QUOTE]: { body: {
      project_id: "p1", would_accept: ["bp1"], would_reject: [], would_charge: 1, pages_left: 40, confirm_token: TOKEN,
      selection: { blueprint_ids: ["bp1"], pages_charged: 1 }, token_id: JTI, confirm_url: CONFIRM_URL,
    } } });
    const client = await connect({ reprocess: true });
    const r = await client.callTool({ name: "quote_reprocess", arguments: { project_id: "p1", blueprint_ids: ["bp1"] } });
    expect(structured(r)).toMatchObject({ token_id: JTI, confirm_url: CONFIRM_URL });
  });
});

// The API layer with confirmation: the run of an unconfirmed MCP quote answers confirm_pending until confirm lands.
function confirming(confirmReply: Reply | (() => Reply) = { body: { token_id: JTI, state: "confirmed" } }) {
  let confirmed = false;
  return {
    [PROJECT]: { body: project },
    [CONFIRM]: () => {
      const reply = typeof confirmReply === "function" ? confirmReply() : confirmReply;
      if ((reply.status ?? 200) < 300) confirmed = true;
      return reply;
    },
    [RUN]: () => (confirmed ? { status: 202, body: run } : pending),
  };
}

const accept = () => ({ action: "accept" as const, content: {} });

describe("reprocess_sheets with the client's confirmation form (2026-07-28 input_required)", () => {
  it("sends the run first and asks only after the API layer's confirm_pending, with the scope; a decline runs nothing", async () => {
    const calls = stubApiLayer(confirming());
    const asked: { message: string; postsSoFar: string[] }[] = [];
    const client = await modernClient((message) => {
      asked.push({ message, postsSoFar: posts(calls) });
      return { action: "decline" };
    });
    const r = await client.callTool({ name: "reprocess_sheets", arguments: ARGS });
    expect(asked).toHaveLength(1);
    expect(asked[0]!.postsSoFar).toEqual([RUN]);
    expect(asked[0]!.message).toBe(
      'Re-process 2 sheets in the Kamai project "Tower": A-101, bp2. 1 page comes off the plan; 1 sheet runs as a free retry, not charged. ' +
      "There is no refund if the analysis then fails. Everything you added yourself stays.",
    );
    expect(r.isError).toBe(true);
    expect(errorText(r)).toBe("Not run: the user declined this charge. Nothing was charged.");
    expect(posts(calls)).not.toContain(CONFIRM);
    await client.close();
  });

  it("a cancel runs nothing either", async () => {
    const calls = stubApiLayer(confirming());
    const client = await modernClient(() => ({ action: "cancel" }));
    const r = await client.callTool({ name: "reprocess_sheets", arguments: ARGS });
    expect(errorText(r)).toBe("Not run: the confirmation of this charge was closed without an answer. Nothing was charged.");
    expect(posts(calls)).not.toContain(CONFIRM);
    await client.close();
  });

  it("an accept: the API layer confirm with the user's bearer and the service ID token, then the run again with the same request_id", async () => {
    const calls = stubApiLayer(confirming());
    const audiences: string[] = [];
    setIdTokenSource(async (audience) => (audiences.push(audience), ID_TOKEN));
    const { requestIdFor } = await import("./reprocess.ts");
    const { API_BASE_URL } = await import("./config.ts");
    const client = await modernClient(accept);
    const r = await client.callTool({ name: "reprocess_sheets", arguments: ARGS });
    expect(r.isError, errorText(r)).toBeFalsy();
    expect(posts(calls)).toEqual([RUN, RUN, CONFIRM, RUN]);
    const confirm = calls.find((c) => c.path.endsWith("/confirm"))!;
    expect(confirm.body).toEqual({ token_id: JTI });
    expect(confirm.headers.authorization).toBe("Bearer user-token");
    expect(confirm.headers["x-kamai-service-auth"]).toBe(`Bearer ${ID_TOKEN}`);
    expect(audiences).toEqual([API_BASE_URL]);
    const runs = calls.filter((c) => c.path.endsWith("/reprocess"));
    for (const c of runs) {
      expect(c.body).toMatchObject({ confirm_token: TOKEN, request_id: requestIdFor(TOKEN) });
      expect(c.headers["x-kamai-service-auth"]).toBeUndefined();
    }
    expect(structured(r)).toMatchObject({ charged: 1 });
    await client.close();
  });

  it("a repeat after a completed run gets the API layer's replay with no prompt", async () => {
    const calls = stubApiLayer({ [PROJECT]: { body: project }, [RUN]: { status: 202, body: run } });
    const asked = vi.fn(accept);
    const client = await modernClient(asked);
    const r = await client.callTool({ name: "reprocess_sheets", arguments: ARGS });
    expect(r.isError, errorText(r)).toBeFalsy();
    expect(structured(r)).toMatchObject({ charged: 1 });
    expect(asked).not.toHaveBeenCalled();
    expect(posts(calls)).toEqual([RUN]);
    await client.close();
  });

  it("an API layer from before the confirmation, or with it switched off (the first run answers 202), never prompts", async () => {
    const calls = stubApiLayer({ [PROJECT]: { body: project }, [RUN]: { status: 202, body: run } });
    const asked = vi.fn(accept);
    const client = await modernClient(asked);
    await client.callTool({ name: "reprocess_sheets", arguments: ARGS });
    await client.callTool({ name: "reprocess_sheets", arguments: ARGS });
    expect(asked).not.toHaveBeenCalled();
    expect(posts(calls)).toEqual([RUN, RUN]);
    await client.close();
  });

  it("a run the API layer refuses before confirm_pending (selection_changed) never prompts", async () => {
    const calls = stubApiLayer({ [PROJECT]: { body: project }, [RUN]: { status: 409, body: { code: "selection_changed" } } });
    const asked = vi.fn(accept);
    const client = await modernClient(asked);
    const r = await client.callTool({ name: "reprocess_sheets", arguments: ARGS });
    expect(asked).not.toHaveBeenCalled();
    expect(errorText(r)).toContain("differ from the ones in that quote");
    expect(posts(calls)).toEqual([RUN]);
    await client.close();
  });

  it("an answer whose call differs from the one shown is not taken: the form is asked again", async () => {
    const calls = stubApiLayer(confirming());
    setIdTokenSource(async () => ID_TOKEN);
    const asked = vi.fn(accept);
    const client = await modernClient(asked, false);
    const first = (await client.callTool({ name: "reprocess_sheets", arguments: ARGS }, { allowInputRequired: true })) as unknown as Record<string, any>;
    expect(first.resultType).toBe("input_required");
    const changed = { ...ARGS, pages_charged: 2, free_blueprint_ids: [] };
    const again = (await client.callTool({
      name: "reprocess_sheets", arguments: changed,
      inputResponses: { confirm_charge: { action: "accept", content: {} } }, requestState: first.requestState,
    } as never, { allowInputRequired: true })) as unknown as Record<string, any>;
    expect(again.resultType).toBe("input_required");
    expect(again.requestState).not.toBe(first.requestState);
    expect(posts(calls)).not.toContain(CONFIRM);
    const same = (await client.callTool({
      name: "reprocess_sheets", arguments: ARGS,
      inputResponses: { confirm_charge: { action: "accept", content: {} } }, requestState: first.requestState,
    } as never, { allowInputRequired: true })) as unknown as Record<string, any>;
    expect(same.isError, JSON.stringify(same)).toBeFalsy();
    expect(posts(calls).filter((p) => p === CONFIRM)).toHaveLength(1);
    await client.close();
  });

  it.each([
    ["the API layer refuses the confirm", () => ({ status: 403, body: { code: "forbidden", detail: "This call is accepted only from the Kamai MCP service." } })],
    ["the API layer is unreachable", () => { throw new Error("down"); }],
    ["the API layer has no confirm route", () => ({ status: 404, body: { detail: "Not Found" } })],
  ])("%s: no further run, and nothing charged", async (_, confirm) => {
    const calls = stubApiLayer(confirming(confirm as () => Reply));
    setIdTokenSource(async () => ID_TOKEN);
    const client = await modernClient(accept);
    const r = await client.callTool({ name: "reprocess_sheets", arguments: ARGS });
    expect(r.isError).toBe(true);
    expect(errorText(r)).toBe("Not run: Kamai did not record the confirmation of this charge. Nothing was charged.");
    expect(posts(calls)).toEqual([RUN, RUN, CONFIRM]);
    await client.close();
  });

  it("a confirm that runs past its bound is stopped: no further run, and nothing charged", async () => {
    const routes = confirming();
    const calls = stubApiLayer(routes);
    const stubbed = globalThis.fetch;
    let signalled = false;
    vi.stubGlobal("fetch", async (input: URL | string, init?: RequestInit) => {
      if (String(input).endsWith("/reprocess/confirm")) {
        signalled = init?.signal instanceof AbortSignal;
        calls.push({ method: "POST", path: new URL(String(input)).pathname, headers: {}, body: undefined });
        throw new DOMException("The operation timed out.", "TimeoutError");
      }
      return stubbed(input, init);
    });
    setIdTokenSource(async () => ID_TOKEN);
    const client = await modernClient(accept);
    const r = await client.callTool({ name: "reprocess_sheets", arguments: ARGS });
    expect(signalled).toBe(true);
    expect(errorText(r)).toBe("Not run: Kamai did not record the confirmation of this charge. Nothing was charged.");
    expect(posts(calls)).toEqual([RUN, RUN, CONFIRM]);
    const { CONFIRM_TIMEOUT_MS } = await import("./api.ts");
    expect(CONFIRM_TIMEOUT_MS).toBe(20_000);
    await client.close();
  });

  it("no ID token (no metadata server): no confirm, no further run", async () => {
    const calls = stubApiLayer(confirming());
    setIdTokenSource(async () => { throw new Error("no metadata server"); });
    const client = await modernClient(accept);
    const r = await client.callTool({ name: "reprocess_sheets", arguments: ARGS });
    expect(errorText(r)).toBe("Not run: Kamai did not record the confirmation of this charge. Nothing was charged.");
    expect(posts(calls)).toEqual([RUN, RUN]);
    await client.close();
  });

  it("an expired quote says so in its own words, and runs nothing", async () => {
    const calls = stubApiLayer(confirming({ status: 409, body: { code: "token_expired" } }));
    setIdTokenSource(async () => ID_TOKEN);
    const client = await modernClient(accept);
    const r = await client.callTool({ name: "reprocess_sheets", arguments: ARGS });
    expect(errorText(r)).toBe("Not run: this quote expired before the charge was confirmed. Nothing was charged.");
    expect(posts(calls)).toEqual([RUN, RUN, CONFIRM]);
    await client.close();
  });

  it("confirm says token_used (it ran meanwhile): the run is sent again and the API layer answers its first result", async () => {
    let ran = false;
    const calls = stubApiLayer({
      [PROJECT]: { body: project },
      [CONFIRM]: () => ((ran = true), { status: 409, body: { code: "token_used" } }),
      [RUN]: () => (ran ? { status: 202, body: run } : pending),
    });
    setIdTokenSource(async () => ID_TOKEN);
    const client = await modernClient(accept);
    const r = await client.callTool({ name: "reprocess_sheets", arguments: ARGS });
    expect(r.isError, errorText(r)).toBeFalsy();
    expect(posts(calls)).toEqual([RUN, RUN, CONFIRM, RUN]);
    await client.close();
  });

  it("a confirm_pending without a token_id goes the page way", async () => {
    const calls = stubApiLayer({ [PROJECT]: { body: project }, [RUN]: { ...pending, body: { ...pending.body, token_id: undefined } } });
    const asked = vi.fn(accept);
    const client = await modernClient(asked);
    const r = await client.callTool({ name: "reprocess_sheets", arguments: ARGS });
    expect(asked).not.toHaveBeenCalled();
    expect(structured(r)).toEqual({ charged: 0, confirm_url: CONFIRM_URL });
    expect(posts(calls)).toEqual([RUN]);
    await client.close();
  });

  it("a 2025 connection that declared elicitation at initialize (local stdio) asks through the SDK's shim", async () => {
    const { Client: LegacyClient, InMemoryTransport } = await import("@modelcontextprotocol/client");
    const { buildServer } = await import("./server.ts");
    const calls = stubApiLayer(confirming());
    setIdTokenSource(async () => ID_TOKEN);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new LegacyClient({ name: "stdio", version: "1" }, { capabilities: { elicitation: {} } });
    const asked = vi.fn(async () => accept());
    client.setRequestHandler("elicitation/create", asked);
    await Promise.all([buildServer({ uid: "u1", token: "user-token" }, {}, { reprocess: true }).connect(st), client.connect(ct)]);
    expect(client.getProtocolEra()).toBe("legacy");
    const r = await client.callTool({ name: "reprocess_sheets", arguments: ARGS });
    expect(r.isError, errorText(r)).toBeFalsy();
    expect(asked).toHaveBeenCalledTimes(1);
    expect(posts(calls)).toEqual([RUN, RUN, CONFIRM, RUN]);
    await client.close();
  });

  it("states facts only in every result text", async () => {
    const texts: string[] = [];
    for (const [action, confirm] of [
      ["decline", undefined],
      ["cancel", undefined],
      ["accept", { status: 403, body: { code: "forbidden" } }],
      ["accept", { status: 409, body: { code: "token_expired" } }],
    ] as const) {
      stubApiLayer(confirming(confirm));
      setIdTokenSource(async () => ID_TOKEN);
      const client = await modernClient(() => ({ action, content: {} }));
      texts.push(errorText(await client.callTool({ name: "reprocess_sheets", arguments: ARGS })));
      await client.close();
    }
    stubApiLayer({ [PROJECT]: { body: project }, [RUN]: pending });
    const plain = await modernClient();
    texts.push(errorText(await plain.callTool({ name: "reprocess_sheets", arguments: ARGS })));
    await plain.close();
    expect(texts).toHaveLength(5);
    expect(texts[4]).toContain(CONFIRM_URL);
    for (const t of texts) {
      expect(t).toMatch(/^Not run: /);
      expect(t).toContain("Nothing was charged.");
      expect(t, t).not.toMatch(IMPERATIVE);
    }
  });
});

describe("the service ID token", () => {
  it("is read from the metadata server with its header, for the given audience, in full format", async () => {
    vi.resetModules();
    const { metadataIdToken } = await import("./service-auth.ts");
    const seen: { url: string; flavor: string | undefined }[] = [];
    vi.stubGlobal("fetch", async (input: URL | string, init?: RequestInit) => {
      seen.push({ url: String(input), flavor: (init?.headers as Record<string, string>)["Metadata-Flavor"] });
      return new Response(`${ID_TOKEN}\n`);
    });
    expect(await metadataIdToken("https://api.example")).toBe(ID_TOKEN);
    expect(seen).toEqual([{
      url: "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=https%3A%2F%2Fapi.example&format=full",
      flavor: "Google",
    }]);
  });

  it("is cached until 5 minutes before it expires", async () => {
    vi.resetModules();
    const { serviceIdToken, setIdTokenSource: set } = await import("./service-auth.ts");
    const exp = 2_000_000;
    const token = `h.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.s`;
    const source = vi.fn(async () => token);
    set(source);
    expect(await serviceIdToken("a", exp * 1000 - 3_600_000)).toBe(token);
    expect(await serviceIdToken("a", exp * 1000 - 300_001)).toBe(token);
    expect(source).toHaveBeenCalledTimes(1);
    await serviceIdToken("a", exp * 1000 - 300_000);
    expect(source).toHaveBeenCalledTimes(2);
    await serviceIdToken("b", exp * 1000 - 3_600_000);
    expect(source).toHaveBeenCalledTimes(3);
  });
});
