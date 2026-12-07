import { InMemoryTransport } from "@modelcontextprotocol/client";
import { Client } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildServer } from "./server.ts";
import { convertedReply, stubConvertedSheet } from "./testing/converted-sheet.ts";
import { connect, errorText, structured, stubApi } from "./testing/harness.ts";

/** A floor plan states no vertical dimension, so every height this tool writes
 * is a figure a person supplied. The tests are weighted at the seams that
 * matter: a figure without its unit must not reach the wire, and an element
 * the API layer turned away must never be counted inside a success.
 *
 * Everything drives the registered MCP tool over an in-memory transport, the
 * way the list_elements tests do, so what is exercised is the tool a host
 * actually calls and not a function only the tests can reach. `fetch` is the
 * only stub. */
describe("set_opening_height", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function connect(queryTools = false) {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" }, { capabilities: {} });
    const server = buildServer({ uid: "test", token: "test" }, {}, { queryTools });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return client;
  }

  type Call = { url: string; method: string; body: Record<string, unknown> };
  type Reply = { status: number; body: unknown };

  /** The API layer's batch route: POST /v1/projects/{p}/blueprints/{b}/opening-pieces with the
   * whole selection. Kamai decides what is written and what is
   * refused; this stub does what the route does.
   *
   * `replies` is keyed by element id. A 409 or a coded 404 refuses that element alone
   * (wrong_class / not_found) and the rest are written; any other reply refuses the whole call
   * and is the route's answer; an id with no entry is written and read back. */
  function stubPatch(calls: Call[], replies: Record<string, Reply> = {}) {
    vi.stubGlobal("fetch", async (url: URL, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ url: String(url), method: init?.method ?? "GET", body });
      const height = body.height as { value: number } | undefined;
      const respond = (status: number, payload: unknown) =>
        new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
      const written: unknown[] = [];
      const refused: unknown[] = [];
      for (const id of [...new Set(body.ids as string[])]) {
        const reply = replies[id];
        const coded = (reply?.body as { code?: string } | undefined)?.code;
        if (reply?.status === 409) refused.push({ id, code: "wrong_class", detail: "wrong class" });
        else if (reply?.status === 404 && coded === "not_found") refused.push({ id, code: "not_found", detail: "gone" });
        else if (reply && reply.status !== 200) return respond(reply.status, reply.body);
        else
          written.push(reply?.body ?? {
            id,
            tag: body.tag ?? null,
            height_units: height === undefined ? null : 100,
            height_m: height === undefined ? null : 2.1,
            feature_class: "wall_surface_with_opening",
          });
      }
      const fields = [...(height === undefined ? [] : ["height"]), ...(body.tag === undefined ? [] : ["tag"])];
      return respond(200, { applied: written.length > 0, changed: written.length, fields, written, refused });
    });
  }

  /** What the API layer sends when the write is refused, as problem+json with the
   * frozen `code` vocabulary. The wrong-class refusal is invalid_request with 409:
   * per element, so it must never stop the rest of the selection. */
  const wrongClass: Reply = {
    status: 409,
    body: { code: "invalid_request", detail: "That element is class wall, not wall_surface_with_opening." },
  };
  const noScale: Reply = { status: 400, body: { code: "needs_scale", title: "Blueprint has no scale" } };
  // An API layer older than the problem vocabulary: a bare detail string, status only.
  const legacyNoScale: Reply = { status: 400, body: { detail: "this sheet has no usable scale" } };
  const unwitnessed: Reply = {
    status: 422,
    body: {
      code: "invalid_request",
      detail:
        "height must be a height the user stated: height_quote has to be the user's own words containing that number and unit, next to the word for what it measures. If the user did not state it, leave height out.",
    },
  };
  const QUOTE = "the doors are 7 ft tall";

  it("is advertised as a write, not a read", async () => {
    const client = await connect();
    const tools = (await client.listTools()).tools;
    const tool = tools.find((t) => t.name === "set_opening_height");
    expect(tool).toBeDefined();
    expect(tool?.annotations?.readOnlyHint).toBe(false);
    expect(tool?.annotations?.destructiveHint).toBe(true);
    expect(tool?._meta?.ui).toBeUndefined();
    // The three rules the model cannot read off the schema.
    expect(tool?.description).toMatch(/never pass a standard, typical or assumed/i);
    expect(tool?.description).toContain("height_quote");
    expect(tool?.annotations?.idempotentHint).toBe(true);
    expect(tool?.description).toMatch(/printed on the sheet/i);
    expect(tool?.description).toContain("wall_surface_with_opening");
    // No worked figure anywhere in the prose the model reads: a plausible
    // number offered here is a number that gets copied onto a real drawing.
    expect(JSON.stringify(tool)).not.toMatch(/\d\.\d\s*m\b/);
  });

  it("POSTs the whole selection in one call", async () => {
    const calls: Call[] = [];
    stubPatch(calls);
    const client = await connect();
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: {
        blueprint_id: "bp1",
        project_id: "pr1",
        ids: ["op-1", "op-2"],
        height: 7,
        height_unit: "ft",
        height_quote: QUOTE,
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe("http://127.0.0.1:8005/v1/projects/pr1/blueprints/bp1/opening-pieces");
    // The height travels exactly as the user stated it; the server witnesses the words
    // and does every conversion. No metres are computed here.
    expect(calls[0]!.body).toEqual({ ids: ["op-1", "op-2"], height: { value: 7, unit: "ft", quote: QUOTE } });
    expect(calls[0]!.body).not.toHaveProperty("height_m");
    expect(calls[0]!.body).not.toHaveProperty("height_unit");
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.applied).toBe(true);
    expect(structured.changed).toBe(2);
    expect(structured.fields).toEqual(["height"]);
    expect(structured.refused).toEqual([]);
    expect((structured.written as Array<Record<string, unknown>>).map((row) => row.id)).toEqual([
      "op-1",
      "op-2",
    ]);
  });

  it("sends the figure and unit unconverted", async () => {
    const calls: Call[] = [];
    stubPatch(calls);
    const client = await connect();
    await client.callTool({
      name: "set_opening_height",
      arguments: {
        blueprint_id: "bp1",
        project_id: "pr1",
        ids: ["op-1"],
        height: 90,
        height_unit: "cm",
        height_quote: "90 cm doors",
      },
    });
    expect(calls[0]!.body.height).toEqual({ value: 90, unit: "cm", quote: "90 cm doors" });
    expect(calls[0]!.body).not.toHaveProperty("tag");
  });

  it("refuses a height without the user's words, before calling the API", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const client = await connect();
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["op-1"], height: 7, height_unit: "ft" },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/height_quote/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses words with no height", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const client = await connect();
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["op-1"], height_quote: QUOTE, tag: "door" },
    });
    expect(result.isError).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("surfaces the server's refusal of unstated words and stops after the first", async () => {
    const calls: Call[] = [];
    const ids = Array.from({ length: 12 }, (_, i) => `op-${i}`);
    stubPatch(calls, Object.fromEntries(ids.map((id) => [id, unwitnessed])));
    const client = await connect();
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids, height: 7, height_unit: "ft", height_quote: "make them standard" },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("must be a height the user stated");
    expect(calls).toHaveLength(1);
  });

  // A bare 404 means the API has no such route. That is not "no such element", and one
  // answer is enough to know every other element gets the same.
  it("reads a bare 404 as a missing route and stops the fan-out", async () => {
    const calls: Call[] = [];
    const ids = Array.from({ length: 12 }, (_, i) => `op-${i}`);
    const bare: Reply = { status: 404, body: { detail: "Not Found" } };
    stubPatch(calls, Object.fromEntries(ids.map((id) => [id, bare])));
    const client = await connect();
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids, tag: "door" },
    });
    expect(result.isError).toBe(true);
    const said = JSON.stringify(result.content);
    expect(said).toMatch(/not available on the server yet/);
    expect(said).not.toMatch(/No element with that id/);
    expect(calls).toHaveLength(1);
  });

  it("keeps going past a coded not_found, which is per element", async () => {
    const calls: Call[] = [];
    stubPatch(calls, {
      "gone-1": { status: 404, body: { code: "not_found", detail: "No element with that id is on this blueprint." } },
    });
    const client = await connect();
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["gone-1", "op-2", "op-3"], tag: "door" },
    });
    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as { changed: number; refused: Array<{ id: string; reason: string }> };
    expect(structured.changed).toBe(2);
    expect(structured.refused.map((r) => r.id)).toEqual(["gone-1"]);
    expect(calls).toHaveLength(1);
  });

  it("points at find_elements for the ids when the query tools are on", async () => {
    const calls: Call[] = [];
    stubPatch(calls, { "wall-9": wrongClass });
    const client = await connect(true);
    const tool = (await client.listTools()).tools.find((t) => t.name === "set_opening_height");
    expect(tool?.description).toContain("find_elements with category opening_pieces");
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["wall-9"], tag: "door" },
    });
    expect(JSON.stringify(result.content)).toContain("find_elements with category opening_pieces");
  });

  it("writes a tag on its own and reports back what is now stored", async () => {
    const calls: Call[] = [];
    stubPatch(calls, {
      "op-1": {
        status: 200,
        body: {
          id: "op-1",
          tag: "window",
          height_units: 120,
          height_m: 1.2,
          feature_class: "wall_surface_with_opening",
        },
      },
    });
    const client = await connect();
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["op-1"], tag: "window" },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({ ids: ["op-1"], tag: "window" });
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.fields).toEqual(["tag"]);
    // Read back from the row, not echoed from the request: a tag-only write
    // still reports the height already sitting on the piece.
    expect((structured.written as Array<Record<string, unknown>>)[0]).toMatchObject({
      tag: "window",
      height_m: 1.2,
      height_units: 120,
    });
  });

  it("explains a refusal on an element that is not an opening piece", async () => {
    const calls: Call[] = [];
    stubPatch(calls, { "wall-9": wrongClass });
    const client = await connect();
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["wall-9"], tag: "door" },
    });
    expect(result.isError).toBe(true);
    const said = JSON.stringify(result.content);
    expect(said).toMatch(/not a wall-surface opening piece/i);
    // The class that IS writable, and how to select it.
    expect(said).toContain("wall_surface_with_opening");
    expect(said).toContain("list_elements");
    // Nothing was written, so nothing may read as applied.
    expect(said).not.toMatch(/"applied":\s*true/);
    // The transport's own status is not the user's business.
    expect(said).not.toMatch(/\b409\b/);
  });

  it("says the sheet needs a scale before a height can be converted", async () => {
    const calls: Call[] = [];
    stubPatch(calls, { "op-1": noScale });
    const client = await connect();
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: {
        blueprint_id: "bp1",
        project_id: "pr1",
        ids: ["op-1"],
        height: 90,
        height_unit: "cm",
        height_quote: "90 cm doors",
      },
    });
    expect(result.isError).toBe(true);
    const said = JSON.stringify(result.content);
    expect(said).toMatch(/no usable scale/i);
    expect(said).toMatch(/scale has to be set in Kamai first/i);
    expect(said).not.toMatch(/\b400\b/);
  });

  it("names set_scale for a scaleless sheet when the query tools are on", async () => {
    const calls: Call[] = [];
    stubPatch(calls, { "op-1": noScale });
    const client = await connect(true);
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["op-1"], height: 90, height_unit: "cm", height_quote: "90 cm doors" },
    });
    expect(JSON.stringify(result.content)).toMatch(/scale printed on the sheet, as the user reads it, can be set with set_scale/);
  });

  it("sends the selection once when the sheet turns out to have no scale", async () => {
    const calls: Call[] = [];
    stubPatch(calls, { "op-1": noScale, "op-2": noScale, "op-3": noScale, "op-4": noScale });
    const client = await connect();
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: {
        blueprint_id: "bp1",
        project_id: "pr1",
        ids: ["op-1", "op-2", "op-3", "op-4", "op-5", "op-6", "op-7", "op-8"],
        height: 90,
        height_unit: "cm",
        height_quote: "90 cm doors",
      },
    });
    expect(result.isError).toBe(true);
    // One call: Kamai refuses the whole selection before writing any of it.
    expect(calls).toHaveLength(1);
  });

  it("reports a mixed batch per id, and never as an overall success", async () => {
    const calls: Call[] = [];
    stubPatch(calls, { "wall-9": wrongClass });
    const client = await connect();
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: {
        blueprint_id: "bp1",
        project_id: "pr1",
        ids: ["op-1", "wall-9"],
        height: 7,
        height_unit: "ft",
        height_quote: QUOTE,
      },
    });
    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.changed).toBe(1);
    const written = structured.written as Array<Record<string, unknown>>;
    const refused = structured.refused as Array<Record<string, unknown>>;
    expect(written.map((row) => row.id)).toEqual(["op-1"]);
    expect(refused.map((row) => row.id)).toEqual(["wall-9"]);
    expect(String(refused[0]!.reason)).toMatch(/not a wall-surface opening piece/i);
    // The id that was turned away is not hiding inside the count.
    expect(written.map((row) => row.id)).not.toContain("wall-9");
  });

  it("refuses a height with no unit, before calling the API", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const client = await connect();
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["op-1"], height: 2.4 },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/height_unit/i);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses a unit with no height", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const client = await connect();
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["op-1"], height_unit: "m" },
    });
    expect(result.isError).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses an ids-only call that would change nothing", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const client = await connect();
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["op-1"] },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/height .*or tag/i);
    expect(fetch).not.toHaveBeenCalled();
  });

  /** An `opening` element's tag is the mark the drawing prints on it, and the
   * server reads a height out of that mark. The tool is the one place a model
   * could overwrite it, so the mark cannot even be spelled as an argument: the
   * tag is door or window and nothing else, refused in the schema, before a
   * request exists. */
  it("refuses to write an opening's printed mark as a tag, before any HTTP call", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const client = await connect();
    for (const mark of ["W01", "D10", "80/210"]) {
      const result = await client.callTool({
        name: "set_opening_height",
        arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["opening-1"], tag: mark },
      });
      expect(result.isError, `tag ${mark} must be refused`).toBe(true);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses a height at or below zero", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const client = await connect();
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: {
        blueprint_id: "bp1",
        project_id: "pr1",
        ids: ["op-1"],
        height: 0,
        height_unit: "m",
        height_quote: "0 m",
      },
    });
    expect(result.isError).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses a selection too large to write one element at a time", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const client = await connect();
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: {
        blueprint_id: "bp1",
        project_id: "pr1",
        ids: Array.from({ length: 201 }, (_, i) => `op-${i}`),
        tag: "door",
      },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/a larger selection goes in several calls/i);
    expect(fetch).not.toHaveBeenCalled();
  });
});

/** Data-integrity phase 1: on a converted sheet the door or window holds the height, in
 * metres, and its wall-surface pieces follow it. The tool takes either id, writes each
 * opening ONCE however many of its pieces were passed, and says both sides follow. */
describe("set_opening_height on a converted sheet", () => {
  afterEach(() => vi.unstubAllGlobals());

  const QUOTE = "the doors are 7 ft tall";
  const height = { height: 7, height_unit: "ft", height_quote: QUOTE };
  type Row = Record<string, unknown>;

  it("writes a door once when it is given both of its pieces", async () => {
    const calls = stubConvertedSheet();
    const client = await connect({ integrityTools: true });
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["p1a", "p1b"], ...height },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(calls.map((c) => c.path)).toEqual(["/v1/blueprints/bp1/features/p1a"]);
    expect(calls[0]!.body).toEqual({ height: { value: 7, unit: "ft", quote: QUOTE } });
    const out = structured<Row>(result);
    expect(out.changed).toBe(1);
    const written = out.written as Row[];
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ opening_id: "d1", resolved_from: "p1a", feature_class: "opening" });
    expect((written[0]!.pieces as Row[]).map((p) => p.id)).toEqual(["p1a", "p1b"]);
    expect(out.covered).toEqual([{ id: "p1b", opening_id: "d1" }]);
    expect(out.refused).toEqual([]);
    expect(String(out.effect)).toMatch(/both sides of the wall/);
    expect(String(out.effect)).toMatch(/in metres/);
  });

  it("takes the door's own id", async () => {
    const calls = stubConvertedSheet();
    const client = await connect({ integrityTools: true });
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["d1"], ...height },
    });
    expect(calls.map((c) => c.path)).toEqual(["/v1/blueprints/bp1/features/d1"]);
    expect((structured<Row>(result).written as Row[])[0]).toMatchObject({ opening_id: "d1", resolved_from: null });
    expect(structured<Row>(result)).not.toHaveProperty("covered");
  });

  it("writes each opening once across a mixed selection, in order", async () => {
    const calls = stubConvertedSheet();
    const client = await connect({ integrityTools: true });
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["p1a", "w2", "p1b", "p2a", "d1", "p3b", "p3a", "p1a"], ...height },
    });
    expect(calls.map((c) => c.path.split("/").pop())).toEqual(["p1a", "w2", "p3b"]);
    const out = structured<Row>(result);
    expect(out.changed).toBe(3);
    expect((out.written as Row[]).map((r) => r.opening_id)).toEqual(["d1", "w2", "d3"]);
    expect(out.covered).toEqual([
      { id: "p1b", opening_id: "d1" },
      { id: "p2a", opening_id: "w2" },
      { id: "d1", opening_id: "d1" },
      { id: "p3a", opening_id: "d3" },
      { id: "p1a", opening_id: "d1" },
    ]);
  });

  it("never has two writes of one sheet in flight on a converted sheet", async () => {
    let inFlight = 0;
    let peak = 0;
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (url: URL, init?: RequestInit) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight -= 1;
      const id = decodeURIComponent(String(url).split("/features/")[1]!.split("?")[0]!);
      sent.push(id);
      const reply = convertedReply(id, JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
    });
    const client = await connect({ integrityTools: true });
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["d1", "w2", "p1b", "d3", "d4", "p3a", "p2a"], ...height },
    });
    expect(structured<Row>(result).changed).toBe(4);
    expect(sent).toEqual(["d1", "w2", "d3", "d4"]);
    expect(peak).toBe(1);
  });

  // Flag off is develop's tool: the selection goes to Kamai's opening-pieces batch route in one
  // call, and what a converted sheet does with a piece is that route's to decide.
  it("sends the selection to the batch route in one call with the flag off", async () => {
    const calls = stubApi({
      "POST /v1/projects/pr1/blueprints/bp1/opening-pieces": {
        body: { applied: true, changed: 1, fields: ["height"], written: [{ id: "p1a", feature_class: "wall_surface_with_opening" }], refused: [] },
      },
    });
    const client = await connect({ integrityTools: false });
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["p1a", "p1b"], ...height },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /v1/projects/pr1/blueprints/bp1/opening-pieces"]);
    expect((calls[0]!.body as Row).ids).toEqual(["p1a", "p1b"]);
    expect(structured<Row>(result).changed).toBe(1);
  });

  it("sends a sill as the user stated it, unconverted", async () => {
    const calls = stubConvertedSheet();
    const client = await connect({ integrityTools: true });
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["w2"], sill: 90, sill_unit: "cm", sill_quote: "a 90 cm sill" },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(calls[0]!.body).toEqual({ sill: { value: 90, unit: "cm", quote: "a 90 cm sill" } });
    const out = structured<Row>(result);
    expect(out.fields).toEqual(["sill"]);
    expect((out.written as Row[])[0]).toMatchObject({ sill_m: 0.9 });
    // phase 1 stores the sill and prices nothing with it
    expect(String(out.effect)).toMatch(/take no account of the sill yet/);
  });

  it("sends height and sill together in one request", async () => {
    const calls = stubConvertedSheet();
    const client = await connect({ integrityTools: true });
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: {
        blueprint_id: "bp1",
        project_id: "pr1",
        ids: ["p2a"],
        height: 120,
        height_unit: "cm",
        height_quote: "windows 120 cm high",
        sill: 90,
        sill_unit: "cm",
        sill_quote: "sill at 90 cm",
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({
      height: { value: 120, unit: "cm", quote: "windows 120 cm high" },
      sill: { value: 90, unit: "cm", quote: "sill at 90 cm" },
    });
    expect(structured<Row>(result).fields).toEqual(["height", "sill"]);
  });

  for (const [label, args, pattern] of [
    ["a sill without its words", { sill: 90, sill_unit: "cm" }, /sill_quote/],
    ["a sill without its unit", { sill: 90, sill_quote: "90 cm sill" }, /sill_unit/],
    ["sill words with no sill", { sill_quote: "90 cm sill", tag: "window" }, /without a sill/],
    ["a negative sill", { sill: -1, sill_unit: "cm", sill_quote: "-1 cm" }, /./],
  ] as const) {
    it(`refuses ${label}, before calling the API`, async () => {
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      const client = await connect({ integrityTools: true });
      const result = await client.callTool({
        name: "set_opening_height",
        arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["w2"], ...args },
      });
      expect(result.isError).toBe(true);
      expect(errorText(result)).toMatch(pattern);
      expect(fetch).not.toHaveBeenCalled();
    });
  }

  it("asks for a height, a sill or a tag when given none", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const client = await connect({ integrityTools: true });
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["w2"] },
    });
    expect(result.isError).toBe(true);
    expect(errorText(result)).toMatch(/height[^.]*sill[^.]*tag/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("drops a sill the schema does not offer with the flag off", async () => {
    const calls = stubConvertedSheet();
    const client = await connect({ integrityTools: false });
    await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["w2"], tag: "window", sill: 90, sill_unit: "cm", sill_quote: "90 cm" },
    });
    expect(calls[0]!.body).toEqual({ ids: ["w2"], tag: "window" });
  });

  // An opening's id on a sheet that is not converted: the API layer turns it away
  // (`legacy_sheet`), and the pieces on the same sheet are still written.
  for (const [label, reply] of [
    ["as an extension member", { status: 409, body: { code: "invalid_request", reason: "legacy_sheet", detail: "x" } }],
    ["as its code", { status: 409, body: { code: "legacy_sheet", detail: "x" } }],
  ] as const) {
    it(`says to write the pieces on a sheet that is not converted (${label})`, async () => {
      const calls = stubConvertedSheet({ d9: reply });
      const client = await connect({ integrityTools: true, queryTools: true });
      const result = await client.callTool({
        name: "set_opening_height",
        arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["d9", "p1a"], ...height },
      });
      expect(calls).toHaveLength(2);
      const out = structured<Row>(result);
      expect((out.written as Row[]).map((r) => r.id)).toEqual(["p1a"]);
      const reason = String((out.refused as Row[])[0]!.reason);
      expect(reason).toMatch(/not converted/);
      expect(reason).toContain("wall_surface_with_opening");
      expect(reason).toContain("find_elements with category opening_pieces");
      expect(reason).not.toMatch(/\b409\b/);
    });
  }

  it("names doors, windows and their pieces when an element is none of them", async () => {
    stubConvertedSheet({
      "wall-9": { status: 409, body: { code: "invalid_request", reason: "wrong_class", detail: "That element is class wall." } },
    });
    const client = await connect({ integrityTools: true });
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["wall-9"], ...height },
    });
    expect(result.isError).toBe(true);
    const said = errorText(result);
    expect(said).toMatch(/not a door or window/);
    expect(said).toContain("wall_surface_with_opening");
    expect(said).not.toMatch(/An opening itself is not one of them/);
  });

  it("says a split wall surface follows its doors and windows", async () => {
    stubConvertedSheet({ f7: { status: 409, body: { code: "invalid_request", reason: "derived", detail: "x" } } });
    const client = await connect({ integrityTools: true });
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["f7", "d1"], ...height },
    });
    const out = structured<Row>(result);
    expect((out.written as Row[]).map((r) => r.opening_id)).toEqual(["d1"]);
    expect(String((out.refused as Row[])[0]!.reason)).toMatch(/follows the doors and windows on it/);
  });

  // A refusal that is about the element, not the body (a sill on a door): the rest of the
  // selection still goes out. The API layer marks it with a `reason`.
  it("keeps going past a per-element refusal that carries a reason", async () => {
    const calls = stubConvertedSheet({
      d1: { status: 422, body: { code: "invalid_request", reason: "door_has_no_sill", detail: "A door has no sill." } },
    });
    const client = await connect({ integrityTools: true });
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["d1", "w2", "d3"], sill: 90, sill_unit: "cm", sill_quote: "sills at 90 cm" },
    });
    // a sill alone: nothing else to send to a door, so no second request
    expect(calls).toHaveLength(3);
    const out = structured<Row>(result);
    expect((out.written as Row[]).map((r) => r.opening_id)).toEqual(["w2"]);
    expect(out.refused).toEqual([
      { id: "d1", reason: "A door has no sill.", code: "door_has_no_sill" },
      { id: "d3", reason: "a door has no sill; sill_m is for windows", code: "sill_on_door" },
    ]);
    expect(out).not.toHaveProperty("partly_written");
  });

  it("still stops at the first refusal of the words themselves", async () => {
    const unwitnessed = { status: 422, body: { code: "invalid_request", detail: "height must be a height the user stated" } };
    const calls = stubConvertedSheet({ d1: unwitnessed, w2: unwitnessed, d3: unwitnessed });
    const client = await connect({ integrityTools: true });
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["d1", "w2", "d3"], ...height },
    });
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("names calculate_wall_surface_area in the effect only when that tool exists", async () => {
    stubConvertedSheet();
    const withQuery = await connect({ integrityTools: true, queryTools: true });
    const on = await withQuery.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["d1"], ...height },
    });
    expect(String(structured<Row>(on).effect)).toContain("calculate_wall_surface_area");
    const without = await connect({ integrityTools: true, queryTools: false });
    const off = await without.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["d1"], ...height },
    });
    expect(String(structured<Row>(off).effect)).not.toContain("calculate_wall_surface_area");
  });

  // ── FIX-SPEC C1: width ─────────────────────────────────────────────────────────────
  it("sends a width in metres and reports the width the sheet now holds", async () => {
    const calls = stubConvertedSheet();
    const client = await connect({ integrityTools: true, queryTools: true });
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["p1a", "p1b", "w2"], width_m: 0.9 },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(calls.map((c) => c.path.split("/").pop())).toEqual(["p1a", "w2"]);
    expect(calls[0]!.body).toEqual({ width_m: 0.9 });
    const out = structured<Row>(result);
    expect(out.fields).toEqual(["width"]);
    expect((out.written as Row[]).map((r) => [r.opening_id, r.width_m])).toEqual([["d1", 0.9], ["w2", 0.9]]);
    expect(String(out.effect)).toMatch(/resized about its centre/);
    expect(String(out.effect)).toContain("calculate_wall_surface_area");
    expect(out).not.toHaveProperty("partly_written");
  });

  it("sends a width with a height in one request", async () => {
    const calls = stubConvertedSheet();
    const client = await connect({ integrityTools: true });
    await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["d1"], ...height, width_m: 1.1 },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({ height: { value: 7, unit: "ft", quote: QUOTE }, width_m: 1.1 });
  });

  for (const width of [0.1, 6.5, 0]) {
    it(`refuses a width of ${width} metres before calling the API`, async () => {
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      const client = await connect({ integrityTools: true });
      const result = await client.callTool({
        name: "set_opening_height",
        arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["d1"], width_m: width, tag: "door" },
      });
      expect(result.isError).toBe(true);
      expect(fetch).not.toHaveBeenCalled();
    });
  }

  it("says no width was stored when the sheet is not converted", async () => {
    vi.stubGlobal("fetch", async (url: URL) => {
      const id = decodeURIComponent(String(url).split("/features/")[1]!.split("?")[0]!);
      return new Response(
        JSON.stringify({ id, tag: "door", height_units: 100, height_m: 2.2, feature_class: "wall_surface_with_opening" }),
        { headers: { "content-type": "application/json" } },
      );
    });
    const client = await connect({ integrityTools: true });
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["op-1"], ...height, width_m: 0.9 },
    });
    const out = structured<Row>(result);
    expect(out.partly_written).toEqual([{ id: "op-1", not_written: ["width"], reason: expect.stringMatching(/not converted/) }]);
  });

  // A width alone on a sheet that is not converted stores nothing, so it
  // is a failed call, never "applied".
  // And each id still gets its own reason (a wall is a wrong class).
  it("fails a width-only call on a sheet that is not converted, each id with its own reason", async () => {
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (url: URL) => {
      const id = decodeURIComponent(String(url).split("/features/")[1]!.split("?")[0]!);
      sent.push(id);
      if (id === "wall-9") {
        return new Response(JSON.stringify({ code: "invalid_request", reason: "wrong_class", detail: "class wall" }), {
          status: 409,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({ id, tag: "door", height_units: null, height_m: null, feature_class: "wall_surface_with_opening" }),
        { headers: { "content-type": "application/json" } },
      );
    });
    const client = await connect({ integrityTools: true });
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["op-1", "op-2", "wall-9"], width_m: 0.9 },
    });
    expect(result.isError).toBe(true);
    const said = errorText(result);
    expect(said).toMatch(/^Nothing was written\. /);
    expect(said).toMatch(/op-1: [^]*not converted/);
    expect(said).toMatch(/wall-9: That element is not a door or window/);
    expect(sent.sort()).toEqual(["op-1", "op-2", "wall-9"]);
  });

  // ── FIX-SPEC C3: 422 {code, message} ──────────────────────────────────────────────
  for (const [label, status, body] of [
    ["bare", 422, { code: "width_out_of_range", message: "A door or window is between 0.2 and 6 metres wide." }],
    ["wrapped by FastAPI", 422, { detail: { code: "width_out_of_range", message: "A door or window is between 0.2 and 6 metres wide." } }],
    ["sent as a 400", 400, { code: "width_out_of_range", message: "A door or window is between 0.2 and 6 metres wide." }],
  ] as const) {
    it(`reads a {code, message} refusal as that element's (${label})`, async () => {
      const calls = stubConvertedSheet({ d1: { status, body } });
      const client = await connect({ integrityTools: true });
      const result = await client.callTool({
        name: "set_opening_height",
        arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["d1", "w2"], width_m: 2 },
      });
      expect(result.isError, errorText(result)).toBeFalsy();
      expect(calls).toHaveLength(2);
      const out = structured<Row>(result);
      expect((out.written as Row[]).map((r) => r.opening_id)).toEqual(["w2"]);
      expect(out.refused).toEqual([
        { id: "d1", reason: "A door or window is between 0.2 and 6 metres wide.", code: "width_out_of_range" },
      ]);
    });
  }

  it("puts a plain sentence on a 422 code that came without a message", async () => {
    stubConvertedSheet({ d1: { status: 422, body: { detail: { code: "width_out_of_range" } } } });
    const client = await connect({ integrityTools: true });
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["d1", "w2"], width_m: 2 },
    });
    const refused = structured<Row>(result).refused as Row[];
    expect(refused[0]).toMatchObject({ id: "d1", code: "width_out_of_range" });
    expect(String(refused[0]!.reason)).toMatch(/not one a door or window can have/);
  });

  for (const [queryTools, pattern] of [
    [false, /no usable scale[^.]*width/],
    [true, /set_scale/],
  ] as const) {
    it(`stops at a sheet with no scale, said as no_scale (query tools ${queryTools ? "on" : "off"})`, async () => {
      const noScale = { status: 422, body: { detail: { code: "no_scale" } } };
      const calls = stubConvertedSheet({ d1: noScale, w2: noScale, d3: noScale });
      const client = await connect({ integrityTools: true, queryTools });
      const result = await client.callTool({
        name: "set_opening_height",
        arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["d1", "w2", "d3"], width_m: 1 },
      });
      expect(result.isError).toBe(true);
      expect(calls).toHaveLength(1);
      expect(errorText(result)).toMatch(pattern);
      expect(errorText(result)).not.toMatch(/\b422\b|no_scale/);
    });
  }

  it("still reads an older API layer's 409 {error} as the sheet not being converted", async () => {
    stubConvertedSheet({ d9: { status: 409, body: { detail: { error: "legacy_sheet", message: "not converted" } } } });
    const client = await connect({ integrityTools: true, queryTools: true });
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["d9", "w2"], ...height },
    });
    const out = structured<Row>(result);
    expect((out.written as Row[]).map((r) => r.opening_id)).toEqual(["w2"]);
    expect(String((out.refused as Row[])[0]!.reason)).toContain("find_elements with category opening_pieces");
  });

  // ── REVIEW P3: a sill on a mixed selection of doors and windows ───────────────────
  it("still writes a door's height when its sill is refused, and says the sill was not stored", async () => {
    const calls = stubConvertedSheet();
    const client = await connect({ integrityTools: true });
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: {
        blueprint_id: "bp1",
        project_id: "pr1",
        ids: ["d1", "w2"],
        ...height,
        sill: 90,
        sill_unit: "cm",
        sill_quote: "sills at 90 cm",
      },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(calls.map((c) => [c.path.split("/").pop(), Object.keys(c.body as Row).sort().join(",")])).toEqual([
      ["d1", "height,sill"],
      ["d1", "height"],
      ["w2", "height,sill"],
    ]);
    const out = structured<Row>(result);
    expect((out.written as Row[]).map((r) => r.opening_id)).toEqual(["d1", "w2"]);
    expect(out.refused).toEqual([]);
    expect(out.partly_written).toEqual([{ id: "d1", not_written: ["sill"], reason: "a door has no sill; sill_m is for windows" }]);
  });

  it("drops the sill alone when the door's refusal is a {code, message}", async () => {
    const calls = stubConvertedSheet({
      d1: (call) =>
        (call.body as Row).sill
          ? { status: 422, body: { detail: { code: "sill_on_door", message: "A door has no sill." } } }
          : convertedReply("d1", call.body as Row),
    });
    const client = await connect({ integrityTools: true });
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["d1"], ...height, sill: 90, sill_unit: "cm", sill_quote: "90 cm" },
    });
    expect(calls).toHaveLength(2);
    expect(structured<Row>(result).partly_written).toEqual([{ id: "d1", not_written: ["sill"], reason: "A door has no sill." }]);
  });

  it("keeps the old fan-out, four at a time, on a sheet that is not converted", async () => {
    let inFlight = 0;
    let peak = 0;
    vi.stubGlobal("fetch", async (url: URL) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      const id = decodeURIComponent(String(url).split("/features/")[1]!.split("?")[0]!);
      return new Response(
        JSON.stringify({ id, tag: "door", height_units: null, height_m: null, feature_class: "wall_surface_with_opening" }),
        { headers: { "content-type": "application/json" } },
      );
    });
    const client = await connect({ integrityTools: true });
    const result = await client.callTool({
      name: "set_opening_height",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: Array.from({ length: 12 }, (_, i) => `op-${i}`), tag: "door" },
    });
    const out = structured<Row>(result);
    expect(out.changed).toBe(12);
    expect(out).not.toHaveProperty("covered");
    expect(out).not.toHaveProperty("effect");
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
  });
});
