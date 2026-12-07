import { afterEach, describe, expect, it, vi } from "vitest";

import { COPILOT_USER_AGENT, clientFamily } from "./config.ts";
import { RESULT_BUDGET, TEXT_BYTES, hostCost, hostRoom, resultCost } from "./query/budget.ts";
import { projectCursor } from "./query/list-blueprints.ts";
import { connect, errorText, stubApi, structured } from "./testing/harness.ts";

afterEach(() => vi.unstubAllGlobals());

const project = (id: string, blueprints: number) => ({
  id,
  name: `Project ${id}`,
  description: "",
  last_modified: 1,
  blueprints: Array.from({ length: blueprints }, (_, i) => ({ id: `${id}-bp${i}`, name: `Sheet ${i}`, ready: i % 2 === 0 })),
});

const detail = {
  id: "p1",
  name: "Eval Tower",
  description: "",
  blueprints: [
    { id: "bpA", name: "Ground Floor", ready: true },
    { id: "bpB", name: "First Floor", ready: true },
  ],
  jobs: [],
};

const inventoryEntry = (id: string, name: string) => ({
  blueprint_id: id,
  name,
  state: "ready",
  status: "indexed",
  has_scale: true,
  scale_label: "1:50",
  scale_unconfirmed: false,
  units: "metric",
  discipline: "A",
  words: 120,
  classes: {
    opening: { count: 9, sub_classes: { "single swing door": 3, window: 6 }, folders: { Doors: 3, Windows: 6 } },
    wall: { count: 4, sub_classes: { "(none)": 4 }, folders: { "Type 1": 2, "Type 2": 2 } },
  },
  single_swing_doors: { total: 3, with_handing: 1 },
});

type Out = {
  projects: Array<{ project_id: string; project_name: string; blueprints: Array<Record<string, unknown>> }>;
  count: number;
  next_cursor: string | null;
  notes: string[];
  language_sample?: string;
  truncated?: boolean;
};

describe("list_blueprints", () => {
  it("lists every project by name and count, then their blueprints in one request, grouped by project", async () => {
    const calls = stubApi({ "GET /v1/projects": { body: { items: [project("p1", 2), project("p2", 1)], next_cursor: "c2" } } });
    const client = await connect({ queryTools: false });
    const result = await client.callTool({ name: "list_blueprints", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ method: "GET", path: "/v1/projects", query: { limit: "200", include: "blueprint_count" } });
    expect(calls[1]).toMatchObject({ method: "GET", path: "/v1/projects", query: { include: "blueprints", project_ids: "p1,p2" } });
    expect(calls[1]!.query).not.toHaveProperty("cursor");
    const out = structured<Out>(result);
    expect(out.projects.map((p) => p.project_id)).toEqual(["p1", "p2"]);
    expect(out.projects[0]!.blueprints[0]).toEqual({ blueprint_id: "p1-bp0", name: "Sheet 0", ready: true });
    expect(out.count).toBe(3);
    expect(out.next_cursor).toBe("c2");
  });

  it("names light (not analysed) blueprints of a pick-pages upload and says not to wait for them", async () => {
    const items = [{
      ...project("p1", 0),
      blueprints: [
        { id: "l1", name: "(1) Set", ready: false, analysis: "light" },
        { id: "q1", name: "(2) Set", ready: false, analysis: "queued" },
        { id: "f1", name: "(3) Set", ready: true, analysis: "full" },
        { id: "n1", name: "Plan", ready: true, analysis: null },
      ],
    }];
    stubApi({ "GET /v1/projects": { body: { items, next_cursor: null } } });
    const client = await connect({ queryTools: false });
    const out = structured<Out>(await client.callTool({ name: "list_blueprints", arguments: {} }));
    expect(out.projects[0]!.blueprints).toEqual([
      { blueprint_id: "l1", name: "(1) Set", ready: false, analysis: "light" },
      { blueprint_id: "q1", name: "(2) Set", ready: false, analysis: "queued" },
      { blueprint_id: "f1", name: "(3) Set", ready: true },
      { blueprint_id: "n1", name: "Plan", ready: true },
    ]);
    expect(out.notes.some((n) => n.includes("not analysed") && n.includes("Waiting alone does not change that"))).toBe(true);
  });

  it("adds no light note when no blueprint is light", async () => {
    stubApi({ "GET /v1/projects": { body: { items: [project("p1", 2)], next_cursor: null } } });
    const client = await connect({ queryTools: false });
    const out = structured<Out>(await client.callTool({ name: "list_blueprints", arguments: {} }));
    expect(out.notes.some((n) => n.includes("not analysed"))).toBe(false);
  });

  it("reads an empty project_id as none, and lists every project", async () => {
    // Models sent {"project_id": ""} to mean "every project", and the refusal cost a
    // round trip.
    const calls = stubApi({ "GET /v1/projects": { body: { items: [project("p1", 1)], next_cursor: null } } });
    const client = await connect({ queryTools: true });
    const result = await client.callTool({ name: "list_blueprints", arguments: { project_id: "" } });
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(calls.map((c) => c.path)).toEqual(["/v1/projects", "/v1/projects"]);
    expect(structured<Out>(result).projects.map((p) => p.project_id)).toEqual(["p1"]);
  });

  it("passes the cursor through", async () => {
    const calls = stubApi({ "GET /v1/projects": { body: { items: [], next_cursor: null } } });
    const client = await connect({ queryTools: false });
    await client.callTool({ name: "list_blueprints", arguments: { cursor: "c2" } });
    expect(calls[0]!.query.cursor).toBe("c2");
  });

  it("reads one project with one request", async () => {
    const calls = stubApi({ "GET /v1/projects/p1": { body: detail } });
    const client = await connect({ queryTools: false });
    const result = await client.callTool({ name: "list_blueprints", arguments: { project_id: "p1" } });
    const out = structured<Out>(result);
    expect(calls.map((c) => c.path)).toEqual(["/v1/projects/p1"]);
    expect(out.projects).toEqual([
      {
        project_id: "p1",
        project_name: "Eval Tower",
        blueprints: [
          { blueprint_id: "bpA", name: "Ground Floor", ready: true },
          { blueprint_id: "bpB", name: "First Floor", ready: true },
        ],
      },
    ]);
    expect(out.next_cursor).toBeNull();
  });

  it("refuses include_inventory as an unknown key when the query tools are off", async () => {
    const calls = stubApi({});
    const client = await connect({ queryTools: false });
    const result = await client.callTool({ name: "list_blueprints", arguments: { project_id: "p1", include_inventory: true } });
    expect(result.isError).toBe(true);
    expect(errorText(result)).toMatch(/Unrecognized key/);
    expect(calls).toHaveLength(0);
  });

  it("adds the inventory and the language sample when asked, in parallel", async () => {
    const calls = stubApi({
      "GET /v1/projects/p1": { body: detail },
      "GET /v1/projects/p1/inventory": {
        body: {
          project_id: "p1",
          project_name: "Eval Tower",
          language_sample: "מטבח KITCHEN CONCRETE",
          blueprints: [inventoryEntry("bpA", "Ground Floor")],
        },
      },
    });
    const client = await connect({ queryTools: true });
    const result = await client.callTool({ name: "list_blueprints", arguments: { project_id: "p1", include_inventory: true } });
    expect(result.isError).toBeFalsy();
    expect(calls.map((c) => c.path).sort()).toEqual(["/v1/projects/p1", "/v1/projects/p1/inventory"]);
    const out = structured<Out>(result);
    expect(out.language_sample).toContain("מטבח");
    const [a, b] = out.projects[0]!.blueprints;
    expect(a!.inventory).toMatchObject({ has_scale: true, units: "metric", single_swing_doors: { total: 3, with_handing: 1 } });
    expect(a!.inventory).not.toHaveProperty("blueprint_id");
    expect(b).not.toHaveProperty("inventory");
    // A blueprint the inventory did not cover is unknown, not empty.
    expect(out.notes.join(" ")).toMatch(/unknown here, not absent/);
  });

  it("passes a never-processed blueprint through as unknown, never as empty", async () => {
    // Roof came back `ready, classes: {}` and every model run called it empty.
    // inventory.json is the API's real answer for the Eval Tower fixture, whose Roof was
    // never processed.
    const fixture = (await import("./query/__fixtures__/inventory.json", { with: { type: "json" } })).default;
    const tower = {
      ...detail,
      id: fixture.project_id,
      blueprints: fixture.blueprints.map((b) => ({ id: b.blueprint_id, name: b.name, ready: true })),
    };
    stubApi({
      [`GET /v1/projects/${fixture.project_id}`]: { body: tower },
      [`GET /v1/projects/${fixture.project_id}/inventory`]: { body: fixture },
    });
    const client = await connect({ queryTools: true });
    const result = await client.callTool({
      name: "list_blueprints",
      arguments: { project_id: fixture.project_id, include_inventory: true },
    });
    expect(result.isError, errorText(result)).toBeFalsy();
    const roof = structured<Out>(result).projects[0]!.blueprints.find((b) => b.name === "Roof")!;
    expect(roof.inventory).toMatchObject({ status: "not_indexed", state: "not_processed", classes: null, words: null });
    expect(String((roof.inventory as { note: string }).note)).toMatch(/unknown, not empty/);
    const tools = (await client.listTools()).tools;
    expect(tools.find((t) => t.name === "list_blueprints")!.description).toMatch(/not_indexed[^.]*UNKNOWN, never empty/);
  });

  it("refuses include_inventory without a project", async () => {
    const calls = stubApi({});
    const client = await connect({ queryTools: true });
    const result = await client.callTool({ name: "list_blueprints", arguments: { include_inventory: true } });
    expect(result.isError).toBe(true);
    expect(errorText(result)).toBe("include_inventory needs project_id.");
    expect(calls).toHaveLength(0);
  });

  /** The API layer: blueprint_count from the list, blueprints of project_ids in list order (no limit, no cursor) or of the page. */
  const accountApi = (all: ReturnType<typeof project>[]) =>
    stubApi({
      "GET /v1/projects": (call) => {
        const limit = Number(call.query.limit);
        const counts = call.query.include === "blueprint_count";
        const ids = call.query.project_ids ? new Set(call.query.project_ids.split(",")) : null;
        const window = ids ? all.filter((p) => ids.has(p.id)) : all.slice(0, limit);
        const items = window.map((p) =>
          counts ? { ...p, blueprints: undefined, blueprint_count: p.blueprints.length || undefined } : p,
        );
        return { body: { items, next_cursor: !ids && limit < all.length ? `after-${limit}` : null } };
      },
    });
  type NamesOut = Omit<Out, "projects"> & { projects: Array<Out["projects"][number] & { blueprint_count?: number }> };
  const read = (calls: Array<{ query: Record<string, string> }>) => calls.filter((c) => c.query.include === "blueprints");

  it("names and counts first; the projects that fit get their blueprints, and the rest stay by name and count", async () => {
    const all = Array.from({ length: 94 }, (_, i) => project(`p${i}`, 40));
    const calls = accountApi(all);
    const client = await connect({ queryTools: false }, { userAgent: COPILOT_USER_AGENT });
    const result = await client.callTool({ name: "list_blueprints", arguments: {} });
    expect(result.isError, errorText(result)).toBeFalsy();
    const out = structured<NamesOut>(result);
    expect(calls.map((c) => c.query.include)).toEqual(["blueprint_count", "blueprints"]);
    expect(out.projects.map((p) => p.project_id)).toEqual(all.map((p) => p.id));
    const shown = out.projects.filter((p) => p.blueprints.length);
    expect(shown.length).toBeGreaterThan(0);
    expect(read(calls)[0]!.query.project_ids!.split(",")).toEqual(shown.map((p) => p.project_id));
    expect(shown.every((p) => p.blueprints.length === 40 && !("blueprint_count" in p))).toBe(true);
    const unread = out.projects.filter((p) => !p.blueprints.length);
    expect(unread.every((p) => p.blueprint_count === 40)).toBe(true);
    expect(out.count).toBe(3760);
    expect(out.next_cursor).toBeNull();
    expect(out.truncated).toBe(true);
    expect(out.notes.join(" ")).toMatch(
      new RegExp(`${unread.length} of the 94 project\\(s\\) here are listed by name and blueprint_count only \\(${unread.length * 40} blueprint\\(s\\) in all\\).*list_blueprints with a project's project_id`),
    );
    expect(resultCost(result.structuredContent)).toBeLessThanOrEqual(RESULT_BUDGET);
  });

  it("passes over a heavy project and still lists the blueprints of the ones after it", async () => {
    const all = [project("p0", 3), project("p1", 3000), project("p2", 2)];
    const calls = accountApi(all);
    const client = await connect({ queryTools: false }, { userAgent: "claude-code/2.1.322 (sdk-cli)" });
    const out = structured<NamesOut>(await client.callTool({ name: "list_blueprints", arguments: {} }));
    expect(read(calls)[0]!.query.project_ids).toBe("p0,p2");
    expect(out.projects.map((p) => [p.project_id, p.blueprints.length, p.blueprint_count])).toEqual([
      ["p0", 3, undefined], ["p1", 0, 3000], ["p2", 2, undefined],
    ]);
    expect(out.count).toBe(3005);
  });

  it("keeps each sheet's checked app_url on its row of a mixed page, and the estimate counts it", async () => {
    const sheetId = (p: number, i: number) => `00000000-0000-4000-${String(p).padStart(4, "0")}-${String(i).padStart(12, "0")}`;
    const all = Array.from({ length: 60 }, (_, p) => ({
      ...project(`p${p}`, 0),
      blueprints: Array.from({ length: 12 }, (_, i) => ({
        id: sheetId(p, i),
        name: `A-${100 + i} ${"Level floor plan ".repeat(3).slice(0, 40)}`,
        ready: true,
        app_url: i === 0 ? `https://app.kamai.io/projects/other/${sheetId(p, i)}` : `https://app.kamai.io/projects/p${p}/${sheetId(p, i)}?plans=0`,
      })),
    }));
    for (const userAgent of ["claude-code/2.1.322 (sdk-cli)", COPILOT_USER_AGENT]) {
      const calls = accountApi(all);
      const client = await connect({ queryTools: false }, { userAgent });
      const result = await client.callTool({ name: "list_blueprints", arguments: {} });
      const out = structured<NamesOut>(result);
      const shown = out.projects.filter((p) => p.blueprints.length);
      expect(shown.length, userAgent).toBeGreaterThan(0);
      expect(shown.length, userAgent).toBeLessThan(all.length);
      expect(read(calls)[0]!.query.project_ids!.split(","), userAgent).toEqual(shown.map((p) => p.project_id));
      for (const p of shown) {
        expect(p.blueprints[0]).not.toHaveProperty("app_url");
        expect(p.blueprints.slice(1).map((b) => b.app_url)).toEqual(
          all.find((a) => a.id === p.project_id)!.blueprints.slice(1).map((b) => b.app_url),
        );
      }
      if (userAgent === COPILOT_USER_AGENT) expect(resultCost(result.structuredContent)).toBeLessThanOrEqual(RESULT_BUDGET);
      else expect(Buffer.byteLength((result.content as Array<{ text: string }>).map((c) => c.text).join(""))).toBeLessThanOrEqual(TEXT_BYTES);
    }
  });

  it("a project whose id is not of the API layer's id shape stays by name and count, and is never asked for by project_ids", async () => {
    const all = [project("p0", 2), { ...project("p1", 2), id: "p1.odd/id" }, project("p2", 1)];
    const calls = accountApi(all);
    const client = await connect({ queryTools: false });
    const result = await client.callTool({ name: "list_blueprints", arguments: {} });
    expect(result.isError, errorText(result)).toBeFalsy();
    const out = structured<NamesOut>(result);
    expect(read(calls)[0]!.query.project_ids).toBe("p0,p2");
    expect(out.projects.map((p) => [p.project_id, p.blueprints.length, p.blueprint_count])).toEqual([
      ["p0", 2, undefined], ["p1.odd/id", 0, 2], ["p2", 1, undefined],
    ]);
  });

  it("an account that fits whole is listed whole: no note, no truncated, the names page's cursor", async () => {
    const all = Array.from({ length: 3 }, (_, i) => project(`p${i}`, 2));
    accountApi(all);
    const client = await connect({ queryTools: false }, { userAgent: "claude-code/2.1.322 (sdk-cli)" });
    const out = structured<NamesOut>(await client.callTool({ name: "list_blueprints", arguments: {} }));
    expect(out).toEqual({
      projects: all.map((p) => ({ project_id: p.id, project_name: p.name, blueprints: p.blueprints.map((b) => ({ blueprint_id: b.id, name: b.name, ready: b.ready })) })),
      count: 6,
      next_cursor: null,
      notes: [],
    });
  });

  it("a count unknown on the names page: count sums the known ones, and the note calls it a floor, not the total", async () => {
    const all = [project("p0", 2), project("p1", 3000), project("p2", 3000)];
    stubApi({
      "GET /v1/projects": (call) => {
        const ids = call.query.project_ids ? new Set(call.query.project_ids.split(",")) : null;
        const items = ids
          ? all.filter((p) => ids.has(p.id))
          : all.map((p) => ({ ...p, blueprints: undefined, blueprint_count: p.id === "p1" ? undefined : p.blueprints.length }));
        return { body: { items, next_cursor: null } };
      },
    });
    const client = await connect({ queryTools: false }, { userAgent: "claude-code/2.1.322 (sdk-cli)" });
    const out = structured<NamesOut>(await client.callTool({ name: "list_blueprints", arguments: {} }));
    expect(out.projects.map((p) => [p.project_id, p.blueprints.length, p.blueprint_count])).toEqual([
      ["p0", 2, undefined], ["p1", 0, undefined], ["p2", 0, 3000],
    ]);
    expect(out.count).toBe(3002);
    expect(out.notes.join(" ")).toContain("(at least 3000 blueprint(s))");
    expect(out.notes.join(" ")).not.toContain("in all");
  });

  it("when no project fits, the names page alone, with no second request", async () => {
    const all = Array.from({ length: 5 }, (_, i) => project(`p${i}`, 3000));
    const calls = accountApi(all);
    const client = await connect({ queryTools: false }, { userAgent: COPILOT_USER_AGENT });
    const out = structured<NamesOut>(await client.callTool({ name: "list_blueprints", arguments: {} }));
    expect(calls).toHaveLength(1);
    expect(out.projects.every((p) => p.blueprint_count === 3000 && p.blueprints.length === 0)).toBe(true);
    expect(out.notes.join(" ")).toMatch(/Projects are listed by name and blueprint_count only \(5 project\(s\), 15000 blueprint\(s\) in all\)/);
  });

  it("a later page is named by the cursor in the names request only", async () => {
    const all = Array.from({ length: 3 }, (_, i) => project(`p${i}`, 1));
    const calls = accountApi(all);
    const client = await connect({ queryTools: false });
    await client.callTool({ name: "list_blueprints", arguments: { cursor: "c2" } });
    expect(calls[0]!.query).toMatchObject({ include: "blueprint_count", cursor: "c2" });
    expect(calls[1]!.query).not.toHaveProperty("cursor");
  });

  // TRANSITIONAL: remove with the fallback in names-first.ts.
  it("counts the blueprints itself when the API layer does not know include=blueprint_count yet", async () => {
    const all = Array.from({ length: 94 }, (_, i) => project(`p${i}`, 40));
    const calls = stubApi({
      "GET /v1/projects": (call) =>
        call.query.include === "blueprint_count"
          ? { status: 400, body: { type: "about:blank", title: "Bad Request", status: 400, code: "invalid_request", detail: "Unknown include: ['blueprint_count']" } }
          : { body: { items: all.slice(0, Number(call.query.limit)), next_cursor: null } },
    });
    const client = await connect({ queryTools: false }, { userAgent: COPILOT_USER_AGENT });
    const result = await client.callTool({ name: "list_blueprints", arguments: {} });
    expect(result.isError, errorText(result)).toBeFalsy();
    const out = structured<NamesOut>(result);
    expect(calls.map((c) => c.query.include)).toEqual(["blueprint_count", "blueprints", "blueprint_count", "blueprints"]);
    expect(read(calls).map((c) => c.query.limit)).toEqual(["50", "50"]);
    expect(calls.every((c) => !("project_ids" in c.query))).toBe(true);
    expect(out.projects).toHaveLength(50);
    expect(out.projects.every((p) => p.blueprint_count === 40 && p.blueprints.length === 0)).toBe(true);
    expect(out.count).toBe(2000);
  });

  // TRANSITIONAL: remove with the fallback in names-first.ts.
  it("lists as before when the API layer answers project_ids with projects it was not asked for", async () => {
    const all = [project("p0", 3000), project("p1", 2)];
    const calls = stubApi({
      "GET /v1/projects": (call) => {
        const counts = call.query.include === "blueprint_count";
        const items = all.slice(0, Number(call.query.limit)).map((p) => (counts ? { ...p, blueprints: undefined, blueprint_count: p.blueprints.length } : p));
        return { body: { items, next_cursor: null } };
      },
    });
    const client = await connect({ queryTools: false }, { userAgent: COPILOT_USER_AGENT });
    const out = structured<NamesOut>(await client.callTool({ name: "list_blueprints", arguments: {} }));
    expect(calls.map((c) => [c.query.include, c.query.limit])).toEqual([
      ["blueprint_count", "200"], ["blueprints", "1"], ["blueprints", "50"], ["blueprint_count", "200"],
    ]);
    expect(out.projects.map((p) => [p.project_id, p.blueprints.length, p.blueprint_count])).toEqual([["p0", 0, 3000], ["p1", 0, 2]]);
  });

  it("leaves blueprint_count out, never 0, when the API layer gives no count", async () => {
    const all = Array.from({ length: 94 }, (_, i) => project(`p${i}`, 40));
    stubApi({
      "GET /v1/projects": (call) => {
        if (call.query.include === "blueprint_count") return { body: { items: all.map((p) => ({ ...p, blueprints: undefined })), next_cursor: null } };
        const ids = new Set((call.query.project_ids ?? "").split(","));
        return { body: { items: all.filter((p) => ids.has(p.id)), next_cursor: null } };
      },
    });
    const client = await connect({ queryTools: false }, { userAgent: COPILOT_USER_AGENT });
    const out = structured<NamesOut>(await client.callTool({ name: "list_blueprints", arguments: {} }));
    expect(out.projects.every((p) => !("blueprint_count" in p))).toBe(true);
    const unread = out.projects.filter((p) => !p.blueprints.length).length;
    expect(unread).toBeGreaterThan(0);
    expect(out.count).toBe((94 - unread) * 40);
    expect(out.notes.join(" ")).toMatch(new RegExp(`blueprints of ${unread} project\\(s\\) is unknown here, not zero`));
  });

  it("does not take Claude Code for claude.ai: its User-Agent as our dev service logged it", () => {
    expect(clientFamily("claude-code/2.1.322 (sdk-cli)")).toBe("other");
    expect(clientFamily("Claude-User")).toBe("claude");
  });

  it("holds a client outside the measured hosts to TEXT_BYTES, a measured host to RESULT_BUDGET", async () => {
    const all = Array.from({ length: 20 }, (_, i) => project(`p${i}`, 30));
    let most = 0;
    for (const [userAgent, small] of [["claude-code/2.1.322 (sdk-cli)", true], ["openai-mcp/1.0.0", true], ["Claude-User", false], [COPILOT_USER_AGENT, false]] as const) {
      accountApi(all);
      const client = await connect({ queryTools: false }, { userAgent });
      const result = await client.callTool({ name: "list_blueprints", arguments: {} });
      const out = structured<NamesOut>(result);
      expect(out.projects).toHaveLength(20);
      expect(out.count, userAgent).toBe(600);
      const shown = out.projects.filter((p) => p.blueprints.length === 30).length;
      if (small) {
        most = Math.max(most, shown);
        expect(Buffer.byteLength(JSON.stringify(result.structuredContent), "utf8")).toBeLessThanOrEqual(TEXT_BYTES);
      } else {
        expect(shown, userAgent).toBeGreaterThan(most);
        expect(resultCost(result.structuredContent)).toBeLessThanOrEqual(RESULT_BUDGET);
      }
    }
  });

  it("asks for a smaller names page when even the names do not fit, so the cursor stays exact", async () => {
    const all = Array.from({ length: 200 }, (_, i) => ({ ...project(`p${i}`, 1), name: `Project ${i} ${"x".repeat(700)}` }));
    const calls = accountApi(all);
    const client = await connect({ queryTools: false }, { userAgent: "claude-code/2.1.322 (sdk-cli)" });
    const result = await client.callTool({ name: "list_blueprints", arguments: {} });
    const out = structured<NamesOut>(result);
    expect(calls.map((c) => c.query.include)).toEqual(["blueprint_count", "blueprint_count"]);
    const limit = Number(calls[1]!.query.limit);
    expect(limit).toBeLessThan(200);
    expect(out.projects).toHaveLength(limit);
    expect(out.next_cursor).toBe(`after-${limit}`);
    expect(Buffer.byteLength(JSON.stringify(result.structuredContent), "utf8")).toBeLessThanOrEqual(TEXT_BYTES);
    expect(out.notes.join(" ")).toMatch(/next_cursor continues/);
  });

  it("a project that fits whole is answered byte for byte as before paging", async () => {
    const url = (id: string) => `https://app.kamai.io/projects/p1/${id}`;
    const sheets = [
      { id: "bpA", name: "Ground Floor", ready: true, app_url: url("bpA") },
      { id: "bpB", name: "First Floor", ready: false, analysis: "light", app_url: url("bpB") },
    ];
    const { blueprint_id: _id, name: _name, ...contents } = inventoryEntry("bpA", "Ground Floor");
    for (const userAgent of ["claude-code/2.1.322 (sdk-cli)", "Claude-User", COPILOT_USER_AGENT]) {
      for (const withInventory of [false, true]) {
        stubApi({
          "GET /v1/projects/p1": { body: { ...detail, blueprints: sheets } },
          "GET /v1/projects/p1/inventory": {
            body: { project_id: "p1", project_name: "Eval Tower", language_sample: "KITCHEN", blueprints: [inventoryEntry("bpA", "Ground Floor")] },
          },
        });
        const client = await connect({ queryTools: true }, { userAgent });
        const result = await client.callTool({
          name: "list_blueprints",
          arguments: withInventory ? { project_id: "p1", include_inventory: true } : { project_id: "p1" },
        });
        const notAnalysed =
          "Blueprints with analysis 'light' were uploaded to be picked page by page and are not analysed: they can be " +
          "viewed in Kamai, but hold no rooms, measurements, tables or objects until the user picks them in the app " +
          "(Analyse). Waiting alone does not change that; 'queued' or 'running' means the analysis is on its way.";
        const was = withInventory
          ? {
              projects: [{ project_id: "p1", project_name: "Eval Tower", blueprints: [
                { blueprint_id: "bpA", name: "Ground Floor", ready: true, app_url: url("bpA"), inventory: contents },
                { blueprint_id: "bpB", name: "First Floor", ready: false, analysis: "light", app_url: url("bpB") },
              ] }],
              count: 2,
              next_cursor: null,
              notes: [
                notAnalysed,
                "1 blueprint(s) have no inventory in this result: it covers the 1 oldest blueprints of the project. What " +
                  "they contain is unknown here, not absent; count_elements with their blueprint_ids answers the same questions.",
              ],
              language_sample: "KITCHEN",
            }
          : {
              projects: [{ project_id: "p1", project_name: "Eval Tower", blueprints: [
                { blueprint_id: "bpA", name: "Ground Floor", ready: true, app_url: url("bpA") },
                { blueprint_id: "bpB", name: "First Floor", ready: false, analysis: "light", app_url: url("bpB") },
              ] }],
              count: 2,
              next_cursor: null,
              notes: [notAnalysed],
            };
        expect(result.content, `${userAgent} ${withInventory}`).toEqual([
          { type: "text", text: JSON.stringify(was) },
          {
            type: "text",
            text: `Sheet “Ground Floor” (bpA) opens at ${url("bpA")}\nSheet “First Floor” (bpB) opens at ${url("bpB")}`,
          },
        ]);
      }
    }
  });

  describe("a project past what the host takes, paged in kamai-mcp", () => {
    const uuid = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    const big = (n: number) => ({
      ...detail,
      id: "p890",
      name: "Tower",
      blueprints: Array.from({ length: n }, (_, i) => ({
        id: uuid(i),
        name: `A-${100 + i} Level ${i} floor plan`,
        ready: true,
        app_url: `https://app.kamai.io/projects/p890/${uuid(i)}`,
      })),
    });
    const textBytes = (result: { content: unknown }) =>
      (result.content as Array<{ text: string }>).reduce((sum, c) => sum + Buffer.byteLength(c.text, "utf8"), 0);

    async function pages(userAgent: string, args: Record<string, unknown> = {}, n = 890) {
      const calls = stubApi({
        "GET /v1/projects/p890": { body: big(n) },
        "GET /v1/projects/p890/inventory": {
          body: { project_id: "p890", project_name: "Tower", language_sample: "", blueprints: big(n).blueprints.map((b) => inventoryEntry(b.id, b.name)) },
        },
      });
      const client = await connect({ queryTools: true }, { userAgent });
      const all: Array<{ result: Awaited<ReturnType<typeof client.callTool>>; out: Out & { projects: Array<{ blueprint_count?: number }> } }> = [];
      let cursor: string | undefined;
      do {
        const result = await client.callTool({ name: "list_blueprints", arguments: { project_id: "p890", ...args, ...(cursor ? { cursor } : {}) } });
        expect(result.isError, errorText(result)).toBeFalsy();
        const out = structured<(typeof all)[number]["out"]>(result);
        all.push({ result, out });
        cursor = out.next_cursor ?? undefined;
      } while (cursor && all.length < 100);
      return { all, calls };
    }

    it("pages 890 blueprints for Claude Code within TEXT_BYTES a page, link lines included, each once and in order", async () => {
      const { all, calls } = await pages("claude-code/2.1.322 (sdk-cli)");
      expect(all.length).toBeGreaterThan(2);
      expect(calls.every((c) => c.path === "/v1/projects/p890")).toBe(true);
      const ids = all.flatMap(({ out }) => out.projects[0]!.blueprints.map((b) => b.blueprint_id));
      expect(ids).toEqual(big(890).blueprints.map((b) => b.id));
      let first = 1;
      for (const [i, { result, out }] of all.entries()) {
        expect(textBytes(result)).toBeLessThanOrEqual(TEXT_BYTES);
        expect(Buffer.byteLength(JSON.stringify(result.structuredContent), "utf8") + Buffer.byteLength((result.content as Array<{ text: string }>)[1]!.text, "utf8"))
          .toBe(textBytes(result));
        const shown = out.projects[0]!.blueprints.length;
        expect(out.count).toBe(shown);
        expect(out.projects[0]!.blueprint_count).toBe(890);
        const last = i === all.length - 1;
        expect(out.next_cursor === null).toBe(last);
        expect(out.notes[0]).toBe(
          `This page holds blueprints ${first}–${first + shown - 1} of 890 of the project “Tower”; ` +
            (last ? "it is the last page of the project." : "next_cursor continues the project."),
        );
        expect((result.content as Array<{ text: string }>)[1]!.text.split("\n")).toHaveLength(shown > 100 ? 101 : shown);
        first += shown;
      }
    });

    it("gives Claude-User and Copilot bigger pages, within RESULT_BUDGET", async () => {
      const code = await pages("claude-code/2.1.322 (sdk-cli)");
      for (const userAgent of ["Claude-User", COPILOT_USER_AGENT]) {
        const { all } = await pages(userAgent);
        expect(all.length, userAgent).toBeGreaterThan(1);
        expect(all.length, userAgent).toBeLessThan(code.all.length);
        expect(all[0]!.out.projects[0]!.blueprints.length).toBeGreaterThan(code.all[0]!.out.projects[0]!.blueprints.length);
        expect(all.flatMap(({ out }) => out.projects[0]!.blueprints.map((b) => b.blueprint_id))).toEqual(big(890).blueprints.map((b) => b.id));
        for (const { result } of all) {
          const links = (result.content as Array<{ text: string }>)[1]!.text;
          expect(resultCost(result.structuredContent) + Buffer.byteLength(links, "utf8")).toBeLessThanOrEqual(RESULT_BUDGET);
        }
      }
    });

    it("with include_inventory fits the inventory first, then pages, so every page fits", async () => {
      for (const userAgent of ["claude-code/2.1.322 (sdk-cli)", "Claude-User"]) {
        const { all } = await pages(userAgent, { include_inventory: true }, 300);
        expect(all.length, userAgent).toBeGreaterThan(1);
        expect(all.flatMap(({ out }) => out.projects[0]!.blueprints.map((b) => b.blueprint_id))).toEqual(big(300).blueprints.map((b) => b.id));
        expect(all[0]!.out.projects[0]!.blueprints[0]).toHaveProperty("inventory");
        expect(all.at(-1)!.out.projects[0]!.blueprints.at(-1)).not.toHaveProperty("inventory");
        for (const { result, out } of all) {
          if (userAgent === "Claude-User") expect(resultCost(result.structuredContent)).toBeLessThanOrEqual(RESULT_BUDGET);
          else expect(textBytes(result)).toBeLessThanOrEqual(TEXT_BYTES);
          const stripped = out.notes.find((n) => n.startsWith("Inventory was left out"));
          expect(out.truncated === true).toBe(stripped !== undefined);
        }
      }
    });

    it("starts again from the first blueprint, with a note, when a blueprint came in before the cursor between pages", async () => {
      let sheets = big(890);
      stubApi({ "GET /v1/projects/p890": () => ({ body: sheets }) });
      const client = await connect({ queryTools: false }, { userAgent: "claude-code/2.1.322 (sdk-cli)" });
      const first = structured<Out>(await client.callTool({ name: "list_blueprints", arguments: { project_id: "p890" } }));
      const shown = first.projects[0]!.blueprints.length;
      sheets = { ...sheets, blueprints: [{ ...sheets.blueprints[0]!, id: "new-sheet", name: "New", app_url: "https://app.kamai.io/projects/p890/new-sheet" }, ...sheets.blueprints] };
      const next = structured<Out>(await client.callTool({ name: "list_blueprints", arguments: { project_id: "p890", cursor: first.next_cursor } }));
      expect(next.notes[0]).toBe(
        "The project's list of blueprints changed since the previous page, so this page starts again from its first blueprint.",
      );
      expect(next.notes[1]).toMatch(/^This page holds blueprints 1–\d+ of 891 of the project “Tower”; next_cursor continues/);
      const rows = next.projects[0]!.blueprints;
      expect(rows[0]!.blueprint_id).toBe("new-sheet");
      expect(rows.length).toBeLessThanOrEqual(shown);
      const after = structured<Out>(await client.callTool({ name: "list_blueprints", arguments: { project_id: "p890", cursor: next.next_cursor } }));
      expect(after.notes.some((n) => n.startsWith("The project's list of blueprints changed"))).toBe(false);
      expect(after.projects[0]!.blueprints[0]!.blueprint_id).toBe(sheets.blueprints[rows.length]!.id);
    });

    it("continues as usual when a sheet is renamed without moving", async () => {
      let sheets = big(890);
      stubApi({ "GET /v1/projects/p890": () => ({ body: sheets }) });
      const client = await connect({ queryTools: false }, { userAgent: "claude-code/2.1.322 (sdk-cli)" });
      const first = structured<Out>(await client.callTool({ name: "list_blueprints", arguments: { project_id: "p890" } }));
      const shown = first.projects[0]!.blueprints.length;
      sheets = { ...sheets, blueprints: sheets.blueprints.map((b, i) => (i === shown - 1 || i === shown ? { ...b, name: `${b.name} (renamed)` } : b)) };
      const next = structured<Out>(await client.callTool({ name: "list_blueprints", arguments: { project_id: "p890", cursor: first.next_cursor } }));
      expect(next.notes.some((n) => n.startsWith("The project's list of blueprints changed"))).toBe(false);
      expect(next.notes[0]).toMatch(new RegExp(`^This page holds blueprints ${shown + 1}–`));
      expect(next.projects[0]!.blueprints[0]).toEqual({ blueprint_id: sheets.blueprints[shown]!.id, name: sheets.blueprints[shown]!.name, ready: true, app_url: sheets.blueprints[shown]!.app_url });
    });

    it("refuses a cursor that is not this project's, before any request", async () => {
      const cases: Array<[Record<string, unknown>, RegExp]> = [
        [{ project_id: "p890", cursor: "50" }, /^cursor is not a next_cursor of this project's blueprints/],
        [{ project_id: "p890", cursor: "bp.not-json" }, /^cursor is not a next_cursor of this project's blueprints/],
        [{ project_id: "p890", cursor: `bp.${Buffer.from(JSON.stringify(["p890", 0, "b"])).toString("base64url")}` }, /^cursor is not a next_cursor/],
        [{ project_id: "p890", cursor: `bp.${Buffer.from(JSON.stringify(["p890", 1.5, "b"])).toString("base64url")}` }, /^cursor is not a next_cursor/],
        [{ project_id: "p890", cursor: `${projectCursor("p890", 3, "b")}x` }, /^cursor is not a next_cursor/],
        [{ project_id: "p890", cursor: `bp.${Buffer.from(JSON.stringify(["p890", 3])).toString("base64url")}` }, /^cursor is not a next_cursor/],
        [{ project_id: "p890", cursor: `bp.${Buffer.from(JSON.stringify(["p890", 3, ""])).toString("base64url")}` }, /^cursor is not a next_cursor/],
        [{ project_id: "p890", cursor: `bp.${Buffer.from(JSON.stringify(["p890", 3, 7])).toString("base64url")}` }, /^cursor is not a next_cursor/],
        [{ project_id: "p890", cursor: `bp.${Buffer.from('["p890", 3, "p890-bp2"]').toString("base64url")}` }, /^cursor is not a next_cursor/],
        [{ project_id: "p1", cursor: projectCursor("p890", 300, "b") }, /^This cursor continues the blueprints of another project/],
        [{ cursor: projectCursor("p890", 300, "b") }, /^This cursor continues the blueprints of one project/],
      ];
      for (const [args, expected] of cases) {
        const calls = stubApi({});
        const client = await connect({ queryTools: false });
        const result = await client.callTool({ name: "list_blueprints", arguments: args });
        expect(result.isError, JSON.stringify(args)).toBe(true);
        expect(errorText(result)).toMatch(expected);
        expect(calls).toHaveLength(0);
      }
    });
  });

  it("takes inventory off the newest blueprints first when it does not fit", async () => {
    const blueprints = Array.from({ length: 25 }, (_, i) => ({ id: `bp${i}`, name: `Sheet ${i}`, ready: true }));
    const bulky = (id: string) => {
      const entry = inventoryEntry(id, id);
      (entry.classes.wall as { folders: Record<string, number> }).folders = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`Wall type ${i} ${"x".repeat(300)}`, i]));
      return entry;
    };
    stubApi({
      "GET /v1/projects/p1": { body: { ...detail, blueprints } },
      "GET /v1/projects/p1/inventory": {
        body: { project_id: "p1", project_name: "Eval Tower", language_sample: "", blueprints: blueprints.map((b) => bulky(b.id)) },
      },
    });
    const client = await connect({ queryTools: true }, { userAgent: "Claude-User" });
    const result = await client.callTool({ name: "list_blueprints", arguments: { project_id: "p1", include_inventory: true } });
    const out = structured<Out>(result);
    const rows = out.projects[0]!.blueprints;
    expect(rows).toHaveLength(25);
    expect(rows[0]).toHaveProperty("inventory");
    expect(rows[24]).not.toHaveProperty("inventory");
    expect(out.truncated).toBe(true);
    expect(resultCost(result.structuredContent)).toBeLessThanOrEqual(RESULT_BUDGET);
  });
});

describe("list_blueprints, one blueprint past what the host takes", () => {
  const sentBytes = (result: { content: unknown }) =>
    (result.content as Array<{ text: string }>).reduce((sum, c) => sum + Buffer.byteLength(c.text, "utf8"), 0);
  const heavy = () => {
    const entry = inventoryEntry("bpA", "Ground Floor");
    (entry.classes.wall as { folders: Record<string, number> }).folders = Object.fromEntries(
      Array.from({ length: 130 }, (_, i) => [`Wall type ${i} ${"x".repeat(300)}`, i]),
    );
    return entry;
  };

  it("leaves out the inventory of a blueprint whose inventory alone passes TEXT_BYTES; Claude-User keeps it", async () => {
    expect(Buffer.byteLength(JSON.stringify(heavy()), "utf8")).toBeGreaterThan(40_000);
    for (const [userAgent, kept] of [["claude-code/2.1.322 (sdk-cli)", false], ["Claude-User", true]] as const) {
      stubApi({
        "GET /v1/projects/p1": { body: { ...detail, blueprints: [detail.blueprints[0]] } },
        "GET /v1/projects/p1/inventory": { body: { project_id: "p1", project_name: "Eval Tower", language_sample: "", blueprints: [heavy()] } },
      });
      const client = await connect({ queryTools: true }, { userAgent });
      const result = await client.callTool({ name: "list_blueprints", arguments: { project_id: "p1", include_inventory: true } });
      expect(result.isError, errorText(result)).toBeFalsy();
      const out = structured<Out>(result);
      const row = out.projects[0]!.blueprints[0]!;
      expect(row.blueprint_id, userAgent).toBe("bpA");
      if (kept) {
        expect(row.inventory, userAgent).toEqual(expect.objectContaining({ classes: heavy().classes }));
        expect(out.truncated, userAgent).toBeUndefined();
        expect(resultCost(result.structuredContent)).toBeLessThanOrEqual(RESULT_BUDGET);
      } else {
        expect(row, userAgent).not.toHaveProperty("inventory");
        expect(out.truncated, userAgent).toBe(true);
        expect(out.notes.join(" "), userAgent).toMatch(/Inventory was left out for the last 1 blueprint\(s\) listed/);
        expect(out.notes.join(" "), userAgent).not.toMatch(/still larger than what this host/);
        expect(sentBytes(result), userAgent).toBeLessThanOrEqual(TEXT_BYTES);
      }
    }
  });

  it("marks a page whose one blueprint does not fit even without inventory, never sends it as fitting", async () => {
    stubApi({ "GET /v1/projects/p1": { body: { ...detail, blueprints: [{ id: "bpA", name: "x".repeat(40_000), ready: true }] } } });
    const client = await connect({ queryTools: true }, { userAgent: "claude-code/2.1.322 (sdk-cli)" });
    const result = await client.callTool({ name: "list_blueprints", arguments: { project_id: "p1" } });
    expect(result.isError, errorText(result)).toBeFalsy();
    const out = structured<Out>(result);
    expect(out.projects[0]!.blueprints).toHaveLength(1);
    expect(out.next_cursor).toBeNull();
    expect(out.truncated).toBe(true);
    expect(out.notes.join(" ")).toMatch(/still larger than what this host is known to take/);
  });
});

describe("list_blueprints on an API layer without the inventory route", () => {
  it("still lists the blueprints, and says the inventory is unavailable", async () => {
    stubApi({ "GET /v1/projects/p1": { body: detail } });
    const client = await connect({ queryTools: true });
    const result = await client.callTool({ name: "list_blueprints", arguments: { project_id: "p1", include_inventory: true } });
    expect(result.isError).toBeFalsy();
    const out = structured<Out>(result);
    expect(out.projects[0]!.blueprints).toHaveLength(2);
    expect(out.notes.join(" ")).toMatch(/cannot list what the blueprints contain yet/);
  });
});

describe("list_blueprints by project name", () => {
  type Named = Out & { candidates?: Array<{ project_id: string; project_name: string; last_modified: string | null }> };
  const typed = "מגדלי הים בניין א";
  const named = (items: unknown[], extra: Record<string, unknown> = { name_key: "מגדלי הים בניין א" }) => ({
    "GET /v1/projects": { body: { items, next_cursor: null, ...extra } },
  });

  it("passes the name through exactly as typed, with the usual paging", async () => {
    const asTyped = `  ${typed} – "A" `;
    const calls = stubApi(named([]));
    const client = await connect({ queryTools: false });
    await client.callTool({ name: "list_blueprints", arguments: { project_name: asTyped, cursor: "c2" } });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ path: "/v1/projects", query: { name: asTyped, limit: "200", include: "blueprint_count", cursor: "c2" } });
  });

  it("ignores project_name when project_id is given", async () => {
    const calls = stubApi({ "GET /v1/projects/p1": { body: detail } });
    const client = await connect({ queryTools: false });
    const result = await client.callTool({ name: "list_blueprints", arguments: { project_id: "p1", project_name: "Other" } });
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(calls.map((c) => c.path)).toEqual(["/v1/projects/p1"]);
    expect(calls[0]!.query).not.toHaveProperty("name");
    expect(structured<Out>(result).projects[0]!.project_id).toBe("p1");
  });

  it("says no project has that name, and lists nothing", async () => {
    stubApi(named([]));
    const client = await connect({ queryTools: false });
    const result = await client.callTool({ name: "list_blueprints", arguments: { project_name: typed } });
    expect(result.isError, errorText(result)).toBeFalsy();
    const out = structured<Named>(result);
    expect(out.projects).toEqual([]);
    expect(out.candidates).toBeUndefined();
    expect(out).not.toHaveProperty("next_step");
    expect(out.notes.join(" ")).toContain(`No project of this user is named "${typed}"`);
    expect(out.notes.join(" ")).toMatch(/without project_name/);
  });

  it("shows the one matching project's blueprints as project_id would", async () => {
    const calls = stubApi({
      ...named([{ ...project("a1b2c3d4e5f6", 1), name: "מגדלי הים - בניין א" }]),
      "GET /v1/projects/a1b2c3d4e5f6": { body: { ...detail, id: "a1b2c3d4e5f6", name: "מגדלי הים - בניין א" } },
    });
    const client = await connect({ queryTools: false });
    const result = await client.callTool({ name: "list_blueprints", arguments: { project_name: typed } });
    expect(result.isError, errorText(result)).toBeFalsy();
    expect(calls.map((c) => c.path)).toEqual(["/v1/projects", "/v1/projects/a1b2c3d4e5f6"]);
    const out = structured<Named>(result);
    expect(out.projects).toEqual([
      {
        project_id: "a1b2c3d4e5f6",
        project_name: "מגדלי הים - בניין א",
        blueprints: [
          { blueprint_id: "bpA", name: "Ground Floor", ready: true },
          { blueprint_id: "bpB", name: "First Floor", ready: true },
        ],
      },
    ]);
    expect(out.count).toBe(2);
    expect(out.next_cursor).toBeNull();
    expect(out.notes[0]).toContain(`matches "${typed}"`);
  });

  it("lists every candidate when several projects have the name, and picks none", async () => {
    const at = Date.UTC(2026, 10, 30, 12, 31, 4);
    stubApi(named([
      { ...project("0a1b2c3d4e5f", 3), name: "מגדלי הים", last_modified: at },
      { ...project("f6e5d4c3b2a1", 2), name: "מגדלי הים", last_modified: null },
    ], { name_key: "מגדלי הים" }));
    const client = await connect({ queryTools: false });
    const result = await client.callTool({ name: "list_blueprints", arguments: { project_name: "מגדלי הים" } });
    expect(result.isError, errorText(result)).toBeFalsy();
    const out = structured<Named>(result);
    expect(out.projects).toEqual([]);
    expect(out.count).toBe(0);
    expect(out.candidates).toEqual([
      { project_id: "0a1b2c3d4e5f", project_name: "מגדלי הים", last_modified: "2026-11-30T12:31:04.000Z" },
      { project_id: "f6e5d4c3b2a1", project_name: "מגדלי הים", last_modified: null },
    ]);
    expect(out.notes.join(" ")).toMatch(/2 project\(s\) here match the name ".*"; each is listed in `candidates` with its name and when it was last modified\./);
    expect(out.notes.join(" ")).not.toMatch(/ask the user|never pick/i);
  });

  it("treats one match on a page with more to come as candidates, with the cursor", async () => {
    stubApi({ "GET /v1/projects": { body: { items: [project("p1", 1)], next_cursor: "c2", name_key: "x" } } });
    const client = await connect({ queryTools: false });
    const out = structured<Named>(await client.callTool({ name: "list_blueprints", arguments: { project_name: "x" } }));
    expect(out.projects).toEqual([]);
    expect(out.candidates!.map((c) => c.project_id)).toEqual(["p1"]);
    expect(out.next_cursor).toBe("c2");
    expect(out.notes.join(" ")).toMatch(/next_cursor with the same project_name/);
  });

  /** The API layer as the paged listing reads it; `filter` false is an API layer that ignores ?name= and sends no name_key. */
  const accountApi = (all: ReturnType<typeof project>[], filter = false) =>
    stubApi({
      "GET /v1/projects": (call) => {
        const limit = Number(call.query.limit);
        const counts = call.query.include === "blueprint_count";
        const ids = call.query.project_ids ? new Set(call.query.project_ids.split(",")) : null;
        const pool = filter && call.query.name ? all.filter((p) => p.name === call.query.name) : all;
        const window = ids ? all.filter((p) => ids.has(p.id)) : pool.slice(0, limit);
        const items = window.map((p) => (counts ? { ...p, blueprints: undefined, blueprint_count: p.blueprints.length } : p));
        const name_key = filter && call.query.name ? { name_key: call.query.name.toLowerCase() } : {};
        return { body: { items, next_cursor: !ids && limit < pool.length ? `after-${limit}` : null, ...name_key } };
      },
    });
  const lookedUp = (name: string) =>
    `Kamai could not look the name "${name}" up here, so every project is listed below by its name instead; ` +
    "more than one of them may match it.";
  const sentBytes = (result: { content: unknown }) =>
    (result.content as Array<{ text: string }>).reduce((sum, c) => sum + Buffer.byteLength(c.text, "utf8"), 0);

  it("lists every project as today when the server did not filter (no name_key), with the same requests, and says the name was not looked up", async () => {
    const all = [project("p1", 2), { ...project("p2", 1), name: "מגדלי הים - בניין א" }];
    const oldServer = accountApi(all);
    const client = await connect({ queryTools: false });
    const withName = await client.callTool({ name: "list_blueprints", arguments: { project_name: typed } });
    expect(withName.isError, errorText(withName)).toBeFalsy();
    expect(oldServer.map((c) => [c.query.include, c.query.name])).toEqual([["blueprint_count", typed], ["blueprints", undefined]]);
    vi.unstubAllGlobals();
    const plain = accountApi(all);
    const without = await client.callTool({ name: "list_blueprints", arguments: {} });
    expect(oldServer.map(({ query: { name: _n, ...q } }) => q)).toEqual(plain.map((c) => c.query));
    const { notes, ...rest } = structured<Named>(withName);
    const { notes: notesWithout, ...restWithout } = structured<Named>(without);
    expect(rest).toEqual(restWithout);
    expect(notes).toEqual([...notesWithout, lookedUp(typed)]);
    expect(structured<Named>(withName).projects.map((p) => p.project_id)).toEqual(["p1", "p2"]);
  });

  // The name path is held to the listing's budget per client family. Bound: the answer's UTF-8 bytes
  // ≤ TEXT_BYTES (30,000) for a client outside the measured hosts, resultCost ≤ RESULT_BUDGET for Claude-User and
  // Copilot; reads: one names page (limit 200, include=blueprint_count) and one project_ids read of what fits.
  it("keeps a mixed page within the listing's budget when the server did not filter, the note inside it", async () => {
    const all = Array.from({ length: 60 }, (_, i) => project(`p${i}`, i % 7 === 3 ? 400 : 25));
    for (const userAgent of ["claude-code/2.1.322 (sdk-cli)", "Claude-User", COPILOT_USER_AGENT]) {
      const calls = accountApi(all);
      const client = await connect({ queryTools: false }, { userAgent });
      const result = await client.callTool({ name: "list_blueprints", arguments: { project_name: "Project p1" } });
      expect(result.isError, errorText(result)).toBeFalsy();
      if (userAgent.startsWith("claude-code")) expect(sentBytes(result)).toBeLessThanOrEqual(TEXT_BYTES);
      else expect(resultCost(result.structuredContent), userAgent).toBeLessThanOrEqual(RESULT_BUDGET);
      const out = structured<Named & { projects: Array<{ blueprint_count?: number }> }>(result);
      expect(calls, userAgent).toHaveLength(2);
      expect(calls[0]!.query, userAgent).toMatchObject({ name: "Project p1", limit: "200", include: "blueprint_count" });
      const shown = out.projects.filter((p) => p.blueprints.length);
      expect(calls[1]!.query.project_ids!.split(","), userAgent).toEqual(shown.map((p) => p.project_id));
      expect(shown.length, userAgent).toBeGreaterThan(0);
      expect(shown.length, userAgent).toBeLessThan(all.length);
      expect(out.projects.map((p) => p.project_id), userAgent).toEqual(all.map((p) => p.id));
      expect(out.truncated, userAgent).toBe(true);
      expect(out.notes.at(-1), userAgent).toBe(lookedUp("Project p1"));
    }
  });

  const hostsUnderTest = ["claude-code/2.1.322 (sdk-cli)", "Claude-User", COPILOT_USER_AGENT] as const;
  const withinHost = (result: { content: unknown; structuredContent?: unknown }, userAgent: string) => {
    if (clientFamily(userAgent) === "other") expect(sentBytes(result), userAgent).toBeLessThanOrEqual(TEXT_BYTES);
    else expect(resultCost(result.structuredContent), userAgent).toBeLessThanOrEqual(RESULT_BUDGET);
  };
  // Hebrew and emoji: two to four UTF-8 bytes a character, against the estimate's 48 ASCII characters a sheet name.
  const wideName = (i: number) => `תוכנית קומה ${i} – חתך ופרטים 🏗️📐 ${"דירה ".repeat(45)}`;

  it("holds a mixed page of multi-byte sheet names within the host when the estimate undercounts them", async () => {
    const all = Array.from({ length: 40 }, (_, p) => ({
      ...project(`p${p}`, 0),
      blueprints: Array.from({ length: p % 5 === 2 ? 120 : 12 }, (_, i) => ({ id: `p${p}-s${i}`, name: wideName(i), ready: true })),
    }));
    for (const userAgent of hostsUnderTest) {
      const calls = accountApi(all);
      const client = await connect({ queryTools: false }, { userAgent });
      const result = await client.callTool({ name: "list_blueprints", arguments: { project_name: "Project p1" } });
      expect(result.isError, errorText(result)).toBeFalsy();
      withinHost(result, userAgent);
      const out = structured<Named & { projects: Array<{ blueprint_count?: number }> }>(result);
      const shown = out.projects.filter((p) => p.blueprints.length);
      expect(shown.length, userAgent).toBeGreaterThan(0);
      expect(shown.length, userAgent).toBeLessThan(all.length);
      expect(calls[1]!.query.project_ids!.split(",").length, userAgent).toBeGreaterThan(shown.length);
      expect(out.projects.map((p) => p.project_id), userAgent).toEqual(all.map((p) => p.id));
      expect(out.truncated, userAgent).toBe(true);
      expect(out.next_cursor, userAgent).toBeNull();
      expect(out.notes.at(-1), userAgent).toBe(lookedUp("Project p1"));
    }
  });

  // The one case the per-project checks cannot see: a project the names page lists twice (reached through two
  // memberships) is read and measured once but shown twice. Only the final size check keeps that answer in the host.
  it("falls back to names and counts when the answer as built passes the host, the final check alone holding it", async () => {
    for (const userAgent of hostsUnderTest) {
      const family = clientFamily(userAgent);
      let n = 1;
      const heavyRow = (k: number) => ({
        project_id: "p0",
        project_name: "Project p0",
        blueprints: Array.from({ length: k }, (_, i) => ({ blueprint_id: `p0-s${i}`, name: wideName(i), ready: true })),
      });
      while (hostCost(heavyRow(n), family) < hostRoom(family) * 0.6) n += 5;
      const heavy = { ...project("p0", 0), blueprints: heavyRow(n).blueprints.map((b) => ({ id: b.blueprint_id, name: b.name, ready: true })) };
      const all = [heavy, heavy, project("p1", 3), project("p2", 2)];
      const calls = accountApi(all);
      const client = await connect({ queryTools: false }, { userAgent });
      const result = await client.callTool({ name: "list_blueprints", arguments: { project_name: "Project p1" } });
      expect(result.isError, errorText(result)).toBeFalsy();
      withinHost(result, userAgent);
      expect(calls.map((c) => c.query.include), userAgent).toEqual(["blueprint_count", "blueprints"]);
      const out = structured<Named & { projects: Array<{ blueprint_count?: number }> }>(result);
      expect(out.projects.map((p) => [p.project_id, p.blueprints.length, (p as { blueprint_count?: number }).blueprint_count]), userAgent).toEqual([
        ["p0", 0, n], ["p0", 0, n], ["p1", 0, 3], ["p2", 0, 2],
      ]);
      expect(out.truncated, userAgent).toBe(true);
      expect(out.next_cursor, userAgent).toBeNull();
      expect(out.notes[0], userAgent).toMatch(/^Projects are listed by name and blueprint_count only/);
      expect(out.notes.at(-1), userAgent).toBe(lookedUp("Project p1"));
    }
  });

  it("pages the one matching project within the host's budget, as project_id would, the cursor going on with project_id", async () => {
    const uuid = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    const tower = {
      ...detail,
      id: "p890",
      name: "Tower",
      blueprints: Array.from({ length: 890 }, (_, i) => ({ id: uuid(i), name: `A-${100 + i} Level ${i} floor plan`, ready: true })),
    };
    stubApi({
      "GET /v1/projects": { body: { items: [{ ...project("p890", 0), name: "Tower", blueprint_count: 890 }], next_cursor: null, name_key: "tower" } },
      "GET /v1/projects/p890": { body: tower },
    });
    const client = await connect({ queryTools: false }, { userAgent: "claude-code/2.1.322 (sdk-cli)" });
    const first = await client.callTool({ name: "list_blueprints", arguments: { project_name: "tower" } });
    expect(first.isError, errorText(first)).toBeFalsy();
    const out = structured<Named & { projects: Array<{ blueprint_count?: number }> }>(first);
    expect(sentBytes(first)).toBeLessThanOrEqual(TEXT_BYTES);
    expect(out.projects[0]!.blueprint_count).toBe(890);
    expect(out.projects[0]!.blueprints.length).toBeLessThan(890);
    expect(out.notes.join(" ")).toContain('the one project whose name matches "tower"');
    expect(out.next_cursor).toBe(projectCursor("p890", out.count, out.projects[0]!.blueprints.at(-1)!.blueprint_id as string));
    const next = await client.callTool({ name: "list_blueprints", arguments: { project_id: "p890", cursor: out.next_cursor! } });
    expect(structured<Out>(next).projects[0]!.blueprints[0]!.blueprint_id).toBe(uuid(out.count));
  });

  it("asks for fewer candidates when they do not fit the host, so the cursor stays exact", async () => {
    const all = Array.from({ length: 200 }, (_, i) => ({ ...project(`p${i}`, 1), name: `Tower ${"x".repeat(150)}` }));
    const calls = accountApi(all, true);
    const client = await connect({ queryTools: false }, { userAgent: "claude-code/2.1.322 (sdk-cli)" });
    const result = await client.callTool({ name: "list_blueprints", arguments: { project_name: all[0]!.name } });
    const out = structured<Named>(result);
    expect(calls).toHaveLength(2);
    const limit = Number(calls[1]!.query.limit);
    expect(limit).toBeLessThan(200);
    expect(calls[1]!.query.name).toBe(all[0]!.name);
    expect(out.candidates).toHaveLength(limit);
    expect(out.next_cursor).toBe(`after-${limit}`);
    expect(sentBytes(result)).toBeLessThanOrEqual(TEXT_BYTES);
    expect(out.notes.join(" ")).toMatch(/each is listed in `candidates`/);
  });

  it("reads an empty project_name as none", async () => {
    const calls = stubApi({ "GET /v1/projects": { body: { items: [project("p1", 1)], next_cursor: null } } });
    const client = await connect({ queryTools: false });
    await client.callTool({ name: "list_blueprints", arguments: { project_name: "  " } });
    expect(calls[0]!.query).not.toHaveProperty("name");
  });

  it("refuses a name longer than the server takes, before any request", async () => {
    const calls = stubApi({});
    const client = await connect({ queryTools: false });
    const result = await client.callTool({ name: "list_blueprints", arguments: { project_name: "x".repeat(201) } });
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});
