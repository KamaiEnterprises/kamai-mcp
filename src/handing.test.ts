import { afterEach, describe, expect, it, vi } from "vitest";

import aggregate from "./query/__fixtures__/aggregate.json" with { type: "json" };
import select from "./query/__fixtures__/select.json" with { type: "json" };
import { connect, stubApi, structured, type ApiReply } from "./testing/harness.ts";

// Door handing: handing_din on doors, handing_convention on a project.

const P = "proj-1";
const clone = <T>(value: T): T => structuredClone(value);
const summary = { id: P, name: "Tower", description: "", last_modified: 1, handing_convention: "din" };

async function call(name: string, args: Record<string, unknown>, routes: Record<string, ApiReply>) {
  const calls = stubApi(routes);
  const client = await connect({ queryTools: true });
  const result = await client.callTool({ name, arguments: args });
  return { result, calls };
}

afterEach(() => vi.unstubAllGlobals());

describe("update_project handing_convention", () => {
  const route = { [`PATCH /v1/projects/${P}`]: { body: summary } };

  it.each([
    ["din", { handing_convention: "din" }],
    ["us", { handing_convention: "us" }],
    [null, { handing_convention: null }],
  ])("sends %s as given", async (value, body) => {
    const { result, calls } = await call("update_project", { project_id: P, handing_convention: value }, route);
    expect(result.isError).toBeFalsy();
    expect(calls).toEqual([{ method: "PATCH", path: `/v1/projects/${P}`, query: {}, body }]);
  });

  it("leaves it out when not given", async () => {
    const { calls } = await call("update_project", { project_id: P, name: "Tower B" }, route);
    expect(calls[0]!.body).toEqual({ name: "Tower B" });
  });

  it("refuses a value outside us / din before calling the API", async () => {
    for (const value of ["DIN", "eu", "LH"]) {
      const { result, calls } = await call("update_project", { project_id: P, handing_convention: value }, route);
      expect(result.isError, value).toBe(true);
      expect(calls, value).toEqual([]);
    }
  });

  it("returns the project as the API answers it", async () => {
    const { result } = await call("update_project", { project_id: P, handing_convention: "din" }, route);
    expect(structured(result)).toMatchObject({ handing_convention: "din" });
  });
});

describe("handing_din and handing_convention reach the model", () => {
  it("find_elements keeps handing_din on the row and the project's convention", async () => {
    const body = { ...clone(select), handing_convention: "din" };
    const { result } = await call("find_elements", { project_id: P, category: "doors" }, {
      [`POST /v1/projects/${P}/query/select`]: { body },
    });
    const out = structured<{ handing_convention?: string; rows: Array<Record<string, unknown>> }>(result);
    expect(out.handing_convention).toBe("din");
    expect(out.rows[0]).toMatchObject({ handing: "LH", handing_din: "DIN-R" });
  });

  it("count_elements keeps the project's convention", async () => {
    const body = { ...clone(aggregate), handing_convention: "us" };
    const { result } = await call("count_elements", { project_id: P, category: "doors" }, {
      [`POST /v1/projects/${P}/query/aggregate`]: { body },
    });
    expect(structured(result)).toMatchObject({ handing_convention: "us" });
  });

  it("a result without a convention carries none", async () => {
    const { result } = await call("find_elements", { project_id: P, category: "doors" }, {
      [`POST /v1/projects/${P}/query/select`]: { body: clone(select) },
    });
    expect(structured(result)).not.toHaveProperty("handing_convention");
  });
});

describe("descriptions", () => {
  it("name handing_din and the convention where doors and tables are described", async () => {
    const tools = Object.fromEntries((await (await connect({ queryTools: true })).listTools()).tools.map((t) => [t.name, t]));
    expect(tools.find_elements!.description).toContain("`handing_din`");
    expect(tools.find_elements!.description).toContain("LH = DIN-R, RH = DIN-L, LHR = DIN-L, RHR = DIN-R");
    expect(tools.render_table!.description).toContain("handing_convention is 'din'");
    const input = tools.update_project!.inputSchema as { properties: Record<string, { description?: string }> };
    expect(input.properties.handing_convention!.description).toMatch(/null clears it/);
  });
});

describe("project tools", () => {
  it("list_projects carries the project's convention, and no key when it has none", async () => {
    const { result } = await call("list_projects", {}, {
      "GET /v1/me": { body: { uid: "test", app_links: true } },
      "GET /v1/projects": { body: { items: [summary], next_cursor: null } },
    });
    expect(structured<{ projects: object[] }>(result).projects[0]).toMatchObject({ handing_convention: "din" });
    const { result: none } = await call("list_projects", {}, {
      "GET /v1/me": { body: { uid: "test", app_links: true } },
      "GET /v1/projects": { body: { items: [{ ...summary, handing_convention: null }], next_cursor: null } },
    });
    expect(structured<{ projects: object[] }>(none).projects[0]).not.toHaveProperty("handing_convention");
  });

  it("get_project carries the project's convention", async () => {
    const { result } = await call("get_project", { project_id: P }, {
      [`GET /v1/projects/${P}`]: { body: { id: P, name: "Tower", description: "", handing_convention: "us", blueprints: [], jobs: [] } },
    });
    expect(structured(result)).toMatchObject({ handing_convention: "us" });
  });

  it("declare it in the advertised schema", async () => {
    const tools = (await (await connect({ queryTools: true })).listTools()).tools;
    for (const name of ["list_projects", "get_project", "create_project", "update_project"]) {
      expect(JSON.stringify(tools.find((t) => t.name === name)?.outputSchema), name).toContain("handing_convention");
    }
  });
});
