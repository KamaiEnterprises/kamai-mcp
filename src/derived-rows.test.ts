import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError, api } from "./api.ts";
import { connect, errorText, stubApi, structured } from "./testing/harness.ts";

/** Data-integrity phase 1: a wall-surface piece follows its door or window, and a plain
 * surface the derivation split follows the openings on it. The API layer marks those rows
 * read_only (with source_id, the element they follow) and refuses edits to them with
 * reason "derived". list_elements shows the mark; update and move say what to edit. */

const color = { r: 1, g: 2, b: 3, a: 4 };
const page = (features: unknown[]) => ({
  blueprint_id: "bp1",
  name: "Ground",
  project_id: "p1",
  project_name: "Tower",
  state: "ready",
  grid: 2000,
  image: null,
  features,
  total: features.length,
  truncated: false,
  next_cursor: null,
  scale_label: "1:50",
  needs_scale: false,
  scale_unconfirmed: false,
  units: { area: "m²", length: "m" },
});

const DOOR = { i: 0, id: "d1", cls: "opening", name: "Door", folder: "Doors", color, rings: [[0, 0, 1, 1]], area: 1, len: null };
const PIECE = {
  i: 1, id: "p1a", cls: "wall_surface_with_opening", name: "Wall surface with opening", folder: "Wall Surfaces", color,
  lines: [[0, 0, 9, 0]], area: null, len: 0.9, read_only: true, source_id: "d1",
};
const SPLIT = {
  i: 2, id: "f7", cls: "wall_surface", name: "Wall surface", folder: "Wall Surfaces", color,
  lines: [[9, 0, 40, 0]], area: null, len: 3.1, read_only: true, source_id: null,
};
const PLAIN = { i: 3, id: "f8", cls: "wall_surface", name: "Wall surface", folder: "Wall Surfaces", color, lines: [[0, 0, 0, 9]], area: null, len: 0.9 };

describe("derived rows", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  {
    it("list_elements marks read_only rows and their source (flag on)", async () => {
      stubApi({ "GET /v1/projects/p1/blueprints/bp1/geometry": { body: page([DOOR, PIECE, SPLIT, PLAIN]) } });
      const client = await connect({ integrityTools: true });
      for (const include_geometry of [true, false]) {
        const result = await client.callTool({
          name: "list_elements",
          arguments: { blueprint_id: "bp1", project_id: "p1", include_geometry },
        });
        const rows = structured<{ elements: Array<Record<string, unknown>> }>(result).elements;
        expect(rows.map((r) => r.read_only)).toEqual([undefined, true, true, undefined]);
        expect(rows[1]!.source_id).toBe("d1");
        // no key at all on the rows the server does not mark: an unconverted sheet's
        // rows are what they were
        expect(rows[0]).not.toHaveProperty("read_only");
        expect(rows[0]).not.toHaveProperty("source_id");
        expect(rows[2]).not.toHaveProperty("source_id");
        expect(rows[3]).not.toHaveProperty("read_only");
      }
    });
  }

  it("list_elements rows are develop's with the flag off: no read_only, no source_id", async () => {
    stubApi({ "GET /v1/projects/p1/blueprints/bp1/geometry": { body: page([DOOR, PIECE, SPLIT, PLAIN]) } });
    const client = await connect({ integrityTools: false });
    const result = await client.callTool({ name: "list_elements", arguments: { blueprint_id: "bp1", project_id: "p1" } });
    const rows = structured<{ elements: Array<Record<string, unknown>> }>(result).elements;
    for (const row of rows) {
      expect(row).not.toHaveProperty("read_only");
      expect(row).not.toHaveProperty("source_id");
    }
  });

  it("update_elements says what to edit instead of a derived row", async () => {
    stubApi({
      "POST /v1/projects/p1/blueprints/bp1/features": {
        body: {
          applied: true,
          changed: 1,
          ids: ["d1"],
          fields: ["name"],
          refused: [
            { id: "p1a", reason: "derived", source_id: "d1" },
            { id: "f7", reason: "derived", source_id: null },
          ],
        },
      },
    });
    const client = await connect({ integrityTools: true });
    const result = await client.callTool({
      name: "update_elements",
      arguments: { blueprint_id: "bp1", project_id: "p1", ids: ["d1", "p1a", "f7"], name: "Kitchen door" },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    const refused = structured<{ refused: Array<Record<string, unknown>> }>(result).refused;
    expect(refused[0]).toMatchObject({ id: "p1a", reason: "derived", source_id: "d1" });
    expect(String(refused[0]!.detail)).toMatch(/follows its door or window/);
    expect(String(refused[0]!.detail)).toMatch(/can be edited instead/);
    expect(String(refused[0]!.detail)).toContain("d1");
    expect(String(refused[1]!.detail)).toMatch(/follows the doors and windows on it/);
  });

  it("move_elements says the same", async () => {
    stubApi({
      "POST /v1/projects/p1/blueprints/bp1/move": {
        body: {
          applied: false,
          moved: 0,
          parent_id: "fold",
          ids: [],
          unknown: [],
          refused: [{ id: "p1a", reason: "derived", source_id: "d1" }, { id: "root", reason: "root" }],
        },
      },
    });
    const client = await connect({ integrityTools: true });
    const result = await client.callTool({
      name: "move_elements",
      arguments: { blueprint_id: "bp1", project_id: "p1", ids: ["p1a", "root"], parent_id: "fold" },
    });
    const refused = structured<{ refused: Array<Record<string, unknown>> }>(result).refused;
    expect(String(refused[0]!.detail)).toMatch(/follows its door or window/);
    // the other reasons are not touched
    expect(refused[1]).toEqual({ id: "root", reason: "root" });
  });

  it("turns a whole-call derived refusal into the same sentence", async () => {
    stubApi({
      "POST /v1/projects/p1/blueprints/bp1/features": {
        status: 409,
        body: { code: "invalid_request", reason: "derived", detail: "internal words" },
      },
    });
    const client = await connect({ integrityTools: true });
    const result = await client.callTool({
      name: "update_elements",
      arguments: { blueprint_id: "bp1", project_id: "p1", ids: ["p1a"], name: "x" },
    });
    expect(result.isError).toBe(true);
    expect(errorText(result)).toMatch(/can be edited instead/);
    expect(errorText(result)).not.toContain("internal words");
  });

  it("leaves an unconverted sheet's update result as it was", async () => {
    const body = { applied: true, changed: 1, ids: ["w1"], fields: ["name"] };
    stubApi({ "POST /v1/projects/p1/blueprints/bp1/features": { body } });
    const client = await connect({ integrityTools: true });
    const result = await client.callTool({
      name: "update_elements",
      arguments: { blueprint_id: "bp1", project_id: "p1", ids: ["w1"], name: "x" },
    });
    expect(structured(result)).toEqual(body);
  });
});

// KAMAI_INTEGRITY_TOOLS off (the default, prod at first): answers and refusals are handled as
// develop handles them, whatever a newer API layer sends.
describe("derived rows and refusals, KAMAI_INTEGRITY_TOOLS off", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns update_elements and move_elements answers untouched, refused rows included", async () => {
    const patched = {
      applied: true,
      changed: 1,
      ids: ["d1"],
      fields: ["name"],
      refused: [{ id: "p1a", reason: "derived", source_id: "d1" }],
    };
    const moved = { applied: false, moved: 0, parent_id: "fold", ids: [], unknown: [], refused: [{ id: "p1a", reason: "derived", source_id: "d1" }] };
    stubApi({
      "POST /v1/projects/p1/blueprints/bp1/features": { body: patched },
      "POST /v1/projects/p1/blueprints/bp1/move": { body: moved },
    });
    const client = await connect({ integrityTools: false });
    const update = await client.callTool({
      name: "update_elements",
      arguments: { blueprint_id: "bp1", project_id: "p1", ids: ["d1", "p1a"], name: "x" },
    });
    expect(structured(update)).toEqual(patched);
    const move = await client.callTool({
      name: "move_elements",
      arguments: { blueprint_id: "bp1", project_id: "p1", ids: ["p1a"], parent_id: "fold" },
    });
    expect(structured(move)).toEqual(moved);
  });

  it("words a derived refusal as develop does: the reason is not read", async () => {
    const texts: string[] = [];
    for (const body of [
      { code: "invalid_request", reason: "derived", detail: "internal words" },
      { code: "invalid_request", detail: "internal words" },
    ]) {
      stubApi({ "POST /v1/projects/p1/blueprints/bp1/features": { status: 409, body } });
      const client = await connect({ integrityTools: false });
      const result = await client.callTool({
        name: "update_elements",
        arguments: { blueprint_id: "bp1", project_id: "p1", ids: ["p1a"], name: "x" },
      });
      expect(result.isError).toBe(true);
      texts.push(errorText(result));
      vi.unstubAllGlobals();
    }
    expect(texts[0]).toBe(texts[1]);
    expect(texts[0]).not.toMatch(/can be edited instead/);
  });

  it("parses a refusal exactly as develop: a {code, message} body or a nested reason changes nothing", async () => {
    const thrown = async (status: number, body: unknown) => {
      stubApi({ "POST /v1/projects/p1/blueprints/bp1/features": { status, body } });
      try {
        await api.patchFeatures({ token: "t" } as never, "p1", "bp1", { ids: ["x"], name: "y" });
      } catch (err) {
        return err as ApiError;
      } finally {
        vi.unstubAllGlobals();
      }
      throw new Error("no refusal");
    };
    for (const status of [400, 409, 422]) {
      const plain = await thrown(status, {});
      for (const body of [
        { code: "width_out_of_range", message: "too wide" },
        { detail: { code: "wrong_class", message: "not an opening", reason: "wrong_class" } },
        { detail: { error: "legacy_sheet", message: "not converted" } },
        { reason: "derived" },
      ]) {
        const err = await thrown(status, body);
        const develop = typeof (body as { code?: unknown }).code === "string" ? (body as { code: string }).code : plain.code;
        // develop's parse: only a top-level string `code` and a string `detail` are read
        expect(err.code, JSON.stringify(body)).toBe(develop);
        expect(err.detail, JSON.stringify(body)).toBeUndefined();
        expect(err.details, JSON.stringify(body)).not.toHaveProperty("reason");
        expect(err.message, JSON.stringify(body)).toBe(new ApiError(develop, status, {}, { route: "patchFeatures" }).message);
      }
    }
  });
});
