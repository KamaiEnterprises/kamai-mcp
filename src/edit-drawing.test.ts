import { afterEach, describe, expect, it, vi } from "vitest";

import { connect, errorText, stubApi, structured } from "./testing/harness.ts";

afterEach(() => vi.unstubAllGlobals());

const BP = "/v1/projects/p1/blueprints/bp1";

const edited = {
  applied: true,
  batch_id: "20261022T150000Z.ab12",
  blueprint_id: "bp1",
  project_id: "p1",
  frame: "m",
  created: [{ ref: "n1", type: "point", name: "Drain", folder_ref: "f9" }],
  created_count: 1,
  deleted: [],
  changed: [],
  unknown: [],
  app_url: "https://app.kamai.io/projects/p1/bp1",
};

async function call(name: string, args: Record<string, unknown>, routes: Parameters<typeof stubApi>[0]) {
  const calls = stubApi(routes);
  const client = await connect({ queryTools: true });
  const result = await client.callTool({ name, arguments: args });
  return { result, calls };
}

describe("edit_drawing", () => {
  it("sends the ops as they are to the MCP features/edit route and answers its batch", async () => {
    const ops = [{ op: "create", type: "point", geom: { type: "Point", coordinates: [5, 5] }, name: "Drain" }];
    const { result, calls } = await call(
      "edit_drawing",
      { blueprint_id: "bp1", project_id: "p1", ops, folder_name: "Drains" },
      { [`POST ${BP}/features/edit`]: { body: edited } },
    );
    expect(result.isError).toBeFalsy();
    expect(calls).toEqual([
      { method: "POST", path: `${BP}/features/edit`, query: {}, body: { ops, folder_name: "Drains" } },
    ]);
    expect(structured(result)).toMatchObject({ applied: true, batch_id: edited.batch_id });
  });

  it("refuses a misspelt op key before calling the API", async () => {
    const { result, calls } = await call(
      "edit_drawing",
      { blueprint_id: "bp1", project_id: "p1", ops: [{ op: "create", typ: "point" }] },
      {},
    );
    expect(result.isError).toBe(true);
    expect(calls).toEqual([]);
  });

  it("passes the edit route's refusal to the model", async () => {
    const { result } = await call(
      "edit_drawing",
      { blueprint_id: "bp1", project_id: "p1", ops: [{ op: "delete", refs: ["x"] }] },
      { [`POST ${BP}/features/edit`]: { status: 422, body: { code: "invalid_request", detail: "op 0: the point lies outside the page" } } },
    );
    expect(result.isError).toBe(true);
    expect(errorText(result)).toContain("outside the page");
  });
});

describe("undo_edit", () => {
  it("undoes the named batch and answers what it reverted", async () => {
    const undone = { applied: true, batch_id: "u1", undoes: edited.batch_id, status: "undone", blueprint_id: "bp1",
      removed: 1, restored: 0, removed_refs: ["n1"], restored_refs: [], kept: [] };
    const { result, calls } = await call(
      "undo_edit",
      { blueprint_id: "bp1", project_id: "p1", batch_id: edited.batch_id },
      { [`POST ${BP}/features/undo`]: { body: undone } },
    );
    expect(calls.map((c) => [c.method, c.path, c.body])).toEqual([
      ["POST", `${BP}/features/undo`, { batch_id: edited.batch_id }],
    ]);
    expect(structured(result)).toMatchObject({ undoes: edited.batch_id, removed_refs: ["n1"] });
  });

  it("without a batch_id only lists the sheet's recent edits", async () => {
    const { result, calls } = await call(
      "undo_edit",
      { blueprint_id: "bp1", project_id: "p1" },
      { [`GET ${BP}/features/batches`]: { body: { blueprint_id: "bp1", batches: [{ batch_id: edited.batch_id }] } } },
    );
    expect(calls.map((c) => [c.method, c.path])).toEqual([["GET", `${BP}/features/batches`]]);
    expect(structured(result)).toMatchObject({ batches: [{ batch_id: edited.batch_id }] });
  });
});

describe("get_geometry", () => {
  it("asks the edit-frame geometry route by ids, names and words", async () => {
    const { result, calls } = await call(
      "get_geometry",
      { blueprint_id: "bp1", project_id: "p1", refs: ["room1"], names: ["Kitchen"], q: "WC" },
      { [`GET ${BP}/edit-geometry`]: { body: { blueprint_id: "bp1", frame: "m", features: [{ ref: "room1" }], missing: [] } } },
    );
    expect(result.isError).toBeFalsy();
    expect(calls[0]).toMatchObject({ method: "GET", path: `${BP}/edit-geometry`, query: { refs: "room1", names: "Kitchen", q: "WC" } });
  });
});

describe("hints", () => {
  it("marks both edit tools destructive and get_geometry read-only", async () => {
    stubApi({});
    const client = await connect({ queryTools: true });
    const tools = Object.fromEntries((await client.listTools()).tools.map((t) => [t.name, t]));
    for (const name of ["edit_drawing", "undo_edit"]) {
      expect(tools[name]!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false });
    }
    expect(tools.get_geometry!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });

  it("are not advertised with the query tools off", async () => {
    stubApi({});
    const client = await connect({ queryTools: false });
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const name of ["edit_drawing", "undo_edit", "get_geometry"]) expect(names).not.toContain(name);
  });
});
