import { afterEach, describe, expect, it, vi } from "vitest";

import contract from "./query/__fixtures__/aggregate-general-scope.json" with { type: "json" };
import failed from "./query/__fixtures__/aggregate-room-general-error.json" with { type: "json" };
import filteredEmpty from "./query/__fixtures__/aggregate-room-general-filtered-empty.json" with { type: "json" };
import general from "./query/__fixtures__/aggregate-room-general.json" with { type: "json" };
import selectGeneral from "./query/__fixtures__/select-room-general.json" with { type: "json" };
import tableGeneral from "./query/__fixtures__/table-room-general.json" with { type: "json" };
import { aggregateResultSchema, roomScopeSchema } from "./query/contract.ts";
import { countElementsOutput, countElementsOutputIntegrity, findElementsOutput } from "./query/outputs.ts";
import { connect, errorText, stubApi, structured, type ApiReply } from "./testing/harness.ts";

// Room-scope/7: a room query that sends `room_scope_general: true` also leaves out
// general sheets (cover, title, code, index, key plans). count and find send it; these pin that
// an API layer before /7 is asked again without it, and that the answer passes through: the reason `general_sheet` beside `finish_redraw`, its note,
// `rules`, `general_skip` (filtered_empty, error) and `rg` tokens. The fixtures are the API layer's
// own MCP answers (projects with both rules on, and an error one with the general rule raising),
// and its contract sample.

afterEach(() => vi.unstubAllGlobals());

const clone = <T>(value: T): T => structuredClone(value);
const G = general.project_id;
const K = filteredEmpty.project_id;

async function call(name: string, args: Record<string, unknown>, routes: Record<string, ApiReply>, integrityTools = false) {
  const calls = stubApi(routes);
  const client = await connect({ queryTools: true, integrityTools });
  await client.listTools();
  const result = await client.callTool({ name, arguments: args });
  return { result, calls };
}

const noteKeys = (scope: { notes?: Array<{ key: string }> }) => (scope.notes ?? []).map((n) => n.key);

// What a room-scope/6 the API layer answers the general opt-in: it names only that field.
const REFUSED = { status: 422, body: { code: "invalid_request", detail: "room_scope_general: Extra inputs are not permitted" } };

describe("room scope general sheets (room-scope/7)", () => {
  it("sends room_scope_general on count and find, never on wall surface", async () => {
    let { calls } = await call("count_elements", { project_id: G, category: "rooms" }, {
      [`POST /v1/projects/${G}/query/aggregate`]: { body: clone(general) },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({ category: "rooms", room_scope: "auto", room_scope_openings: true, room_scope_redraws: true, room_scope_general: true });
    ({ calls } = await call("find_elements", { project_id: G, category: "rooms" }, {
      [`POST /v1/projects/${G}/query/select`]: { body: clone(selectGeneral) },
    }));
    expect((calls[0]!.body as Record<string, unknown>).room_scope_general).toBe(true);
    ({ calls } = await call("calculate_wall_surface_area", { project_id: G, selection: selectGeneral.selection }, {
      [`POST /v1/projects/${G}/query/wall-surface-area`]: { body: { project_id: G, rooms: [], total: { rooms_measured: 0 }, notes: [] } },
    }));
    expect(calls[0]!.body).not.toHaveProperty("room_scope_general");
  });

  it("asks a room-scope/6 the API layer again without the general opt-in only, count and find", async () => {
    const six = clone(general);
    let { result, calls } = await call("count_elements", { project_id: G, category: "rooms" }, {
      [`POST /v1/projects/${G}/query/aggregate`]: (c) => ((c.body as Record<string, unknown>).room_scope_general ? REFUSED : { body: six }),
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(calls.map((c) => c.body)).toEqual([
      { category: "rooms", room_scope: "auto", room_scope_openings: true, room_scope_redraws: true, room_scope_general: true },
      { category: "rooms", room_scope: "auto", room_scope_openings: true, room_scope_redraws: true },
    ]);
    ({ result, calls } = await call("find_elements", { project_id: G, category: "rooms" }, {
      [`POST /v1/projects/${G}/query/select`]: (c) => ((c.body as Record<string, unknown>).room_scope_general ? REFUSED : { body: clone(selectGeneral) }),
    }));
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(calls.map((c) => (c.body as Record<string, unknown>).room_scope_general)).toEqual([true, undefined]);
    expect(calls.map((c) => (c.body as Record<string, unknown>).room_scope_redraws)).toEqual([true, true]);
  });

  it("decodes rules and general_skip internally and keeps them out of the advertised room_scope", async () => {
    const client = await connect({ queryTools: true });
    const { tools } = await client.listTools();
    for (const name of ["count_elements", "find_elements"]) {
      const scope = JSON.stringify((tools.find((t) => t.name === name)!.outputSchema as { properties: Record<string, unknown> }).properties.room_scope);
      expect(scope, name).not.toMatch(/"rules"|"general_skip"|general_sheet/);
    }
    expect(roomScopeSchema.parse(general.room_scope).rules).toEqual(["discipline", "general", "redraws"]);
    expect(roomScopeSchema.parse(failed.room_scope).general_skip).toBe("error");
    expect(aggregateResultSchema.parse(filteredEmpty).room_scope?.general_skip).toBe("filtered_empty");
    expect(() => aggregateResultSchema.parse({ ...clone(general), room_scope: { ...general.room_scope, rules: "general" } })).toThrow();
  });

  it("passes a count that left out a title sheet and a finish plan through as the API layer gave it", async () => {
    for (const integrityTools of [false, true]) {
      const { result, calls } = await call("count_elements", { project_id: G, category: "rooms" }, {
        [`POST /v1/projects/${G}/query/aggregate`]: { body: clone(general) },
      }, integrityTools);
      expect(result.isError, errorText(result)).toBeFalsy();
      expect(calls).toHaveLength(1);
      const out = structured<Record<string, any>>(result);
      expect(out.total.count).toBe(3);
      expect(out.room_scope).toEqual(general.room_scope);
      expect(out.room_scope).toMatchObject({ rule_version: "room-scope/7", narrowed: true, kind: "rooms", rules: ["discipline", "general", "redraws"] });
      expect(out.room_scope).not.toHaveProperty("general_skip");
      expect(out.room_scope.left_out_sheets).toEqual({ general_sheet: ["bpGS_t1"], finish_redraw: ["bpGS_f1"] });
      expect(noteKeys(out.room_scope)).toEqual(["architect_only", "general_sheet", "redraw_plan"]);
      expect(Object.keys(out.room_scope.notes[1].text).sort()).toEqual(["en", "fr", "he"]);
      expect(out.notes).toEqual(general.notes);
      expect(out.notes[1]).toMatch(/^General sheets .* were left out, .*: TITLE SHEET/);
      const kept = (integrityTools ? countElementsOutputIntegrity : countElementsOutput).parse(out).room_scope!;
      expect(kept.left_out_sheets).toEqual(out.room_scope.left_out_sheets);
      expect(kept.notes).toEqual(out.room_scope.notes);
    }
  });

  it("passes the filtered count the API layer re-ran with the general sheets in", async () => {
    const { result, calls } = await call("count_elements", { project_id: K, category: "rooms", name_contains: "bath" }, {
      [`POST /v1/projects/${K}/query/aggregate`]: { body: clone(filteredEmpty) },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(calls).toHaveLength(1);
    const out = structured<Record<string, any>>(result);
    expect(out.total.count).toBe(1);
    expect(out.room_scope).toEqual(filteredEmpty.room_scope);
    expect(out.room_scope).toMatchObject({ rules: ["discipline"], general_skip: "filtered_empty" });
    expect(out.room_scope).not.toHaveProperty("left_out_sheets");
  });

  it("passes general_skip error, the general sheets counted after all", async () => {
    const { result, calls } = await call("count_elements", { project_id: G, category: "rooms" }, {
      [`POST /v1/projects/${G}/query/aggregate`]: { body: clone(failed) },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(calls).toHaveLength(1);
    const out = structured<Record<string, any>>(result);
    expect(out.total.count).toBe(7);
    expect(out.room_scope).toEqual(failed.room_scope);
    expect(out.room_scope).toMatchObject({ rules: ["discipline", "redraws"], general_skip: "error" });
    expect(out.room_scope.left_out_sheets).toEqual({ finish_redraw: ["bpGS_f1"] });
    expect(countElementsOutput.parse(out).room_scope!.left_out_sheets).toEqual({ finish_redraw: ["bpGS_f1"] });
  });

  it("passes the API layer's contract sample through", async () => {
    const P = contract.project_id;
    const { result } = await call("count_elements", { project_id: P, category: "rooms" }, {
      [`POST /v1/projects/${P}/query/aggregate`]: { body: clone(contract) },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    const out = structured<Record<string, any>>(result);
    expect(out.room_scope).toEqual(contract.room_scope);
    expect(out.room_scope).toMatchObject({ rule_version: "room-scope/7", rules: ["discipline", "general"] });
    expect(noteKeys(out.room_scope)).toEqual(["architect_only", "general_sheet"]);
    expect(() => countElementsOutput.parse(out)).not.toThrow();
  });

  it("passes a room list under room-scope/7 through, asked once", async () => {
    const { result, calls } = await call("find_elements", { project_id: G, category: "rooms" }, {
      [`POST /v1/projects/${G}/query/select`]: { body: clone(selectGeneral) },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(calls).toHaveLength(1);
    const out = structured<Record<string, any>>(result);
    expect(out.room_scope).toEqual(selectGeneral.room_scope);
    expect(findElementsOutput.parse(out).room_scope!.left_out_sheets).toEqual({ general_sheet: ["bpGS_t1"], finish_redraw: ["bpGS_f1"] });
  });

  it("builds the count's table from its selection, which carries the rule (rg)", async () => {
    const { result, calls } = await call("render_table", { project_id: G, title: "Rooms", language: "en", from_result: general.selection }, {
      [`POST /v1/projects/${G}/query/table`]: { body: clone(tableGeneral) },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    expect((calls[0]!.body as Record<string, unknown>).selection).toBe(general.selection);
    const out = structured<{ rows: Array<{ cells: Record<string, unknown>; kind?: string }> }>(result);
    expect(out.rows.filter((r) => r.kind !== "note").map((r) => r.cells.count)).toEqual([3]);
  });
});
