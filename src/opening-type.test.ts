import { afterEach, describe, expect, it, vi } from "vitest";

import { stubConvertedSheet } from "./testing/converted-sheet.ts";
import { connect, errorText, stubApi, structured } from "./testing/harness.ts";

/** set_opening_type (data-integrity phase 1, behind KAMAI_INTEGRITY_TOOLS): what a door or
 * window IS, written once on the opening; the pieces on both sides of the wall follow. It
 * shares set_opening_height's route and fan-out, so the tests here are the type's own
 * rules, plus the seams with that fan-out. */
describe("set_opening_type", () => {
  afterEach(() => vi.unstubAllGlobals());
  type Row = Record<string, unknown>;

  it("does not exist with the flag off", async () => {
    const client = await connect({ integrityTools: false });
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain("set_opening_type");
    // SDK v2 answers an unknown tool with a JSON-RPC error (-32602), where 1.30 returned an isError result
    await expect(client.callTool({
      name: "set_opening_type",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["d1"], type: "window" },
    })).rejects.toThrow(/Tool set_opening_type not found/);
  });

  it("sends the type, and nothing else, once per opening", async () => {
    const calls = stubConvertedSheet();
    const client = await connect({ integrityTools: true });
    const result = await client.callTool({
      name: "set_opening_type",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["p1a", "p1b"], type: "window" },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "PATCH", path: "/v1/blueprints/bp1/features/p1a", query: { project_id: "pr1" } });
    expect(calls[0]!.body).toEqual({ type: "window" });
    const out = structured<Row>(result);
    expect(out.fields).toEqual(["type"]);
    expect(out.changed).toBe(1);
    expect((out.written as Row[])[0]).toMatchObject({ opening_id: "d1", type: "window", type_source: "user", tag: "window" });
    expect(out.covered).toEqual([{ id: "p1b", opening_id: "d1" }]);
    expect(String(out.effect)).toMatch(/both sides of the wall/);
  });

  it("passes an exact type through as given", async () => {
    const calls = stubConvertedSheet();
    const client = await connect({ integrityTools: true });
    const result = await client.callTool({
      name: "set_opening_type",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["d1"], type: "sliding door" },
    });
    expect(calls[0]!.body).toEqual({ type: "sliding door" });
    expect((structured<Row>(result).written as Row[])[0]).toMatchObject({ type: "sliding door" });
  });

  // A mark from the drawing, a size, a class name: none is a type, and none reaches the wire.
  it("refuses anything that is not one of the types, before any HTTP call", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const client = await connect({ integrityTools: true });
    for (const type of ["D12", "80/210", "opening", "wall_surface_with_opening", "Door", "", "unknown"]) {
      const result = await client.callTool({
        name: "set_opening_type",
        arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["d1"], type },
      });
      expect(result.isError, `type ${JSON.stringify(type)} must be refused`).toBe(true);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses a call with no type, or no ids", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const client = await connect({ integrityTools: true });
    for (const args of [{ ids: ["d1"] }, { ids: [], type: "door" }]) {
      const result = await client.callTool({
        name: "set_opening_type",
        arguments: { blueprint_id: "bp1", project_id: "pr1", ...args },
      });
      expect(result.isError).toBe(true);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses a selection too large to write one opening at a time", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const client = await connect({ integrityTools: true });
    const result = await client.callTool({
      name: "set_opening_type",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: Array.from({ length: 201 }, (_, i) => `x${i}`), type: "door" },
    });
    expect(result.isError).toBe(true);
    expect(errorText(result)).toMatch(/a larger selection goes in several calls/i);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("says a sheet that is not converted has no type on its doors, and what to do", async () => {
    stubConvertedSheet({ d9: { status: 409, body: { code: "invalid_request", reason: "legacy_sheet", detail: "x" } } });
    const client = await connect({ integrityTools: true });
    const result = await client.callTool({
      name: "set_opening_type",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["d9"], type: "window" },
    });
    expect(result.isError).toBe(true);
    const said = errorText(result);
    expect(said).toMatch(/not converted/);
    expect(said).toContain("set_opening_height");
    expect(said).toMatch(/tag/);
    expect(said).not.toMatch(/\b409\b/);
  });

  it("explains an element that is not a door, a window or one of their pieces", async () => {
    stubConvertedSheet({ "room-1": { status: 409, body: { code: "invalid_request", detail: "That element is class room." } } });
    const client = await connect({ integrityTools: true, queryTools: true });
    const result = await client.callTool({
      name: "set_opening_type",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["room-1"], type: "door" },
    });
    expect(result.isError).toBe(true);
    const said = errorText(result);
    expect(said).toMatch(/not a door or window/);
    expect(said).toContain("find_elements with category doors, windows or opening_pieces");
  });

  it("reads a bare 404 as a missing route and stops", async () => {
    const calls = stubApi({});
    const client = await connect({ integrityTools: true });
    const result = await client.callTool({
      name: "set_opening_type",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["d1", "w2", "d3"], type: "door" },
    });
    expect(result.isError).toBe(true);
    expect(errorText(result)).toMatch(/not available on the server yet/);
    expect(calls).toHaveLength(1);
  });

  it("reports a mixed batch per id", async () => {
    stubConvertedSheet();
    const client = await connect({ integrityTools: true });
    const result = await client.callTool({
      name: "set_opening_type",
      arguments: { blueprint_id: "bp1", project_id: "pr1", ids: ["gone", "w2"], type: "door" },
    });
    expect(result.isError).toBeFalsy();
    const out = structured<Row>(result);
    expect((out.written as Row[]).map((r) => r.opening_id)).toEqual(["w2"]);
    expect((out.refused as Row[]).map((r) => r.id)).toEqual(["gone"]);
  });

  it("looks the project up when it is not given", async () => {
    const calls = stubApi({
      "GET /v1/blueprints/bp1": { body: { project_id: "pr7", project_name: "Tower", blueprint_id: "bp1" } },
      "PATCH /v1/blueprints/bp1/features/*": { body: { id: "d1", feature_class: "opening", opening_id: "d1", type: "window", pieces: [] } },
    });
    const client = await connect({ integrityTools: true });
    await client.callTool({ name: "set_opening_type", arguments: { blueprint_id: "bp1", ids: ["d1"], type: "window" } });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /v1/blueprints/bp1", "PATCH /v1/blueprints/bp1/features/d1"]);
    expect(calls[1]!.query).toEqual({ project_id: "pr7" });
  });
});
