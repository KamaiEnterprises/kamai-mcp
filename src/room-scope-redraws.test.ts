import { afterEach, describe, expect, it, vi } from "vitest";

import filtered from "./query/__fixtures__/aggregate-room-redraw-filtered.json" with { type: "json" };
import redraw from "./query/__fixtures__/aggregate-room-redraw.json" with { type: "json" };
import superseded from "./query/__fixtures__/aggregate-room-superseded.json" with { type: "json" };
import selectRedraw from "./query/__fixtures__/select-room-redraw.json" with { type: "json" };
import tableRedraw from "./query/__fixtures__/table-room-redraw.json" with { type: "json" };
import wallRedraw from "./query/__fixtures__/wall-surface-room-redraw.json" with { type: "json" };
import { countElementsOutput, countElementsOutputIntegrity, findElementsOutput } from "./query/outputs.ts";
import aggregate from "./query/__fixtures__/aggregate.json" with { type: "json" };
import { connect, errorText, stubApi, structured, type ApiReply } from "./testing/harness.ts";

// Room-scope/6: a room query that sends `room_scope_redraws: true` also leaves out
// the sheets that redraw a floor it counts. count and find send it; these pin that the answer
// passes through: the reasons `<class>_redraw` / `superseded`, the notes `redraw_plan` /
// `superseded_sheet`, `redraw_skip`, and a narrowing with `left_out: []`.
// The fixtures are the API layer's own MCP answers (a project plus a re-issued sheet).

afterEach(() => vi.unstubAllGlobals());

const clone = <T>(value: T): T => structuredClone(value);
const R = redraw.project_id;
const S = superseded.project_id;

// listTools first, so the client checks structuredContent against the advertised outputSchema.
async function call(name: string, args: Record<string, unknown>, routes: Record<string, ApiReply>, integrityTools = false) {
  const calls = stubApi(routes);
  const client = await connect({ queryTools: true, integrityTools });
  await client.listTools();
  const result = await client.callTool({ name, arguments: args });
  return { result, calls };
}

const noteKeys = (scope: { notes?: Array<{ key: string }> }) => (scope.notes ?? []).map((n) => n.key);

// What an API layer before room-scope/6 answers the opt-ins (its query filter forbids unknown fields): it names both.
const REFUSED = {
  status: 422,
  body: { code: "invalid_request", detail: "room_scope_redraws: Extra inputs are not permitted; room_scope_general: Extra inputs are not permitted" },
};

describe("room scope redraws (room-scope/6)", () => {
  it("sends room_scope_redraws on count and find, never on wall surface", async () => {
    let { calls } = await call("count_elements", { project_id: R, category: "rooms" }, {
      [`POST /v1/projects/${R}/query/aggregate`]: { body: clone(redraw) },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({ category: "rooms", room_scope: "auto", room_scope_openings: true, room_scope_redraws: true, room_scope_general: true });
    ({ calls } = await call("find_elements", { project_id: R, category: "rooms" }, {
      [`POST /v1/projects/${R}/query/select`]: { body: clone(selectRedraw) },
    }));
    expect((calls[0]!.body as Record<string, unknown>).room_scope_redraws).toBe(true);
    ({ calls } = await call("calculate_wall_surface_area", { project_id: R, selection: selectRedraw.selection }, {
      [`POST /v1/projects/${R}/query/wall-surface-area`]: { body: clone(wallRedraw) },
    }));
    expect(calls[0]!.body).not.toHaveProperty("room_scope_redraws");
  });

  it("asks an API layer that refuses the field again without it, count and find", async () => {
    const plain = clone(aggregate);
    let { result, calls } = await call("count_elements", { project_id: R, category: "rooms" }, {
      [`POST /v1/projects/${R}/query/aggregate`]: (c) => ((c.body as Record<string, unknown>).room_scope_redraws ? REFUSED : { body: plain }),
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(calls.map((c) => c.body)).toEqual([
      { category: "rooms", room_scope: "auto", room_scope_openings: true, room_scope_redraws: true, room_scope_general: true },
      { category: "rooms", room_scope: "auto", room_scope_openings: true },
    ]);
    expect(structured<Record<string, any>>(result).total).toEqual(plain.total);
    ({ result, calls } = await call("find_elements", { project_id: R, category: "rooms" }, {
      [`POST /v1/projects/${R}/query/select`]: (c) => ((c.body as Record<string, unknown>).room_scope_redraws ? REFUSED : { body: clone(selectRedraw) }),
    }));
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(calls.map((c) => (c.body as Record<string, unknown>).room_scope_redraws)).toEqual([true, undefined]);
  });

  it("does not retry any other refusal", async () => {
    const { result, calls } = await call("count_elements", { project_id: R, category: "rooms" }, {
      [`POST /v1/projects/${R}/query/aggregate`]: { status: 422, body: { code: "invalid_request", detail: "where: unknown field" } },
    });
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("passes a count that left out a finish plan through as the API layer gave it", async () => {
    for (const integrityTools of [false, true]) {
      const { result, calls } = await call("count_elements", { project_id: R, category: "rooms" }, {
        [`POST /v1/projects/${R}/query/aggregate`]: { body: clone(redraw) },
      }, integrityTools);
      expect(result.isError, errorText(result)).toBeFalsy();
      expect(calls).toHaveLength(1);
      const out = structured<Record<string, any>>(result);
      expect(out.total.count).toBe(5);
      expect(out.room_scope).toEqual(redraw.room_scope);
      expect(out.room_scope.left_out_sheets).toEqual({ finish_redraw: ["bpRD_f1"] });
      expect(noteKeys(out.room_scope)).toEqual(["architect_only", "redraw_plan"]);
      expect(out.notes).toEqual(redraw.notes);
      expect(out.notes[1]).toMatch(/^Plans that draw a level again .* were left out: LEVEL 1 FINISH PLAN\.$/);
      const kept = (integrityTools ? countElementsOutputIntegrity : countElementsOutput).parse(out).room_scope!;
      expect(kept.left_out_sheets).toEqual(out.room_scope.left_out_sheets);
      expect(kept.notes).toEqual(out.room_scope.notes);
    }
  });

  it("passes a narrowing by redraws alone (left_out empty) and a superseded sheet with replaced_by", async () => {
    const { result } = await call("count_elements", { project_id: S, category: "rooms" }, {
      [`POST /v1/projects/${S}/query/aggregate`]: { body: clone(superseded) },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    const out = structured<Record<string, any>>(result);
    expect(out.room_scope).toEqual(superseded.room_scope);
    expect(out.room_scope).toMatchObject({ rule_version: "room-scope/6", narrowed: true, reason: null, kind: "rooms", left_out: [] });
    expect(out.room_scope.left_out_sheets).toEqual({ finish_redraw: ["bpSS_f1"], superseded: ["bpSS_o1"] });
    expect(noteKeys(out.room_scope)).toEqual(["redraw_plan", "superseded_sheet"]);
    expect(out.room_scope.notes[1].params).toEqual({ superseded_sheet: ["bpSS_o1"], replaced_by: ["bpSS_n1"] });
    expect(out.notes).toHaveLength(2);
    expect(countElementsOutput.parse(out).room_scope!.notes![1]!.params).toEqual({ superseded_sheet: ["bpSS_o1"], replaced_by: ["bpSS_n1"] });
  });

  it("passes redraw_skip through on a filtered room count", async () => {
    const { result } = await call("count_elements", { project_id: R, category: "rooms", name_contains: "Room" }, {
      [`POST /v1/projects/${R}/query/aggregate`]: { body: clone(filtered) },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    const out = structured<Record<string, any>>(result);
    expect(out.room_scope).toEqual(filtered.room_scope);
    expect(out.room_scope.redraw_skip).toBe("filtered_query");
    expect(out.room_scope).not.toHaveProperty("left_out_sheets");
  });

  it("passes a room list under room-scope/6 through, asked once", async () => {
    const { result, calls } = await call("find_elements", { project_id: R, category: "rooms" }, {
      [`POST /v1/projects/${R}/query/select`]: { body: clone(selectRedraw) },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(calls).toHaveLength(1);
    const out = structured<Record<string, any>>(result);
    expect(out.room_scope).toEqual(selectRedraw.room_scope);
    expect(out.selection).toBe(selectRedraw.selection);
    expect(findElementsOutput.parse(out).room_scope!.left_out_sheets).toEqual({ finish_redraw: ["bpRD_f1"] });
  });

  it("builds the count's table from its selection, which carries the rule", async () => {
    const { result, calls } = await call("render_table", { project_id: R, title: "Rooms", language: "en", from_result: redraw.selection }, {
      [`POST /v1/projects/${R}/query/table`]: { body: clone(tableRedraw) },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    expect((calls[0]!.body as Record<string, unknown>).selection).toBe(redraw.selection);
    const out = structured<{ rows: Array<{ cells: Record<string, unknown>; kind?: string }> }>(result);
    expect(out.rows.filter((r) => r.kind !== "note").map((r) => r.cells.count)).toEqual([5]);
  });

  it("measures the rooms of the room list's selection", async () => {
    const { result } = await call("calculate_wall_surface_area", { project_id: R, selection: selectRedraw.selection, room_height: 3, room_height_unit: "m", room_height_quote: "rooms are 3 m high" }, {
      [`POST /v1/projects/${R}/query/wall-surface-area`]: { body: clone(wallRedraw) },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(structured<Record<string, any>>(result).total.rooms_measured).toBe(5);
  });
});
