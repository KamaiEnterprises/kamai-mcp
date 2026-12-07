import { afterEach, describe, expect, it, vi } from "vitest";

import { fitsHost } from "./query/budget.ts";
import { connect } from "./testing/harness.ts";
import { OTHER_PROJECTS_NOTE, PROJECTS_VIEW_BYTES, notListedNote } from "./view-projects.ts";

afterEach(() => vi.unstubAllGlobals());

const BUDGET = PROJECTS_VIEW_BYTES;
const CHATGPT = { userAgent: "openai-mcp/1.0.0", chatgpt: true };
const CLAUDE = { userAgent: "Claude-User" };
const CLAUDE_CODE = { userAgent: "claude-code/2.1.322 (sdk-cli)" };

const sheet = (p: number, s: number) => ({
  id: `${String(p).padStart(8, "0")}-c8e0-4d3e-a921-${String(s).padStart(12, "0")}`,
  name: `A-${300 + s} BUILDING SECTIONS (p. ${s})`,
  ready: true,
});
const project = (p: number, sheets: number) => ({
  id: `proj${String(p).padStart(8, "0")}`,
  name: `Tower ${p}`,
  description: "",
  is_demo: false,
  app_url: `https://app.kamai.io/projects/proj${String(p).padStart(8, "0")}`,
  blueprints: Array.from({ length: sheets }, (_unused, s) => sheet(p, s)),
});
type Project = ReturnType<typeof project> & { count?: number | null };

type Asked = { limit: string | null; include: string | null; project_ids: string | null };

/** The API layer's paging and includes: blueprint_count from the name map (absent when none, `count` overrides), blueprints
 * of `project_ids` in list order (limit and cursor not applied), else of the first `limit`. */
function serve(all: Project[], asked: Asked[] = [], api: { counts?: boolean; ids?: boolean } = {}): Asked[] {
  const { counts = true, ids = true } = api;
  vi.stubGlobal("fetch", async (input: URL | string) => {
    const url = new URL(String(input));
    const q = (key: string) => url.searchParams.get(key);
    asked.push({ limit: q("limit"), include: q("include"), project_ids: q("project_ids") });
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const include = new Set((q("include") ?? "").split(",").filter(Boolean));
    if (include.has("blueprint_count") && !counts) {
      return json({ type: "about:blank", title: "Bad Request", status: 400, code: "invalid_request", detail: "Unknown include: ['blueprint_count']" }, 400);
    }
    const named = ids && q("project_ids") ? new Set(q("project_ids")!.split(",")) : null;
    const limit = Number(q("limit") ?? "50");
    const window = named ? all.filter((p) => named.has(p.id)) : all.slice(0, limit);
    const items = window.map(({ count, blueprints, ...p }) => {
      const known = count === undefined ? blueprints.length || null : count;
      return {
        ...p,
        ...(include.has("blueprints") ? { blueprints } : {}),
        ...(include.has("blueprint_count") && known != null ? { blueprint_count: known } : {}),
      };
    });
    return json({ items, next_cursor: !named && all.length > limit ? "c2" : null });
  });
  return asked;
}

type Shown = { id: string; name: string; app_url?: string; blueprints: Array<{ id: string; name: string; ready: boolean }> };
type Other = { project_id: string; name: string; blueprint_count?: number };
type Model = Record<string, unknown> & { projects: Shown[]; other_projects?: Other[] };
type Result = { content: Array<{ text?: string }>; structuredContent?: { projects: Shown[]; count: number } };

async function view(host: { userAgent: string; chatgpt?: boolean } = CHATGPT) {
  const client = await connect({}, host);
  const result = (await client.callTool({ name: "view_projects", arguments: {} })) as Result;
  return { panel: result.structuredContent!, model: JSON.parse(result.content[0]!.text!) as Model, result };
}

const bytesOf = (projects: unknown[]) => projects.reduce<number>((n, p) => n + Buffer.byteLength(JSON.stringify(p)), 0);
const idsOf = (model: Model) => [...model.projects.map((p) => p.id), ...(model.other_projects ?? []).map((p) => p.project_id)];
const reads = (asked: Asked[]) => asked.filter((a) => a.include === "blueprints");

describe("view_projects: names and counts first, then the blueprints of the projects that fit", () => {
  it("asks Kamai for every project's name and count, then for the blueprints of the chosen ones in one request", async () => {
    const asked = serve([project(1, 8), project(2, 3)]);
    await view();
    expect(asked).toEqual([
      { limit: "200", include: "blueprint_count", project_ids: null },
      { limit: "2", include: "blueprints", project_ids: `${project(1, 0).id},${project(2, 0).id}` },
    ]);
  });

  it("an account that fits whole: the same structuredContent and text as before, byte for byte", async () => {
    const all = [project(1, 8), project(2, 0), { ...project(3, 2), app_url: undefined as unknown as string }];
    for (const host of [CHATGPT, CLAUDE, CLAUDE_CODE]) {
      serve(all, [], { counts: false });
      const before = (await view(host)).result;
      serve(all);
      const now = (await view(host)).result;
      expect(JSON.stringify(now.structuredContent), host.userAgent).toBe(JSON.stringify(before.structuredContent));
      expect(now.content[0]!.text, host.userAgent).toBe(before.content[0]!.text);
    }
  });

  it("a small account is listed whole, with no other_projects and no more_projects", async () => {
    const one = project(1, 8);
    serve([one]);
    const { panel, model } = await view();
    expect(panel).toEqual({ projects: [{ id: one.id, name: one.name, app_url: one.app_url, blueprints: one.blueprints }], count: 1 });
    expect(model).toEqual({ projects: panel.projects, count: 1 });
  });

  it("an account like sj-qa (59 projects, one of 890 sheets): panel and other_projects name all 59, and Kamai reads only the chosen", async () => {
    const sizes = [12, 3, 890, 40, 1, 0, 150, 7, 260, 25, ...Array.from({ length: 49 }, (_unused, i) => (i * 7) % 31)];
    const all = sizes.map((n, p) => project(p, n));
    for (const host of [CHATGPT, CLAUDE, CLAUDE_CODE]) {
      const asked = serve(all);
      const { panel, model, result } = await view(host);
      const family = host === CLAUDE ? "claude" : "other";

      expect(idsOf(model).sort(), host.userAgent).toEqual(all.map((p) => p.id).sort());
      expect(new Set(idsOf(model)).size).toBe(59);
      expect(reads(asked)).toHaveLength(1);
      expect(reads(asked)[0]!.project_ids!.split(","), host.userAgent).toEqual(panel.projects.map((p) => p.id));
      for (const shown of panel.projects) {
        expect(shown.blueprints).toEqual(all.find((p) => p.id === shown.id)!.blueprints);
      }
      expect(panel.projects.map((p) => p.id)).not.toContain(all[2]!.id);
      expect(model.other_projects!.find((p) => p.project_id === all[2]!.id)).toEqual({ project_id: all[2]!.id, name: all[2]!.name, blueprint_count: 890 });
      expect(Object.keys(panel).sort()).toEqual(["count", "projects"]);
      expect(model.projects).toEqual(panel.projects);
      expect(model.more_projects).toBe(true);
      expect(model.other_projects_note).toBe(OTHER_PROJECTS_NOTE);
      expect(model).not.toHaveProperty("blueprints_cut");
      expect(bytesOf(panel.projects)).toBeLessThanOrEqual(BUDGET);
      expect(fitsHost(model, family), host.userAgent).toBe(true);
      expect(result.content[0]!.text!.length).toBeLessThanOrEqual(family === "claude" ? 140_000 : 30_000);
    }
  });

  it("a heavy project in the middle is passed over and the projects after it still get their blueprints", async () => {
    const all = [project(1, 3), project(2, 900), project(3, 3), project(4, 2)];
    const asked = serve(all);
    const { panel, model } = await view();

    expect(panel.projects.map((p) => p.id)).toEqual([all[0]!.id, all[2]!.id, all[3]!.id]);
    expect(panel.projects.map((p) => p.blueprints.length)).toEqual([3, 3, 2]);
    expect(model.other_projects).toEqual([{ project_id: all[1]!.id, name: all[1]!.name, blueprint_count: 900 }]);
    expect(reads(asked)[0]!.project_ids).toBe([all[0]!.id, all[2]!.id, all[3]!.id].join(","));
    expect(model).not.toHaveProperty("blueprints_cut");
  });

  it("a project whose count understates its sheets is passed over once read, and the next one is still shown", async () => {
    const all: Project[] = [project(1, 3), { ...project(2, 900), count: 3 }, project(3, 3)];
    const asked = serve(all);
    const { panel, model } = await view();

    expect(reads(asked)[0]!.project_ids!.split(",")).toHaveLength(3);
    expect(panel.projects.map((p) => p.id)).toEqual([all[0]!.id, all[2]!.id]);
    expect(model.other_projects).toEqual([{ project_id: all[1]!.id, name: all[1]!.name, blueprint_count: 3 }]);
    expect(bytesOf(panel.projects)).toBeLessThanOrEqual(BUDGET);
  });

  it("a project whose id is not of the API layer's id shape is never asked for by project_ids, and the others are in place", async () => {
    const odd = { ...project(2, 3), id: "proj.with/odd id" };
    const all = [project(1, 3), odd, project(3, 2)];
    const asked = serve(all);
    const { panel, model, result } = await view();

    expect(result).not.toHaveProperty("isError");
    expect(reads(asked)[0]!.project_ids).toBe([all[0]!.id, all[2]!.id].join(","));
    expect(panel.projects.map((p) => p.id)).toEqual([all[0]!.id, all[2]!.id]);
    expect(model.other_projects).toEqual([{ project_id: odd.id, name: odd.name, blueprint_count: 3 }]);
  });

  it("no project fits whole and the newest has an odd id: the newest of the API layer's id shape is cut", async () => {
    const all = [{ ...project(1, 900), id: "odd.id" }, project(2, 800)];
    const asked = serve(all);
    const { panel, model } = await view(CLAUDE);

    expect(reads(asked).map((a) => a.project_ids)).toEqual([all[1]!.id]);
    expect(panel.projects.map((p) => p.id)).toEqual([all[1]!.id]);
    expect(model.blueprints_cut).toMatchObject({ project_id: all[1]!.id, total: 800 });
    expect(model.other_projects!.map((p) => p.project_id)).toEqual(["odd.id"]);
  });

  it("an empty project, which has no count, is read and shown with its empty list", async () => {
    serve([project(1, 0), project(2, 1)]);
    const { panel, model } = await view();
    expect(panel.projects.map((p) => p.blueprints.length)).toEqual([0, 1]);
    expect(model).not.toHaveProperty("other_projects");
  });

  it("the panel never holds a project whose blueprints were not read", async () => {
    const all = [project(1, 900), project(2, 4), project(3, 700), project(4, 1)];
    serve(all);
    const { panel } = await view(CLAUDE);
    for (const shown of panel.projects) expect(shown.blueprints).toHaveLength(all.find((p) => p.id === shown.id)!.blueprints.length);
  });

  it("50 projects of 90 blueprints: whole projects from the top, within the budget, the rest named to the model", async () => {
    const all = Array.from({ length: 50 }, (_unused, p) => project(p, 90));
    serve(all);
    const { panel, model } = await view(CLAUDE);

    expect(panel.projects.length).toBeGreaterThan(1);
    expect(panel.projects.length).toBeLessThan(50);
    expect(bytesOf(panel.projects)).toBeLessThanOrEqual(BUDGET);
    expect(panel.projects.map((p) => p.id)).toEqual(all.slice(0, panel.projects.length).map((p) => p.id));
    for (const p of panel.projects) expect(p.blueprints).toHaveLength(90);
    expect(panel.count).toBe(panel.projects.length);
    expect(model.other_projects!.map((p) => p.project_id)).toEqual(all.slice(panel.projects.length).map((p) => p.id));
    expect(model.more_projects).toBe(true);
    expect(model).not.toHaveProperty("blueprints_cut");
  });

  it("a client outside the measured hosts gets a smaller panel, within TEXT_BYTES", async () => {
    const all = Array.from({ length: 50 }, (_unused, p) => project(p, 90));
    serve(all);
    const wide = (await view(CLAUDE)).panel.projects.length;
    serve(all);
    const { model, result } = await view(CLAUDE_CODE);
    expect(model.projects.length).toBeGreaterThan(0);
    expect(model.projects.length).toBeLessThan(wide);
    expect(Buffer.byteLength(result.content[0]!.text!, "utf8")).toBeLessThanOrEqual(30_000);
  });

  it("more than 50 projects that fit: 50 get their blueprints, the rest are named, and more_projects is to the model only", async () => {
    const all = Array.from({ length: 51 }, (_unused, p) => project(p, 1));
    const asked = serve(all);
    const { panel, model } = await view();

    expect(panel.projects).toHaveLength(50);
    expect(reads(asked)[0]!.project_ids!.split(",")).toHaveLength(50);
    expect(model.other_projects!.map((p) => p.project_id)).toEqual([all[50]!.id]);
    expect(panel).not.toHaveProperty("more_projects");
    expect(model.more_projects).toBe(true);
  });

  it("more than one names page: more_projects is set though every named project is shown", async () => {
    const all = Array.from({ length: 201 }, (_unused, p) => project(p, 0));
    serve(all);
    const { model } = await view(CLAUDE);
    expect(model.more_projects).toBe(true);
    expect(model).not.toHaveProperty("projects_not_listed");
    expect(model.projects_not_listed_note).toBe(notListedNote(false, true));
  });

  it("names alone over what the host takes: the projects left out are counted, and list_blueprints is named as the way to all of them", async () => {
    const all = Array.from({ length: 200 }, (_unused, p) => ({ ...project(p, 1), name: `Tower ${p} ${"x".repeat(1_000)}` }));
    serve(all);
    const { panel, model, result } = await view(CLAUDE);

    const named = idsOf(model);
    expect(named.length).toBeLessThan(200);
    expect(named).toEqual(all.slice(0, named.length).map((p) => p.id));
    expect(model.projects_not_listed).toBe(200 - named.length);
    expect(model.projects_not_listed_note).toBe(notListedNote(true, false));
    expect(model.projects_not_listed_note).toContain("list_blueprints without project_id lists every project of this account");
    expect(model.more_projects).toBe(true);
    expect(Object.keys(panel).sort()).toEqual(["count", "projects"]);
    expect(panel.count).toBe(panel.projects.length);
    expect(fitsHost(JSON.parse(result.content[0]!.text!), "claude")).toBe(true);
  });

  it("an account that fits whole says nothing of projects not listed", async () => {
    serve([project(1, 8), project(2, 3)]);
    const { model } = await view();
    expect(model).not.toHaveProperty("projects_not_listed");
    expect(model).not.toHaveProperty("projects_not_listed_note");
  });
});

describe("view_projects keeps its answer within what a host takes", () => {
  it("an account whose only project is over the budget: the cut is named, and no other project is claimed", async () => {
    const big = project(1, 900);
    serve([big]);
    const { panel, model } = await view(CLAUDE);

    expect(panel.projects).toHaveLength(1);
    const shown = panel.projects[0]!.blueprints;
    expect(shown.length).toBeGreaterThan(0);
    expect(shown).toEqual(big.blueprints.slice(0, shown.length));
    expect(bytesOf(panel.projects)).toBeLessThanOrEqual(BUDGET);
    // One more blueprint would not have fit.
    expect(bytesOf(panel.projects) + bytesOf([big.blueprints[shown.length]]) - 1).toBeGreaterThan(BUDGET);
    expect(model.blueprints_cut).toEqual({ project_id: big.id, shown: shown.length, total: 900 });
    expect(model).not.toHaveProperty("more_projects");
    expect(model).not.toHaveProperty("other_projects");
  });

  it("the cut is within TEXT_BYTES for a client outside the measured hosts", async () => {
    serve([project(1, 900)]);
    const { model, result } = await view(CLAUDE_CODE);
    expect((model.blueprints_cut as { shown: number }).shown).toBeGreaterThan(0);
    expect(Buffer.byteLength(result.content[0]!.text!, "utf8")).toBeLessThanOrEqual(30_000);
  });

  it("no project fits whole: the newest is cut, and the others are named to the model", async () => {
    const all = [project(1, 900), project(2, 800)];
    serve(all);
    const { panel, model } = await view(CLAUDE);

    expect(panel.projects.map((p) => p.id)).toEqual([all[0]!.id]);
    expect(model.blueprints_cut).toMatchObject({ project_id: all[0]!.id, total: 900 });
    expect(model.other_projects).toEqual([{ project_id: all[1]!.id, name: all[1]!.name, blueprint_count: 800 }]);
    expect(model.more_projects).toBe(true);
  });

  it("a newest project over the budget is passed over whole when a later one fits", async () => {
    const big = project(1, 900);
    serve([big, project(2, 3)]);
    const { panel, model } = await view(CLAUDE);

    expect(panel.projects.map((p) => p.id)).toEqual([project(2, 0).id]);
    expect(model).not.toHaveProperty("blueprints_cut");
    expect(model.other_projects).toEqual([{ project_id: big.id, name: big.name, blueprint_count: 900 }]);
  });

  it("a cut list of demo projects gets no first-run hint: it is not known to be the whole account", async () => {
    const demos = [1, 2].map((p) => ({ ...project(p, 900), is_demo: true }));
    serve(demos);
    const { model } = await view();

    expect(model.more_projects).toBe(true);
    expect(model).not.toHaveProperty("next_step");
  });

  it("a sole demo project cut to fit gets no first-run hint either", async () => {
    serve([{ ...project(1, 900), is_demo: true }]);
    const { model } = await view();

    expect(model).toHaveProperty("blueprints_cut");
    expect(model).not.toHaveProperty("next_step");
  });

  it("a whole demo-only list keeps its first-run hint", async () => {
    serve([{ ...project(1, 8), is_demo: true }]);
    const { model } = await view();

    expect(model).not.toHaveProperty("more_projects");
    expect(model).toHaveProperty("next_step");
  });
});

// TRANSITIONAL: remove with the fallback in names-first.ts.
describe("view_projects on an API layer without include=blueprint_count or project_ids", () => {
  it("refusing the include: one request for the newest 45 projects with their blueprints, as before", async () => {
    const all = Array.from({ length: 50 }, (_unused, p) => project(p, 90));
    const asked = serve(all, [], { counts: false });
    const { panel, model } = await view();

    expect(asked.slice(1)).toEqual([{ limit: "45", include: "blueprints", project_ids: null }]);
    expect(bytesOf(panel.projects)).toBeLessThanOrEqual(BUDGET);
    expect(panel.projects.map((p) => p.id)).toEqual(all.slice(0, panel.projects.length).map((p) => p.id));
    expect(model.more_projects).toBe(true);
    expect(model).not.toHaveProperty("other_projects");
  });

  it("ignoring project_ids: an answer with a project not asked for is not shown, and the panel is built as before", async () => {
    const all = [project(1, 900), project(2, 3)];
    const asked = serve(all, [], { ids: false });
    const { panel, model } = await view(CLAUDE);

    expect(asked.map((a) => a.include)).toEqual(["blueprint_count", "blueprints", "blueprints"]);
    expect(asked[2]!.limit).toBe("45");
    expect(panel.projects.map((p) => p.id)).toEqual([all[0]!.id]);
    expect(model).toHaveProperty("blueprints_cut");
    expect(model).not.toHaveProperty("other_projects");
  });
});
