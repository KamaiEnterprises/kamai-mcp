import { afterEach, describe, expect, it, vi } from "vitest";

import aggregateText from "./query/__fixtures__/aggregate-text.json" with { type: "json" };
import aggregate from "./query/__fixtures__/aggregate.json" with { type: "json" };
import aggregateRoomScope from "./query/__fixtures__/aggregate-room-scope.json" with { type: "json" };
import aggregateOpeningScope from "./query/__fixtures__/aggregate-opening-scope.json" with { type: "json" };
import aggregateSubclassScope from "./query/__fixtures__/aggregate-subclass-scope.json" with { type: "json" };
import aggregateSumNote from "./query/__fixtures__/aggregate-sum-note.json" with { type: "json" };
import aggregateWallScope from "./query/__fixtures__/aggregate-wall-scope.json" with { type: "json" };
import aggregateWallsAsCenterlines from "./query/__fixtures__/aggregate-walls-as-centerlines.json" with { type: "json" };
import scale from "./query/__fixtures__/scale.json" with { type: "json" };
import select from "./query/__fixtures__/select.json" with { type: "json" };
import wall from "./query/__fixtures__/wall-surface-area.json" with { type: "json" };
import { RESULT_BUDGET, capIds, compact, fitResult, resultCost } from "./query/budget.ts";
import { repairWhere } from "./query/filters.ts";
import { countElementsOutput } from "./query/outputs.ts";
import { connect, errorText, stubApi, structured, type ApiReply } from "./testing/harness.ts";

// The query tools against the API contract. Fixtures under query/__fixtures__ are
// samples captured from the real routes on a synthetic "Eval Tower" project; fetch is
// the only stub.

afterEach(() => vi.unstubAllGlobals());

const clone = <T>(value: T): T => structuredClone(value);
const P = "proj-eval";

async function callTool(name: string, args: Record<string, unknown>, routes: Record<string, ApiReply>, integrityTools = false) {
  const calls = stubApi(routes);
  const client = await connect({ queryTools: true, integrityTools });
  const result = await client.callTool({ name, arguments: args });
  return { result, calls };
}

const call = (name: string, args: Record<string, unknown>, routes: Record<string, ApiReply>) => callTool(name, args, routes);

describe("request shape", () => {
  it("count_elements POSTs the filter to /query/aggregate", async () => {
    const { result, calls } = await call(
      "count_elements",
      { project_id: P, category: "doors", group_by: ["folder", "sub_class", "tag"], ids_per_group: 10, blueprint_ids: ["bp-a"] },
      { [`POST /v1/projects/${P}/query/aggregate`]: { body: clone(aggregate) } },
    );
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(calls).toEqual([
      {
        method: "POST",
        path: `/v1/projects/${P}/query/aggregate`,
        query: {},
        body: { category: "doors", room_scope: "auto", room_scope_openings: true, room_scope_redraws: true, room_scope_general: true, blueprint_ids: ["bp-a"], group_by: ["folder", "sub_class", "tag"], ids_per_group: 10 },
      },
    ]);
  });

  it("find_elements POSTs order, limit and offset to /query/select", async () => {
    const { calls } = await call(
      "find_elements",
      { project_id: P, category: "rooms", name_contains: "kitchen", order_by: [{ field: "area_m2", dir: "desc" }], limit: 20, offset: 40 },
      { [`POST /v1/projects/${P}/query/select`]: { body: clone(select) } },
    );
    expect(calls[0]).toEqual({
      method: "POST",
      path: `/v1/projects/${P}/query/select`,
      query: {},
      body: { category: "rooms", name_contains: "kitchen", room_scope: "auto", room_scope_openings: true, room_scope_redraws: true, room_scope_general: true, order_by: [{ field: "area_m2", dir: "desc" }], limit: 20, offset: 40 },
    });
  });

  it("sends `class` by its own name and every named filter as given", async () => {
    const { calls } = await call(
      "find_elements",
      {
        project_id: P,
        class: ["opening"],
        sub_class: ["single swing door"],
        tag: ["D1"],
        in_folder: "Doors",
        handing: ["LH"],
        related_to: ["s3f9a2c:room-kitchen"],
      },
      { [`POST /v1/projects/${P}/query/select`]: { body: clone(select) } },
    );
    expect(calls[0]!.body).toEqual({
      class: ["opening"],
      sub_class: ["single swing door"],
      tag: ["D1"],
      in_folder: "Doors",
      handing: ["LH"],
      related_to: ["s3f9a2c:room-kitchen"],
      room_scope: "auto", room_scope_openings: true, room_scope_redraws: true, room_scope_general: true,
    });
  });

  it("looks the project up from the first blueprint when only blueprint_ids is given", async () => {
    const { calls } = await call("count_elements", { blueprint_ids: ["bp-a"], sub_class: ["toilet", "sink"] }, {
      "GET /v1/blueprints/bp-a": { body: { project_id: P, project_name: "Eval Tower", blueprint_id: "bp-a", name: "Ground Floor" } },
      [`POST /v1/projects/${P}/query/aggregate`]: { body: clone(aggregate) },
    });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /v1/blueprints/bp-a",
      `POST /v1/projects/${P}/query/aggregate`,
    ]);
  });

  it("refuses a call with neither project_id nor blueprint_ids, before any request", async () => {
    const { result, calls } = await call("count_elements", { category: "doors" }, {});
    expect(result.isError).toBe(true);
    expect(errorText(result)).toBe("This needs project_id (list_blueprints lists them) or blueprint_ids.");
    expect(calls).toHaveLength(0);
  });

  it("calculate_wall_surface_area sends heights as stated, never converted", async () => {
    const { result, calls } = await call(
      "calculate_wall_surface_area",
      {
        project_id: P,
        name_contains: "kitchen",
        room_height: 2.7,
        room_height_unit: "m",
        room_height_quote: "Ceilings are 2.7 m.",
      },
      { [`POST /v1/projects/${P}/query/wall-surface-area`]: { body: clone(wall) } },
    );
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(calls[0]).toEqual({
      method: "POST",
      path: `/v1/projects/${P}/query/wall-surface-area`,
      query: {},
      body: {
        room_scope: "auto",
        rooms: { name_contains: "kitchen" },
        room_height: { value: 2.7, unit: "m", quote: "Ceilings are 2.7 m." },
      },
    });
  });

  it("sends each opening height in its own slot, with its own words", async () => {
    // Not sending either one, or swapping them, passed all 253 tests.
    const { result, calls } = await call(
      "calculate_wall_surface_area",
      {
        project_id: P,
        blueprint_ids: ["bp-a"],
        door_height: 80,
        door_height_unit: "in",
        door_height_quote: "doors are 6'8\" high",
        window_height: 110,
        window_height_unit: "cm",
        window_height_quote: "windows are 110 cm",
      },
      { [`POST /v1/projects/${P}/query/wall-surface-area`]: { body: clone(wall) } },
    );
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(calls[0]!.body).toEqual({
      room_scope: "auto",
      blueprint_ids: ["bp-a"],
      door_height: { value: 80, unit: "in", quote: "doors are 6'8\" high" },
      window_height: { value: 110, unit: "cm", quote: "windows are 110 cm" },
    });
  });

  it("sends a room choice by sub_class or folder as `rooms`, exactly", async () => {
    // Dropping either field from `rooms` measured every room ("wall area of the wet
    // rooms" priced the kitchen).
    const routes = { [`POST /v1/projects/${P}/query/wall-surface-area`]: { body: clone(wall) } };
    let { calls } = await call("calculate_wall_surface_area", { project_id: P, sub_class: ["wet room"] }, routes);
    expect(calls[0]!.body).toEqual({ room_scope: "auto", rooms: { sub_class: ["wet room"] } });
    ({ calls } = await call("calculate_wall_surface_area", { project_id: P, in_folder: "Rooms", blueprint_ids: ["bp-a"] }, routes));
    expect(calls[0]!.body).toEqual({ room_scope: "auto", blueprint_ids: ["bp-a"], rooms: { in_folder: "Rooms" } });
    ({ calls } = await call(
      "calculate_wall_surface_area",
      { project_id: P, name_contains: "bath", sub_class: ["wet room"], in_folder: "Rooms" },
      routes,
    ));
    expect(calls[0]!.body).toEqual({ room_scope: "auto", rooms: { name_contains: "bath", sub_class: ["wet room"], in_folder: "Rooms" } });
  });

  it("passes a selection and room_refs through unchanged", async () => {
    const routes = { [`POST /v1/projects/${P}/query/wall-surface-area`]: { body: clone(wall) } };
    let { calls } = await call("calculate_wall_surface_area", { project_id: P, selection: select.selection }, routes);
    expect(calls[0]!.body).toEqual({ room_scope: "auto", selection: select.selection });
    ({ calls } = await call("calculate_wall_surface_area", { project_id: P, room_refs: ["s3f9a2c:room-bath"] }, routes));
    expect(calls[0]!.body).toEqual({ room_scope: "auto", room_refs: ["s3f9a2c:room-bath"] });
    ({ calls } = await call("calculate_wall_surface_area", { project_id: P, blueprint_ids: ["bp-a"] }, routes));
    expect(calls[0]!.body).toEqual({ room_scope: "auto", blueprint_ids: ["bp-a"] });
  });

  it("set_scale PUTs the label", async () => {
    const { result, calls } = await call(
      "set_scale",
      { project_id: P, blueprint_id: "bp-a", scale: "1:100" },
      { [`PUT /v1/projects/${P}/blueprints/bp-a/scale`]: { body: clone(scale) } },
    );
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(calls[0]).toEqual({ method: "PUT", path: `/v1/projects/${P}/blueprints/bp-a/scale`, query: {}, body: { label: "1:100" } });
    expect(structured(result)).toMatchObject({ previous: { label: "1:100" }, stored_heights_reinterpreted: 1 });
  });

  it("set_scale reports a scale it set even when the previous one had no label", async () => {
    // The pipeline saves an unreadable sheet with a placeholder ratio and NO label. The
    // null failed the decode after the PUT had landed:
    // "internal error, try once more", the scan cache left stale, the reinterpreted
    // heights count lost.
    const unlabelled = { ...clone(scale), previous: { label: null, type: "metric", units: "si" } };
    const { result, calls } = await call(
      "set_scale",
      { project_id: P, blueprint_id: "bp-a", scale: "1:100" },
      { [`PUT /v1/projects/${P}/blueprints/bp-a/scale`]: { body: unlabelled } },
    );
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(calls).toHaveLength(1);
    expect(structured(result)).toMatchObject({
      previous: { label: null, type: "metric" },
      scale: { label: "1:100" },
      stored_heights_reinterpreted: scale.stored_heights_reinterpreted,
    });
  });
});

describe("strict inputs", () => {
  it("refuses an unknown key", async () => {
    const { result, calls } = await call("count_elements", { project_id: P, clas: "opening" }, {});
    expect(result.isError).toBe(true);
    expect(errorText(result)).toMatch(/Unrecognized key/);
    expect(calls).toHaveLength(0);
  });

  it("refuses sub_class 'door' and lists the legal values", async () => {
    const { result, calls } = await call("count_elements", { project_id: P, sub_class: ["door"] }, {});
    expect(result.isError).toBe(true);
    const said = errorText(result);
    expect(said).toContain("single swing door");
    expect(said).toContain("safe room window");
    expect(calls).toHaveLength(0);
  });

  it("refuses a ref that is not a ref", async () => {
    const { result } = await call("find_elements", { project_id: P, related_to: ["room-kitchen"] }, {});
    expect(result.isError).toBe(true);
  });
});

describe("where repair", () => {
  it("drops the empty forms", () => {
    expect(repairWhere({})).toBeUndefined();
    expect(repairWhere([])).toBeUndefined();
    expect(repairWhere("")).toBeUndefined();
    expect(repairWhere("  {} ")).toBeUndefined();
    expect(repairWhere("[]")).toBeUndefined();
  });

  it("parses a double-encoded filter", () => {
    expect(repairWhere('{"field":"tag","op":"eq","value":"D1"}')).toEqual({ field: "tag", op: "eq", value: "D1" });
  });

  it("passes a string that is not JSON through for the grammar to judge", () => {
    expect(repairWhere("tag = D1")).toBe("tag = D1");
  });

  it("renames combinators at every depth, including inside not and related.match", () => {
    const repaired = repairWhere({
      allOf: [
        { not: { anyOf: [{ field: "tag", op: "eq", value: "D1" }] } },
        { related: { match: { ANY: [{ field: "class", op: "eq", value: "opening" }] }, count: { op: "gte", value: 2 } } },
        { spatial: { op: "near", of: { AllOf: [{ field: "kind", op: "eq", value: "text" }] }, distance_m: 1 } },
      ],
    });
    expect(repaired).toEqual({
      all: [
        { not: { any: [{ field: "tag", op: "eq", value: "D1" }] } },
        { related: { match: { any: [{ field: "class", op: "eq", value: "opening" }] }, count: { op: "gte", value: 2 } } },
        { spatial: { op: "near", of: { all: [{ field: "kind", op: "eq", value: "text" }] }, distance_m: 1 } },
      ],
    });
  });

  it("reads or / and as any / all, at any depth", () => {
    const repaired = repairWhere({
      OR: [{ field: "tag", op: "eq", value: "D1" }, { and: [{ field: "tag", op: "eq", value: "D2" }, { not: { or: [{ field: "class", op: "eq", value: "room" }] } }] }],
    });
    expect(repaired).toEqual({
      any: [{ field: "tag", op: "eq", value: "D1" }, { all: [{ field: "tag", op: "eq", value: "D2" }, { not: { any: [{ field: "class", op: "eq", value: "room" }] } }] }],
    });
  });

  it("reads field id as ref, and a leaf keyed name as field (the shapes ChatGPT sent, 2026-10-18)", () => {
    expect(repairWhere({ field: "id", op: "in", value: ["s3f9a2c:abc"] })).toEqual({ field: "ref", op: "in", value: ["s3f9a2c:abc"] });
    expect(repairWhere({ name: "id", op: "in", value: ["00000000-0000-4000-8000-00000000d004"] })).toEqual({
      field: "ref",
      op: "in",
      value: ["00000000-0000-4000-8000-00000000d004"],
    });
    expect(repairWhere({ or: [{ field: "ID", op: "eq", value: "s1:a" }, { field: "tag", op: "eq", value: "D1" }] })).toEqual({
      any: [{ field: "ref", op: "eq", value: "s1:a" }, { field: "tag", op: "eq", value: "D1" }],
    });
  });

  it("leaves a name leaf that already has a field, and every other field, as it is", () => {
    const leaf = { field: "name", op: "contains", value: "Kitchen" };
    expect(repairWhere(leaf)).toEqual(leaf);
    expect(repairWhere({ field: "ref", op: "eq", value: "s1:a" })).toEqual({ field: "ref", op: "eq", value: "s1:a" });
    expect(repairWhere({ id: ["a"] })).toEqual({ id: ["a"] });
  });

  it("never merges two keys into one combinator: both stay for the grammar to refuse", () => {
    const a = { field: "tag", op: "eq", value: "A" };
    const b = { field: "tag", op: "eq", value: "B" };
    expect(repairWhere({ any: [a], or: [b] })).toEqual({ any: [a], or: [b] });
    expect(repairWhere({ or: [b], anyOf: [a] })).toEqual({ or: [b], anyOf: [a] });
    expect(repairWhere({ all: [{ AND: [a], allOf: [b] }] })).toEqual({ all: [{ AND: [a], allOf: [b] }] });
  });

  it("never rewrites meaning", () => {
    const leaf = { field: "Class", op: "EQ", value: "Opening" };
    expect(repairWhere(leaf)).toEqual(leaf);
  });

  it("is applied before the request: an empty where is not sent", async () => {
    const routes = { [`POST /v1/projects/${P}/query/aggregate`]: { body: clone(aggregate) } };
    let { calls } = await call("count_elements", { project_id: P, category: "walls", where: {} }, routes);
    expect(calls[0]!.body).toEqual({ category: "walls", room_scope: "auto", room_scope_openings: true, room_scope_redraws: true, room_scope_general: true });
    ({ calls } = await call("count_elements", { project_id: P, category: "walls", where: '{"anyOf":[{"field":"tag","op":"eq","value":"W1"}]}' }, routes));
    expect(calls[0]!.body).toEqual({ category: "walls", where: { any: [{ field: "tag", op: "eq", value: "W1" }] }, room_scope: "auto", room_scope_openings: true, room_scope_redraws: true, room_scope_general: true });
    ({ calls } = await call("count_elements", { project_id: P, where: { or: [{ name: "id", op: "in", value: ["s1:a"] }, { field: "tag", op: "eq", value: "D1" }] } }, routes));
    expect(calls[0]!.body).toEqual({ where: { any: [{ field: "ref", op: "in", value: ["s1:a"] }, { field: "tag", op: "eq", value: "D1" }] }, room_scope: "auto", room_scope_openings: true, room_scope_redraws: true, room_scope_general: true });
  });
});

describe("a total that is not the sum of its groups", () => {
  it("passes sum_note and not_added through as data, kept by the output schema", async () => {
    const { result } = await call("count_elements", { project_id: P, group_by: ["folder"] }, {
      [`POST /v1/projects/${P}/query/aggregate`]: { body: clone(aggregateSumNote) },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    const out = structured<Record<string, any>>(result);
    const groups = out.groups as Array<{ count: number }>;
    expect(groups.reduce((n, g) => n + g.count, 0)).toBeGreaterThan(out.total.count);
    expect(out.total.sum_note).toMatch(/^The total is not the sum of the groups, on purpose: /);
    expect(out.total.sum_note).not.toMatch(/Quote|do not|_m2/);
    expect(out.total.not_added).toEqual({ count: 1, length: "4.00 m", classes: ["wall_surface"] });
    const kept = countElementsOutput.parse(out).total!;
    expect(kept.sum_note).toBe(out.total.sum_note);
    expect(kept.not_added).toEqual(out.total.not_added);
  });
});

describe("room scope (room-scope/5)", () => {
  it("asks the API layer for the rule and passes its block and note through to the model", async () => {
    const { result, calls } = await call("count_elements", { project_id: P, category: "rooms" }, {
      [`POST /v1/projects/${P}/query/aggregate`]: { body: clone(aggregateRoomScope) },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({ category: "rooms", room_scope: "auto", room_scope_openings: true, room_scope_redraws: true, room_scope_general: true });
    const out = structured<Record<string, any>>(result);
    expect(out.room_scope).toMatchObject({ rule_version: "room-scope/5", narrowed: true, kind: "rooms", left_out: ["E"] });
    expect(out.notes[0]).toMatch(/^Rooms are counted without the electrical sheets/);
  });

  it("passes a narrowed project-wide wall count through the same way", async () => {
    const { result, calls } = await call("count_elements", { project_id: P, category: "walls" }, {
      [`POST /v1/projects/${P}/query/aggregate`]: { body: clone(aggregateWallScope) },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(calls[0]!.body).toEqual({ category: "walls", room_scope: "auto", room_scope_openings: true, room_scope_redraws: true, room_scope_general: true });
    const out = structured<Record<string, any>>(result);
    expect(out.room_scope).toMatchObject({ rule_version: "room-scope/5", narrowed: true, kind: "walls", left_out: ["E"] });
    expect(out.notes[0]).toMatch(/^Walls are measured without the electrical sheets/);
  });

  it("passes the walls-as-centerlines note through when a sheet draws no wall polygons", async () => {
    const { result } = await call("count_elements", { project_id: P, category: "walls" }, {
      [`POST /v1/projects/${P}/query/aggregate`]: { body: clone(aggregateWallsAsCenterlines) },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    const out = structured<Record<string, any>>(result);
    expect(out.room_scope).toMatchObject({ rule_version: "room-scope/5", narrowed: false, reason: "no_such_walls" });
    expect(out.notes).toContainEqual(expect.stringMatching(/^No wall polygons on these blueprints: their walls are drawn as centerlines\./));
  });

  it("opts doors and windows in, and passes the openings block through (the API layer contract sample)", async () => {
    const { result, calls } = await call("count_elements", { project_id: P, category: "doors" }, {
      [`POST /v1/projects/${P}/query/aggregate`]: { body: clone(aggregateOpeningScope) },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(calls[0]!.body).toEqual({ category: "doors", room_scope: "auto", room_scope_openings: true, room_scope_redraws: true, room_scope_general: true });
    const out = structured<Record<string, any>>(result);
    expect(out.room_scope).toMatchObject({ rule_version: "room-scope/5", narrowed: true, kind: "openings", family: "doors" });
    expect(out.room_scope).toEqual(aggregateOpeningScope.room_scope);
    expect(out.notes[0]).toMatch(/^Doors are counted once, on the architectural sheets/);
    expect(() => countElementsOutput.parse(out)).not.toThrow();
  });

  // room_scope.left_out_types and kept_for_level reach the model although
  // count_elements' outputSchema does not declare them yet.
  it("hands room_scope.left_out_types and kept_for_level to the model, in structuredContent and in the text", async () => {
    const body = clone(aggregateOpeningScope);
    const keptForLevel = [{ sheet: "e3", level: "LEVEL 3", levels: ["L3"], discipline: "E" }];
    (body.room_scope as Record<string, unknown>).kept_for_level = keptForLevel;
    const { result } = await call("count_elements", { project_id: P, category: "doors" }, {
      [`POST /v1/projects/${P}/query/aggregate`]: { body },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    const out = structured<Record<string, any>>(result);
    expect(out.room_scope.left_out_types).toEqual([{ type: "mep_redraw", sheets: ["bpEval_b"] }]);
    expect(out.room_scope.kept_for_level).toEqual(keptForLevel);
    const text = JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
    expect(text.room_scope.left_out_types).toEqual([{ type: "mep_redraw", sheets: ["bpEval_b"] }]);
    expect(text.room_scope.kept_for_level).toEqual(keptForLevel);
  });

  // The room-scope seven: a fixture count answers under room-scope/9 with split groups, free-string
  // rules and per-unit notes. The API layer's contract sample passes through unchanged and is not asked again without the opt-in.
  it("hands a room-scope/9 fixture answer to the model unchanged (the API layer's aggregate_subclass_scope sample)", async () => {
    const { result, calls } = await call("count_elements", { project_id: P, category: "fixtures" }, {
      [`POST /v1/projects/${P}/query/aggregate`]: { body: clone(aggregateSubclassScope) },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(calls).toHaveLength(1);
    const out = structured<Record<string, any>>(result);
    expect(out.room_scope).toEqual(aggregateSubclassScope.room_scope);
    expect(out.room_scope).toMatchObject({ rule_version: "room-scope/9", kind: "fixtures", rules: ["openings", "per_unit"] });
    expect(out.room_scope.split).toHaveLength(2);
    expect(out.notes).toEqual(aggregateSubclassScope.notes);
    const text = JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
    expect(text.room_scope.split).toEqual(aggregateSubclassScope.room_scope.split);
    expect(() => countElementsOutput.parse(out)).not.toThrow();
  });

  // An opening answer under an older rule (an API layer before room-scope/5) is
  // never handed over as narrowed; the call is made again without the opt-in, every sheet as before.
  it("asks again without the opt-in when the API layer answers a door count under an older rule", async () => {
    const old = clone(aggregateOpeningScope);
    old.room_scope.rule_version = "room-scope/4";
    const plain = clone(aggregate);
    const { result, calls } = await call("count_elements", { project_id: P, category: "doors" }, {
      [`POST /v1/projects/${P}/query/aggregate`]: (c) => ({ body: (c.body as Record<string, unknown>).room_scope_openings ? old : plain }),
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(calls.map((c) => c.body)).toEqual([
      { category: "doors", room_scope: "auto", room_scope_openings: true, room_scope_redraws: true, room_scope_general: true },
      { category: "doors", room_scope: "auto" },
    ]);
    expect(structured<Record<string, any>>(result).room_scope).toBeUndefined();
  });

  it("does the same for a door list, and keeps a room-scope/5 or a room answer as it came", async () => {
    const old = { ...clone(select), room_scope: { ...clone(aggregateOpeningScope).room_scope, rule_version: "room-scope/4" } };
    let { calls } = await call("find_elements", { project_id: P, category: "doors" }, {
      [`POST /v1/projects/${P}/query/select`]: (c) => ({ body: (c.body as Record<string, unknown>).room_scope_openings ? old : clone(select) }),
    });
    expect(calls.map((c) => (c.body as Record<string, unknown>).room_scope_openings)).toEqual([true, undefined]);
    ({ calls } = await call("count_elements", { project_id: P, category: "doors" }, {
      [`POST /v1/projects/${P}/query/aggregate`]: { body: clone(aggregateOpeningScope) },
    }));
    expect(calls).toHaveLength(1);
    const rooms = clone(aggregateRoomScope);
    rooms.room_scope.rule_version = "room-scope/4";
    ({ calls } = await call("count_elements", { project_id: P, category: "rooms" }, {
      [`POST /v1/projects/${P}/query/aggregate`]: { body: rooms },
    }));
    expect(calls).toHaveLength(1);
  });

  it("never sends the openings field to the wall-surface route, which forbids it", async () => {
    const { calls } = await call("calculate_wall_surface_area", { project_id: P, blueprint_ids: ["bp-a"] }, {
      [`POST /v1/projects/${P}/query/wall-surface-area`]: { body: clone(wall) },
    });
    expect(calls[0]!.body).not.toHaveProperty("room_scope_openings");
  });

  it("sends the same field with explicit blueprint_ids; the API layer leaves those as asked", async () => {
    const { calls } = await call("find_elements", { project_id: P, category: "rooms", blueprint_ids: ["bp-a", "bp-b"] }, {
      [`POST /v1/projects/${P}/query/select`]: { body: clone(select) },
    });
    expect(calls[0]!.body).toEqual({ category: "rooms", room_scope: "auto", room_scope_openings: true, room_scope_redraws: true, room_scope_general: true, blueprint_ids: ["bp-a", "bp-b"] });
  });

  it("sends a Hebrew name as written: Kamai matches every quote spelling itself", async () => {
    // The API layer's query compiler widens ממ"ד / ממ״ד / ממ\"ד.
    const routes = { [`POST /v1/projects/${P}/query/select`]: { body: clone(select) } };
    const { calls } = await call("find_elements", { project_id: P, category: "rooms", name_contains: 'ממ\\"ד' }, routes);
    expect(calls[0]!.body).toMatchObject({ category: "rooms", name_contains: 'ממ\\"ד' });
    expect(calls[0]!.body).not.toHaveProperty("where");
  });
});

describe("errors", () => {
  const refuse = (status: number, body: unknown): ApiReply => ({ status, body });

  it("surfaces an invalid_request detail verbatim", async () => {
    const detail = "unknown field 'colour'. Known fields: kind, class, sub_class, color, …";
    const { result } = await call("count_elements", { project_id: P, where: { field: "colour", op: "eq", value: 1 } }, {
      [`POST /v1/projects/${P}/query/aggregate`]: refuse(400, { code: "invalid_request", detail }),
    });
    expect(result.isError).toBe(true);
    expect(errorText(result)).toBe(detail);
  });

  it("surfaces the validation handler's 422 the same way", async () => {
    const detail = "limit: Input should be less than or equal to 200";
    const { result } = await call("find_elements", { project_id: P, category: "rooms" }, {
      [`POST /v1/projects/${P}/query/select`]: refuse(422, { code: "invalid_request", detail }),
    });
    expect(errorText(result)).toBe(detail);
  });

  it("words a 403 and a 404 identically", async () => {
    const forbidden = await call("count_elements", { project_id: "theirs", category: "doors" }, {
      "POST /v1/projects/theirs/query/aggregate": refuse(403, { code: "forbidden" }),
    });
    const missing = await call("count_elements", { project_id: "nope", category: "doors" }, {
      "POST /v1/projects/nope/query/aggregate": refuse(404, { code: "not_found", detail: "No blueprint with that id is in this project." }),
    });
    expect(errorText(forbidden.result)).toBe(errorText(missing.result));
    expect(errorText(forbidden.result)).toMatch(/nothing with that id in this account/);
  });

  it("reads a bare 404 as a feature the server does not have yet", async () => {
    const { result } = await call("count_elements", { project_id: P, category: "doors" }, {});
    expect(errorText(result)).toMatch(/not available on the server yet, so this could not be done\. A repeat of the call in this conversation fails the same way/);
  });

  it("asks a busy caller to wait", async () => {
    const { result } = await call("count_elements", { project_id: P, category: "doors" }, {
      [`POST /v1/projects/${P}/query/aggregate`]: refuse(429, { code: "busy" }),
    });
    expect(errorText(result)).toMatch(/still running this account's other queries/);
  });

  it("points a scaleless blueprint at set_scale", async () => {
    const { result } = await call("calculate_wall_surface_area", { project_id: P, blueprint_ids: ["bp-u"] }, {
      [`POST /v1/projects/${P}/query/wall-surface-area`]: refuse(400, { code: "needs_scale" }),
    });
    expect(errorText(result)).toMatch(/scale printed on the sheet, as the user reads it, can be set with set_scale/);
  });

  it("calls a malformed response an internal error rather than passing it on", async () => {
    const bad = clone(select) as Record<string, unknown>;
    (bad.rows as Array<Record<string, unknown>>)[0]!.area = 12.4;
    const { result } = await call("find_elements", { project_id: P, category: "rooms" }, {
      [`POST /v1/projects/${P}/query/select`]: { body: bad },
    });
    expect(errorText(result)).toMatch(/internal error on find_elements/);
    expect(errorText(result)).not.toContain("12.4");
  });
});

describe("wall surface choices", () => {
  it("refuses a partial height before any request", async () => {
    for (const partial of [
      { room_height: 2.7, room_height_unit: "m" },
      { door_height: 2.1, door_height_quote: "doors are 2.1 m" },
      { window_height_unit: "cm", window_height_quote: "120 cm windows" },
    ]) {
      const { result, calls } = await call("calculate_wall_surface_area", { project_id: P, blueprint_ids: ["bp-a"], ...partial }, {});
      expect(result.isError).toBe(true);
      expect(errorText(result)).toMatch(/or none of them/);
      expect(calls).toHaveLength(0);
    }
  });

  it("refuses rooms chosen two ways", async () => {
    const { result, calls } = await call(
      "calculate_wall_surface_area",
      { project_id: P, selection: select.selection, name_contains: "bath" },
      {},
    );
    expect(errorText(result)).toMatch(/The rooms are chosen one way only/);
    expect(calls).toHaveLength(0);
  });

  it("needs blueprint_ids to measure every room", async () => {
    const { result, calls } = await call("calculate_wall_surface_area", { project_id: P }, {});
    expect(errorText(result)).toMatch(/This needs blueprint_ids, to measure every room/);
    expect(calls).toHaveLength(0);
  });

  it("allows only 'wet room' as a sub_class", async () => {
    const { result } = await call("calculate_wall_surface_area", { project_id: P, sub_class: ["toilet"] }, {});
    expect(result.isError).toBe(true);
  });
});

describe("result shaping", () => {
  it("never passes a raw SI field to the model", async () => {
    const sneaky = clone(aggregate) as Record<string, unknown>;
    (sneaky.groups as Array<Record<string, unknown>>)[0]!.width_min_m = 1.4;
    (sneaky.total as Record<string, unknown>).area_m2 = 99;
    const { result } = await call("count_elements", { project_id: P, category: "doors" }, {
      [`POST /v1/projects/${P}/query/aggregate`]: { body: sneaky },
    });
    const json = JSON.stringify(result);
    expect(json).not.toMatch(/_m2?"/);
  });

  it("hoists what every row shares into rows_common", async () => {
    const { result } = await call("find_elements", { project_id: P, category: "doors" }, {
      [`POST /v1/projects/${P}/query/select`]: { body: clone(select) },
    });
    const out = structured<{ rows: Array<Record<string, unknown>>; rows_common: Record<string, unknown> }>(result);
    expect(out.rows_common).toMatchObject({
      blueprint_id: "bpEval_a",
      class: "opening",
      kind: "object",
      sub_class: "single swing door",
      folder: "Doors",
    });
    expect(out.rows[0]).not.toHaveProperty("class");
    expect(out.rows[0]).toMatchObject({ id: "d1", ref: "se0951e:d1", width: "100 cm wide" });
    expect(out.rows[0]).not.toHaveProperty("area");
    expect(out.rows[0]).not.toHaveProperty("perimeter");
    expect(out.rows_common).toMatchObject({ counted_only: true });
    // A field only one row carries is left on that row.
    expect(out.rows[0]).toMatchObject({ handing: "LH" });
    expect(out.rows[1]).not.toHaveProperty("handing");
  });

  // FIX-SPEC C2 (data-integrity phase 1): the API layer's find rows carry read_only and
  // opening_ref; with KAMAI_INTEGRITY_TOOLS on they reach the model and the structured output
  // as the description promises, and a row without them (an older API layer) still works.
  describe("read_only and opening_ref on find rows (integrity tools)", () => {
    async function find(rows: Array<Record<string, unknown>>, integrityTools = true) {
      const body = { ...clone(select), rows, total: rows.length, returned: rows.length, next_offset: null };
      stubApi({ [`POST /v1/projects/${P}/query/select`]: { body } });
      const client = await connect({ queryTools: true, integrityTools });
      const result = await client.callTool({ name: "find_elements", arguments: { project_id: P, category: "opening_pieces" } });
      expect(result.isError, errorText(result)).toBeFalsy();
      return structured<{ rows: Array<Record<string, unknown>>; rows_common?: Record<string, unknown> }>(result);
    }
    const row = (id: string, extra: Record<string, unknown>) => ({
      ref: `se0951e:${id}`, id, blueprint_id: "bpEval_a", kind: "object", ...extra,
    });

    it("passes them through per row on a mixed page", async () => {
      const out = await find([
        row("d1", { class: "opening", sub_class: "single swing door", read_only: false, opening_ref: null }),
        row("p1a", { class: "wall_surface_with_opening", read_only: true, opening_ref: "se0951e:d1" }),
        row("p1b", { class: "wall_surface_with_opening", read_only: true, opening_ref: "se0951e:d1", width_m: 0.9 }),
      ]);
      expect(out.rows.map((r) => [r.id, r.read_only, r.opening_ref ?? null])).toEqual([
        ["d1", false, null],
        ["p1a", true, "se0951e:d1"],
        ["p1b", true, "se0951e:d1"],
      ]);
      // a bare metre figure still never reaches the model
      expect(out.rows[2]).not.toHaveProperty("width_m");
    });

    it("states read_only once when every row shares it", async () => {
      const out = await find([
        row("p1a", { class: "wall_surface_with_opening", read_only: true, opening_ref: "se0951e:d1" }),
        row("p2a", { class: "wall_surface_with_opening", read_only: true, opening_ref: "se0951e:w2" }),
      ]);
      expect(out.rows_common).toMatchObject({ read_only: true });
      expect(out.rows.map((r) => r.opening_ref)).toEqual(["se0951e:d1", "se0951e:w2"]);
    });

    it("works with rows that carry neither (an older API layer)", async () => {
      const out = await find([row("d1", { class: "opening" }), row("d2", { class: "opening" })]);
      expect(out.rows.map((r) => r.id)).toEqual(["d1", "d2"]);
      expect(out.rows[0]).not.toHaveProperty("read_only");
    });

    it("advertises both only with the flag on", async () => {
      for (const integrityTools of [true, false]) {
        const client = await connect({ queryTools: true, integrityTools });
        const tool = (await client.listTools()).tools.find((t) => t.name === "find_elements")!;
        expect(JSON.stringify(tool.outputSchema).includes("opening_ref"), String(integrityTools)).toBe(integrityTools);
      }
    });
  });

  it("keeps word ids apart from element ids, and caps them per result too", async () => {
    // Words came back as element_ids, which no editing tool takes and the outline route
    // cannot draw. aggregate-text.json is the API's real answer for a word count.
    const { result } = await call("count_elements", { project_id: P, category: "text", group_by: ["name"] }, {
      [`POST /v1/projects/${P}/query/aggregate`]: { body: clone(aggregateText) },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    type G = { element_ids?: unknown; element_count: number; text_ids: Record<string, string[]> };
    const out = structured<{ groups: G[] }>(result);
    expect(out.groups.map((g) => g.text_ids)).toEqual(aggregateText.groups.map((g) => g.text_ids));
    for (const group of out.groups) {
      expect(group.element_ids ?? {}).toEqual({});
      expect(group.element_count).toBe(0);
    }
    const many = clone(aggregateText) as Record<string, unknown>;
    many.groups = Array.from({ length: 30 }, (_, g) => ({
      name: `W${g}`,
      count: 25,
      element_count: 0,
      text_ids: { bpEval_a: Array.from({ length: 25 }, (_, i) => `t${g}_${i}`) },
      text_ids_truncated: false,
    }));
    const capped = await call("count_elements", { project_id: P, category: "text", group_by: ["name"] }, {
      [`POST /v1/projects/${P}/query/aggregate`]: { body: many },
    });
    const groups = structured<{ groups: Array<G & { text_ids_truncated?: boolean }> }>(capped.result).groups;
    expect(groups.reduce((n, g) => n + Object.values(g.text_ids ?? {}).flat().length, 0)).toBe(500);
    expect(groups[groups.length - 1]!.text_ids_truncated).toBe(true);
  });

  it("keeps a count's selection and element ids", async () => {
    const { result } = await call("count_elements", { project_id: P, category: "doors" }, {
      [`POST /v1/projects/${P}/query/aggregate`]: { body: clone(aggregate) },
    });
    const out = structured<{ selection: string; groups: Array<{ element_ids: Record<string, string[]> }> }>(result);
    expect(out.selection).toBe(aggregate.selection);
    // Ids are keyed by the blueprint each element is on, as the API returns them.
    expect(out.groups[1]!.element_ids).toEqual({ bpEval_a: ["d1"] });
    expect(out.groups[5]!.element_ids).toEqual({ bpEval_b: ["d_wc"] });
  });

  it("caps model-visible ids at 500 per result and flags the rows that lost some", async () => {
    const many = clone(aggregate) as Record<string, unknown>;
    many.groups = Array.from({ length: 30 }, (_, g) => ({
      folder: `F${g}`,
      count: 25,
      element_count: 25,
      element_ids: { "bp-a": Array.from({ length: 25 }, (_, i) => `e${g}-${i}`) },
      element_ids_truncated: false,
    }));
    const { result } = await call("count_elements", { project_id: P, category: "doors", group_by: ["folder"] }, {
      [`POST /v1/projects/${P}/query/aggregate`]: { body: many },
    });
    const out = structured<{ groups: Array<Record<string, unknown>>; groups_common: Record<string, unknown> }>(result);
    const groups = out.groups;
    const shown = groups.reduce((sum, g) => sum + Object.values((g.element_ids ?? {}) as Record<string, string[]>).flat().length, 0);
    expect(shown).toBe(500);
    expect(groups[19]!.element_ids_truncated).toBe(false);
    expect(groups[20]!.element_ids_truncated).toBe(true);
    // Every group has 25 elements, and the count stays on each group all the same.
    expect(groups[29]!.element_count).toBe(25);
    expect(out.groups_common?.element_count).toBeUndefined();
  });

  it("holds a count under the result budget, both copies counted", async () => {
    const huge = clone(aggregate) as Record<string, unknown>;
    huge.groups = Array.from({ length: 200 }, (_, g) => ({
      folder: `Folder ${g} ${"x".repeat(900)}`,
      count: 1,
      element_count: 1,
      element_ids: { "bp-a": [`e${g}`] },
    }));
    huge.groups_total = 200;
    const { result } = await call("count_elements", { project_id: P, category: "doors", group_by: ["folder"] }, {
      [`POST /v1/projects/${P}/query/aggregate`]: { body: huge },
    });
    const out = structured<{ groups: unknown[]; groups_truncated: boolean; groups_total: number; notes: string[]; total: { count: number } }>(result);
    // The whole result as a host receives it: content text plus structuredContent.
    expect(JSON.stringify(result.content).length + JSON.stringify(result.structuredContent).length).toBeLessThanOrEqual(RESULT_BUDGET);
    expect(out.groups.length).toBeLessThan(200);
    expect(out.groups_truncated).toBe(true);
    expect(out.groups_total).toBe(200);
    expect(out.total.count).toBe(aggregate.total.count);
    expect(out.notes.join(" ")).toMatch(/`total` still covers every group/);
  });

  it("asks for a smaller find page instead of cutting one, so selection and next_offset stay exact", async () => {
    const row = (i: number) => ({
      ref: `s3f9a2c:w${i}`,
      id: `w${i}`,
      blueprint_id: "bp-a",
      kind: "text",
      class: null,
      name: `WORD${i} ${"y".repeat(700)}`,
    });
    const page = (limit: number, offset: number) => ({
      ...clone(select),
      rows: Array.from({ length: limit }, (_, i) => row(offset + i)),
      total: 1000,
      returned: limit,
      offset,
      next_offset: offset + limit,
      selection: `q1.limit${limit}`,
    });
    const { result, calls } = await call("find_elements", { project_id: P, category: "text", limit: 200 }, {
      [`POST /v1/projects/${P}/query/select`]: (c) => {
        const body = c.body as { limit: number; offset?: number };
        return { body: page(body.limit, body.offset ?? 0) };
      },
    });
    expect(calls).toHaveLength(2);
    const smaller = (calls[1]!.body as { limit: number }).limit;
    expect(smaller).toBeLessThan(200);
    const out = structured<{ rows: unknown[]; next_offset: number; selection: string; notes: string[] }>(result);
    expect(out.rows).toHaveLength(smaller);
    expect(out.next_offset).toBe(smaller);
    expect(out.selection).toBe(`q1.limit${smaller}`);
    expect(out.notes.join(" ")).toMatch(/next_offset continues/);
    expect(resultCost(result.structuredContent)).toBeLessThanOrEqual(RESULT_BUDGET);
  });

  it("withdraws the selection of a page it had to cut, and moves next_offset back", async () => {
    const row = (i: number, size: number) => ({ ref: `s3f9a2c:w${i}`, id: `w${i}`, blueprint_id: "bp-a", name: `W${i} ${"y".repeat(size)}` });
    let reads = 0;
    const { result } = await call("find_elements", { project_id: P, category: "text", limit: 200 }, {
      [`POST /v1/projects/${P}/query/select`]: (c) => {
        reads += 1;
        const limit = (c.body as { limit: number }).limit;
        // The second read comes back bigger than the first: rows grew in between.
        const size = reads === 1 ? 700 : 1400;
        return { body: { ...clone(select), rows: Array.from({ length: limit }, (_, i) => row(i, size)), total: 1000, returned: limit, next_offset: limit, selection: "q1.x" } };
      },
    });
    const out = structured<{ rows: unknown[]; returned: number; next_offset: number; selection: string | null }>(result);
    expect(out.selection).toBeNull();
    expect(out.returned).toBe(out.rows.length);
    expect(out.next_offset).toBe(out.rows.length);
  });

  it("caps wall-surface element and opening ids separately", async () => {
    const big = clone(wall) as Record<string, unknown>;
    big.rooms = Array.from({ length: 40 }, (_, r) => ({
      ...(wall.rooms[0] as Record<string, unknown>),
      ref: `s3f9a2c:r${r}`,
      id: `r${r}`,
      element_ids: { "bp-a": Array.from({ length: 25 }, (_, i) => `f${r}-${i}`) },
      element_count: 60,
      element_ids_truncated: true,
      opening_ids: { "bp-a": Array.from({ length: 25 }, (_, i) => `o${r}-${i}`) },
      opening_count: 25,
      opening_ids_truncated: false,
    }));
    const { result } = await call("calculate_wall_surface_area", { project_id: P, blueprint_ids: ["bp-a"] }, {
      [`POST /v1/projects/${P}/query/wall-surface-area`]: { body: big },
    });
    const rooms = structured<{ rooms: Array<Record<string, Record<string, string[]>>> }>(result).rooms;
    const count = (key: string) => rooms.reduce((sum, r) => sum + Object.values(r[key] ?? {}).flat().length, 0);
    expect(count("element_ids")).toBe(500);
    expect(count("opening_ids")).toBe(500);
    expect(rooms[39]!.opening_ids_truncated).toBe(true);
  });
});

describe("budget helpers", () => {
  it("fitResult counts both copies and never drops the last entry", () => {
    const rows = Array.from({ length: 10 }, () => ({ blob: "z".repeat(60_000) }));
    const result: Record<string, unknown> = { rows, notes: [] };
    const dropped = fitResult(result, rows, (n) => `dropped ${n}`);
    expect(rows).toHaveLength(1);
    expect(dropped).toBe(9);
    expect(result.truncated).toBe(true);
    expect(result.notes).toEqual(["dropped 9"]);
  });

  it("fitResult leaves a result that fits alone", () => {
    const rows = [{ a: 1 }];
    const result: Record<string, unknown> = { rows, notes: [] };
    expect(fitResult(result, rows, () => "x")).toBe(0);
    expect(result).not.toHaveProperty("truncated");
    expect(resultCost(result)).toBeLessThan(RESULT_BUDGET);
  });

  it("capIds keeps row order and a row's count", () => {
    const rows = [
      { element_ids: { a: ["1", "2", "3"] }, element_count: 3 },
      { element_ids: { a: ["4"], b: ["5", "6"] }, element_count: 3 },
    ];
    capIds(rows, 4);
    expect(rows[0]).toEqual({ element_ids: { a: ["1", "2", "3"] }, element_count: 3 });
    expect(rows[1]).toEqual({ element_ids: { a: ["4"] }, element_count: 3, element_ids_truncated: true });
  });

  it("compact never hoists a count or a measurement, even when every row agrees", () => {
    const result: Record<string, unknown> = {
      groups: [
        { tag: "D1", count: 1, element_count: 1, width_min: "0.90 m", area: null },
        { tag: "D2", count: 1, element_count: 1, width_min: "0.90 m", area: null },
      ],
    };
    compact(result);
    expect(result).toEqual({
      groups: [
        { tag: "D1", count: 1, element_count: 1, width_min: "0.90 m" },
        { tag: "D2", count: 1, element_count: 1, width_min: "0.90 m" },
      ],
    });
  });

  it("compact drops what every row leaves empty and states constants once", () => {
    const result: Record<string, unknown> = {
      rows: [
        { id: "1", class: "room", tag: null, name: "A" },
        { id: "2", class: "room", tag: null, name: "B" },
      ],
    };
    compact(result);
    expect(result).toEqual({ rows: [{ id: "1", name: "A" }, { id: "2", name: "B" }], rows_common: { class: "room" } });
  });
});

// Wall groups (data integrity, 2026-10-07): a wall's group is the texture group folder it
// sits in; a wall surface takes its wall's group on every read. The API layer filters on
// it (wall_group, a list like `tag`; the `where` grammar field too), groups
// by it, and splits each wall-faces room's figure by it. Nothing here computes a split:
// it is the API's or none.
describe("wall groups (KAMAI_INTEGRITY_TOOLS on)", () => {
  const call = (name: string, args: Record<string, unknown>, routes: Record<string, ApiReply>) =>
    callTool(name, args, routes, true);

  it("sends the wall_group filter as given, like tag", async () => {
    const { result, calls } = await call(
      "count_elements",
      { project_id: P, category: "walls", wall_group: ["Group A"] },
      { [`POST /v1/projects/${P}/query/aggregate`]: { body: clone(aggregate) } },
    );
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(calls[0]!.body).toEqual({ category: "walls", wall_group: ["Group A"], room_scope: "auto", room_scope_openings: true, room_scope_redraws: true, room_scope_general: true });
  });

  it("keeps wall_group beside a repaired where, never folded into it", async () => {
    const { calls } = await call(
      "find_elements",
      {
        project_id: P,
        category: "wall_surfaces",
        wall_group: ["Group A", "Group B"],
        where: '{"anyOf":[{"field":"name","op":"contains","value":"Exterior"}]}',
      },
      { [`POST /v1/projects/${P}/query/select`]: { body: clone(select) } },
    );
    expect(calls[0]!.body).toEqual({
      category: "wall_surfaces",
      wall_group: ["Group A", "Group B"],
      where: { any: [{ field: "name", op: "contains", value: "Exterior" }] },
      room_scope: "auto", room_scope_openings: true, room_scope_redraws: true, room_scope_general: true,
    });
  });

  it("refuses more wall groups than the API accepts (26) before any request", async () => {
    // The API layer's wall_group filter takes at most 26 items; every other list filter
    // here mirrors the API's own limit, so a longer list must not travel to a 422.
    const names = Array.from({ length: 27 }, (_, i) => `Group ${i}`);
    const { result, calls } = await call("find_elements", { project_id: P, category: "walls", wall_group: names }, {});
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
    const ok = await call(
      "find_elements",
      { project_id: P, category: "walls", wall_group: names.slice(0, 26) },
      { [`POST /v1/projects/${P}/query/select`]: { body: clone(select) } },
    );
    expect(ok.result.isError, errorText(ok.result)).toBeFalsy();
  });

  it("refuses an empty wall_group list before any request", async () => {
    const { result, calls } = await call("find_elements", { project_id: P, category: "walls", wall_group: [] }, {});
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("shows wall_group on find rows", async () => {
    const rows = clone(select) as { rows: Array<Record<string, unknown>> };
    rows.rows[0]!.wall_group = "Group A";
    rows.rows[1]!.wall_group = "Group B";
    rows.rows[2]!.wall_group = null;
    const { result } = await call("find_elements", { project_id: P, category: "walls" }, {
      [`POST /v1/projects/${P}/query/select`]: { body: rows },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    const found = structured<{ rows: Array<Record<string, unknown>> }>(result).rows;
    expect(found.map((r) => r.wall_group)).toEqual(["Group A", "Group B", null]);
  });

  it("leaves a result whose rows all have no group exactly as it was", async () => {
    const routes = (body: unknown) => ({ [`POST /v1/projects/${P}/query/select`]: { body } });
    const withNulls = clone(select) as { rows: Array<Record<string, unknown>> };
    for (const row of withNulls.rows) row.wall_group = null;
    const before = await call("find_elements", { project_id: P, category: "doors" }, routes(clone(select)));
    const after = await call("find_elements", { project_id: P, category: "doors" }, routes(withNulls));
    expect(structured(after.result)).toEqual(structured(before.result));
  });

  it("refuses a wall_group that arrives as a number, rather than passing it on", async () => {
    const bad = clone(select) as { rows: Array<Record<string, unknown>> };
    bad.rows[0]!.wall_group = 7;
    const { result } = await call("find_elements", { project_id: P, category: "walls" }, {
      [`POST /v1/projects/${P}/query/select`]: { body: bad },
    });
    expect(result.isError).toBe(true);
  });

  it("passes wall_group to the wall-surface route, and no key when it is not given", async () => {
    const routes = { [`POST /v1/projects/${P}/query/wall-surface-area`]: { body: clone(wall) } };
    let { calls } = await call("calculate_wall_surface_area", { project_id: P, blueprint_ids: ["bp-a"], wall_group: "Group A" }, routes);
    expect(calls[0]!.body).toEqual({ blueprint_ids: ["bp-a"], room_scope: "auto", wall_group: "Group A" });
    ({ calls } = await call("calculate_wall_surface_area", { project_id: P, blueprint_ids: ["bp-a"] }, routes));
    expect(calls[0]!.body).toEqual({ blueprint_ids: ["bp-a"], room_scope: "auto" });
  });

  it("shows each room's wall_groups split as the API gave it, totals untouched, no SI", async () => {
    const split = clone(wall) as { rooms: Array<Record<string, unknown>>; total: Record<string, unknown> };
    const entries = [
      { wall_group: "Group A", net_wall_area: "1.50 m²", gross_wall_area: "3.00 m²", opening_area: "1.50 m²", wall_run: "1.00 m", face_count: 1 },
      { wall_group: null, net_wall_area: "0.74 m²", gross_wall_area: "2.04 m²", opening_area: "1.30 m²", wall_run: "0.80 m", face_count: 1 },
    ];
    split.rooms[0]!.wall_groups = entries.map((e, i) => ({ ...e, wall_surface_area_m2: i ? 0.74 : 1.5 }));
    const note = "This room is priced on its perimeter: it has no wall-surface lines to split by wall group.";
    // The API leaves wall_groups out on a perimeter room; null is read the same way.
    split.rooms[2]!.wall_groups_note = note;
    split.rooms[3]!.wall_groups = null;
    split.rooms[3]!.wall_groups_note = note;
    const { result } = await call("calculate_wall_surface_area", { project_id: P, blueprint_ids: ["bp-a"] }, {
      [`POST /v1/projects/${P}/query/wall-surface-area`]: { body: split },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    const out = structured<{ rooms: Array<Record<string, unknown>>; total: Record<string, unknown> }>(result);
    expect(out.rooms[0]!.wall_groups).toEqual(entries);
    expect(out.rooms[0]!.net_wall_area).toBe(wall.rooms[0]!.net_wall_area);
    expect(out.rooms[2]).not.toHaveProperty("wall_groups");
    expect(out.rooms[2]!.wall_groups_note).toBe(note);
    expect(out.rooms[3]!.wall_groups).toBeNull();
    expect(out.rooms[3]!.wall_groups_note).toBe(note);
    // A room the API did not split gets no split here.
    expect(out.rooms[1]).not.toHaveProperty("wall_groups");
    expect(out.total).toEqual(wall.total);
    expect(JSON.stringify(result)).not.toMatch(/_m2?"/);
  });

  it("refuses a split figure that arrives as a raw number", async () => {
    const bad = clone(wall) as { rooms: Array<Record<string, unknown>> };
    bad.rooms[0]!.wall_groups = [{ wall_group: "Group A", net_wall_area: 1.5, face_count: 1 }];
    const { result } = await call("calculate_wall_surface_area", { project_id: P, blueprint_ids: ["bp-a"] }, {
      [`POST /v1/projects/${P}/query/wall-surface-area`]: { body: bad },
    });
    expect(result.isError).toBe(true);
  });
});

// KAMAI_INTEGRITY_TOOLS off (the default, prod at first): the query tools are develop's, inputs
// and answer handling alike, whatever a newer API layer sends.
describe("wall groups, KAMAI_INTEGRITY_TOOLS off", () => {
  it("refuses wall_group as an input or a group key before any request", async () => {
    for (const [name, args] of [
      ["count_elements", { project_id: P, category: "walls", wall_group: ["Group A"] }],
      ["count_elements", { project_id: P, category: "walls", group_by: ["wall_group"] }],
      ["find_elements", { project_id: P, category: "walls", wall_group: ["Group A"] }],
      ["calculate_wall_surface_area", { project_id: P, blueprint_ids: ["bp-a"], wall_group: "Group A" }],
    ] as const) {
      const { result, calls } = await call(name, args, {});
      expect(result.isError, name).toBe(true);
      expect(calls, name).toHaveLength(0);
    }
  });

  it("passes a wall_groups split through untouched, as develop does (no decode, no strip)", async () => {
    const split = clone(wall) as { rooms: Array<Record<string, unknown>> };
    const raw = [{ wall_group: 7, net_wall_area: 1.5, wall_surface_area_m2: 1.5 }];
    split.rooms[0]!.wall_groups = raw;
    const { result } = await call("calculate_wall_surface_area", { project_id: P, blueprint_ids: ["bp-a"] }, {
      [`POST /v1/projects/${P}/query/wall-surface-area`]: { body: split },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    const out = structured<{ rooms: Array<Record<string, unknown>> }>(result);
    expect(out.rooms[0]!.wall_groups).toEqual(raw);
  });

  it("passes a row's wall_group through untouched, as develop does", async () => {
    const rows = clone(select) as { rows: Array<Record<string, unknown>> };
    rows.rows[0]!.wall_group = 7;
    const { result } = await call("find_elements", { project_id: P, category: "walls" }, {
      [`POST /v1/projects/${P}/query/select`]: { body: rows },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
  });
});
