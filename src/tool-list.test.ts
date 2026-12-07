import { createHash } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import baseline from "./__fixtures__/tools-v27.json" with { type: "json" };
import { asV1 } from "./testing/v1-descriptor.ts";
import baseline1026 from "./__fixtures__/tools-2026-10-26.sha256.json" with { type: "json" };
import { connect, stubApi, structured } from "./testing/harness.ts";
import {
  BLUEPRINT_ID_PARAM,
  DETECTION_LIMITS,
  FIRST_RESULT_RULE,
  PROCESSING_REASON,
  PROJECT_ID_PARAM,
  RESULT_LINK,
  UPLOAD_PANEL_STATE,
  VIEW_BLUEPRINT_IMAGE,
  WAIT_FOR_READY,
} from "./query/descriptions.ts";

// list_blueprints finds a project by its name; these words and one optional input are all it adds.
const PROJECT_NAME_WORDS: [string, string][] = [
  [
    " When the user names a project, pass that name as project_name, exactly as the user wrote it: Kamai finds the project by its name among all of the user's projects, so never match a name against a list of projects yourself. When several projects have that name, the result lists them all: ask the user which one they mean and never pick one yourself.",
    "",
  ],
  [
    "When the user names a project, pass that name as project_name instead.",
    "To find a project by its name, leave project_id out: every project is listed with its name and id.",
  ],
];
const withoutProjectName = (tool: Tool): Tool => {
  if (tool.name !== "list_blueprints") return tool;
  let json = JSON.stringify(tool);
  for (const [now, then] of PROJECT_NAME_WORDS) {
    expect(json, now).toContain(now);
    json = json.replace(now, then);
  }
  const back = JSON.parse(json) as Tool;
  const schema = back.inputSchema as { properties: Record<string, unknown> };
  const { project_name: _n, ...properties } = schema.properties;
  return { ...back, inputSchema: { ...schema, properties } };
};

// open_kamai opens a given project or sheet; these words and two optional inputs are all it adds.
const OPEN_KAMAI_SHEET =
  "Pass blueprint_id to open that sheet directly, or project_id to open that project, when the user names one.";
const withoutSheetInputs = (schema: unknown) => {
  const { project_id: _p, blueprint_id: _b, ...others } = (schema as { properties: Record<string, unknown> }).properties;
  return { ...(schema as object), properties: others };
};

// open_kamai's url names no address and no setting. Undo that and it is the text it was.
const OPEN_KAMAI_URL_WORDS: [string, string] = [
  "Which Kamai to open; leave it out for the default.",
  "Which Kamai to open. One of: https://app.kamai.io. Defaults to the first, so a tunnelled dev build can be made the default via KAMAI_APP_ORIGINS without changing the call.",
];
const withoutUrlWords = (schema: unknown) => {
  const { properties } = schema as { properties: Record<string, { description?: string }> };
  expect(properties.url!.description).toBe(OPEN_KAMAI_URL_WORDS[0]);
  return { ...(schema as object), properties: { ...properties, url: { ...properties.url, description: OPEN_KAMAI_URL_WORDS[1] } } };
};

// view_blueprint says it sends the sheet's image and takes refs, box, grid and cursor. Undo that and it is
// the descriptor it was.
const SHEET_IMAGE_INPUTS = ["refs", "box", "grid", "cursor"];
const withoutSheetImage = (tool: Tool): Tool => {
  if (tool.name !== "view_blueprint") return tool;
  expect(tool.description, tool.name).toContain(VIEW_BLUEPRINT_IMAGE);
  const schema = tool.inputSchema as { properties: Record<string, unknown> };
  for (const key of SHEET_IMAGE_INPUTS) expect(schema.properties[key], key).toBeDefined();
  const properties = Object.fromEntries(Object.entries(schema.properties).filter(([key]) => !SHEET_IMAGE_INPUTS.includes(key)));
  return { ...tool, description: tool.description!.replace(VIEW_BLUEPRINT_IMAGE, ""), inputSchema: { ...schema, properties } };
};

// The count description rules out a duplicate query only, and points at the drawing. Undo that and it is
// the sentence it was.
const OLD_FIRST_RESULT_RULE =
  "Read the answer as it is. Your first result IS the answer, a zero included; do not re-query it a different way.";
const withoutFirstResultRule = (tool: Tool): Tool => {
  expect(JSON.stringify(tool), tool.name).toContain(FIRST_RESULT_RULE);
  return JSON.parse(JSON.stringify(tool).replace(FIRST_RESULT_RULE, OLD_FIRST_RESULT_RULE)) as Tool;
};

// count_elements and find_elements explain the exclusion reason processing. Undo that
// and they are as they were.
const withoutProcessingReason = (tool: Tool): Tool => {
  expect(tool.description, tool.name).toContain(` ${PROCESSING_REASON}`);
  return { ...tool, description: tool.description!.replace(` ${PROCESSING_REASON}`, "") };
};

const LINKED = new Set(["update_elements", "create_folder", "move_elements", "create_project", "update_project", "cancel_job", "finalize_blueprint_upload"]);

// Deploy safety. With KAMAI_QUERY_TOOLS unset this server must advertise exactly today's
// tools plus list_blueprints, and no existing tool's structuredContent may gain or lose a
// field: hosts pin descriptors, and ChatGPT's directory freezes them.

const TODAY = [
  "list_projects",
  "view_projects",
  "get_project",
  "get_blueprint",
  "view_blueprint",
  "view_takeoff",
  "list_elements",
  "list_folders",
  "update_elements",
  "create_folder",
  "move_elements",
  "set_opening_height",
  "create_project",
  "update_project",
  "list_jobs",
  "get_job",
  "cancel_job",
  "request_blueprint_upload",
  "finalize_blueprint_upload",
  "view_upload",
  "open_kamai",
  "download_plan",
];

const APP_ONLY_TODAY = [
  "list_projects",
  "get_project",
  "get_blueprint",
  "request_blueprint_upload",
  "finalize_blueprint_upload",
];

type Tool = {
  name: string;
  title?: string;
  description?: string;
  annotations?: Record<string, unknown>;
  outputSchema?: unknown;
  inputSchema?: unknown;
  _meta?: { ui?: { visibility?: string[] } };
};

const isAppOnly = (tool: Tool) => {
  const visibility = tool._meta?.ui?.visibility;
  return Array.isArray(visibility) && visibility.length === 1 && visibility[0] === "app";
};

async function listTools(queryTools: boolean, chatgpt = false, printedTables = true): Promise<Tool[]> {
  const client = await connect({ queryTools, printedTables }, { chatgpt });
  return ((await client.listTools()).tools as Tool[]).map(asV1);
}

/** Every `description` string anywhere in a tool descriptor: the tool's own and every
 * parameter's and output field's describe(). */
function descriptions(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) descriptions(item, out);
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (key === "description" && typeof item === "string") out.push(item);
      else descriptions(item, out);
    }
  }
  return out;
}

// A dimension written into prose is a dimension a model copies onto a real drawing.
const DIGIT_UNIT = /\d\s*(?:mm|cm|m|ft|in|%|")(?![A-Za-z])/;
const FORBIDDEN_FIGURES = ["80/210", "2.7", "2.1", "1.2"];
// set_scale must show how a scale is written; nothing else may carry a figure.
const EXEMPT = [`1'-0"`, "1:N"];

function assertNoFigures(tools: Tool[]) {
  for (const tool of tools) {
    for (const text of descriptions(tool)) {
      const stripped = EXEMPT.reduce((acc, literal) => acc.split(literal).join(""), text);
      expect(stripped, `${tool.name}: ${text.slice(0, 80)}`).not.toMatch(DIGIT_UNIT);
      for (const figure of FORBIDDEN_FIGURES) {
        expect(text.includes(figure), `${tool.name} carries ${figure}`).toBe(false);
      }
    }
  }
}

function assertHintsAndTitles(tools: Tool[]) {
  for (const tool of tools) {
    expect(tool.title, tool.name).toBeTruthy();
    for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
      expect(typeof tool.annotations?.[hint], `${tool.name}.${hint}`).toBe("boolean");
    }
  }
}

// A grader that cannot fail proves nothing: feed it the figures it exists to catch.
describe("the figure check itself", () => {
  it("catches a dimension in prose", () => {
    for (const bad of ["Ceilings are 2.7 m.", "a 90cm door", "8 ft walls", "36\" wide", "waste 10%", "12 in"]) {
      expect(() => assertNoFigures([{ name: "bad", description: bad }]), bad).toThrow();
    }
    expect(() => assertNoFigures([{ name: "bad", description: "size tag 80/210" }])).toThrow();
    // "25 in" reads as inches to the check, so prose must not put a count before "in".
    expect(() => assertNoFigures([{ name: "count", description: "at most 25 in blueprint_ids" }])).toThrow();
    expect(() => assertNoFigures([{ name: "ok", description: "up to 25 blueprints, 4 keys, a ratio written 1:N" }])).not.toThrow();
  });
});

describe("tool list, query tools off", () => {
  it("is today's list plus list_blueprints", async () => {
    const names = (await listTools(false)).map((t) => t.name);
    expect(names.sort()).toEqual([...TODAY, "list_blueprints"].sort());
  });

  it("adds only ingest_blueprint_from_chat for ChatGPT", async () => {
    const names = (await listTools(false, true)).map((t) => t.name);
    expect(names.sort()).toEqual([...TODAY, "list_blueprints", "ingest_blueprint_from_chat"].sort());
  });

  it("keeps the same app-only set, 18 visible", async () => {
    const tools = await listTools(false);
    expect(tools.filter(isAppOnly).map((t) => t.name).sort()).toEqual([...APP_ONLY_TODAY].sort());
    expect(tools.filter((t) => !isAppOnly(t))).toHaveLength(18);
  });

  it("gives every tool a title and all four hints", async () => {
    assertHintsAndTitles(await listTools(false, true));
  });

  it("advertises no closed output schema", async () => {
    for (const tool of await listTools(false, true)) {
      expect(JSON.stringify(tool.outputSchema ?? {}), tool.name).not.toContain('"additionalProperties":false');
    }
  });

  it("puts no dimension in any description", async () => {
    assertNoFigures(await listTools(false, true));
  });

  it("marks the annotation fixes", async () => {
    const tools = await listTools(false);
    const byName = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    expect(byName.update_project).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    expect(byName.update_elements).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    expect(byName.move_elements).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    expect(byName.view_upload).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.cancel_job).toMatchObject({ destructiveHint: true, idempotentHint: true });
    expect(byName.create_folder).toMatchObject({ readOnlyHint: false, idempotentHint: false });
    expect(byName.list_blueprints).toMatchObject({ readOnlyHint: true, openWorldHint: false });
  });

  // Recorded from the v27 tool list with {chatgpt: true}. Only set_opening_height (the
  // height quote) and update_project (handing_convention) change their words and inputs,
  // and list_elements its words (Kamai filters the whole sheet); the widget URIs
  // carry the version.
  it("leaves every other tool's words, inputs and widget binding as they were", async () => {
    const now = Object.fromEntries((await listTools(false, true)).map((t) => [t.name, withoutManifestRelease(withoutSheetImage(withoutUsersWords(t, { resultLink: false })))]));
    const unversioned = (meta: unknown) => JSON.stringify(meta ?? null).replace(/@v\d+/g, "@v*");
    for (const [name, before] of Object.entries(baseline as unknown as Record<string, Tool>)) {
      const after = now[name]!;
      expect(after, name).toBeDefined();
      expect(after.title, name).toBe(before.title);
      expect(unversioned(after._meta), name).toBe(unversioned(before._meta));
      if (name === "set_opening_height") continue;
      // An action tool's words end with the result-link rule, nothing else changes.
      const link = LINKED.has(name) ? ` ${RESULT_LINK}` : "";
      if (name === "list_jobs") expect(after.description, name).toMatch(/pass its `upload_id` to cancel_job/);
      else if (name === "cancel_job") expect(after.description, name).toBe(`${before.description} Cancelling a page job cancels every page of its upload that is still pending or running. \`job_id\` may also be an \`upload_id\` (from finalize_blueprint_upload or list_jobs): that cancels the whole upload. Either id is found only a few seconds after finalize, not at once; prefer the \`upload_id\` when the user wants to stop an upload.${link}`);
      else if (name === "download_plan") expect(after.description, name).toMatch(/named "Open in Kamai"/);
      else if (name === "finalize_blueprint_upload") expect(after.description, name).toBe(`${before.description} ${WAIT_FOR_READY}${link}`);
      else if (name === "ingest_blueprint_from_chat") expect(after.description, name).toBe(`${before.description}\n\n${WAIT_FOR_READY}${link}`);
      else if (name === "update_project") expect(after.description, name).toBe(`Change a project's name, description or door handing convention.${link}`);
      else if (name === "view_upload") expect(after.description, name).toBe(`${before.description} ${UPLOAD_PANEL_STATE}`);
      else if (name === "open_kamai") expect(after.description, name).toBe(`${before.description} ${OPEN_KAMAI_SHEET}`);
      else if (name !== "list_elements") expect(after.description, name).toBe(`${before.description}${link}`);
      if (name === "list_jobs") {
        // Paged: the same project_id, plus an optional limit and offset.
        const props = (after.inputSchema as { properties: Record<string, unknown>; required?: string[] });
        expect(props.properties.project_id).toEqual((before.inputSchema as typeof props).properties.project_id);
        expect(Object.keys(props.properties).sort()).toEqual(["limit", "offset", "project_id"]);
        expect(props.required).toEqual(["project_id"]);
      } else if (name === "update_project") {
        // One optional input more, handing_convention; the rest as before.
        const props = (after.inputSchema as { properties: Record<string, unknown>; required?: string[] });
        const was = before.inputSchema as typeof props;
        const { handing_convention, ...rest } = props.properties;
        expect(rest).toEqual(was.properties);
        expect(handing_convention).toBeDefined();
        expect(props.required).toEqual(was.required);
      } else if (name === "open_kamai") {
        // Two optional inputs more, project_id and blueprint_id; the rest as before.
        expect(withoutSheetInputs(withoutUrlWords(after.inputSchema))).toEqual(before.inputSchema);
      } else expect(after.inputSchema, name).toEqual(before.inputSchema);
    }
  });

  it("does not offer include_inventory without the query tools", async () => {
    const tool = (await listTools(false)).find((t) => t.name === "list_blueprints")!;
    expect(JSON.stringify(tool.inputSchema)).not.toContain("include_inventory");
    expect(tool.description).not.toContain("include_inventory");
  });
});

// ── structuredContent keys, per existing tool, with the query tools off ────────────────
// Recorded against the v27 tool list (the same calls, the same fixtures). A key
// appearing or disappearing here is a change strict clients see.

const color = { r: 1, g: 2, b: 3, a: 4 };
const geometry = {
  blueprint_id: "bp1",
  name: "Ground",
  project_id: "p1",
  project_name: "Tower",
  state: "ready",
  grid: 2000,
  image: null,
  features: [{ i: 0, id: "r0", cls: "room", name: "Room", folder: "G1", color, rings: [[0, 0, 1, 1]], area: 12.5, len: null }],
  total: 1,
  truncated: false,
  next_cursor: null,
  scale_label: "1:50",
  needs_scale: false,
  scale_unconfirmed: false,
  units: { area: "m²", length: "m" },
  text: null,
  text_total: null,
  text_next_cursor: null,
  classes: [{ cls: "room", count: 1 }],
};
const takeoff = {
  blueprint_id: "bp1",
  name: "Ground",
  project_id: "p1",
  project_name: "Tower",
  state: "ready",
  rows: [{ group: "Areas", cls: "room", folder: "G1", count: 1, area: 12.5, len: 0, color }],
  totals: { count: 1, area: 12.5, len: 0 },
  shapes: 1,
  scale_label: "1:50",
  needs_scale: false,
  scale_unconfirmed: false,
  units: { area: "m²", length: "m" },
};
const job = { id: "j1", blueprint_id: "bp1", status: "RUNNING", state: null, filename: "a.pdf", progress: 5, error_message: null, error_code: null };
const project = { id: "p1", name: "Tower", description: "", last_modified: 1, blueprints: [{ id: "bp1", name: "Ground", ready: true }] };

const EXPECTED_KEYS: Record<string, { args: Record<string, unknown>; keys: string[] }> = {
  list_projects: { args: {}, keys: ["count", "projects"] },
  view_projects: { args: {}, keys: ["count", "projects"] },
  view_blueprint: {
    args: { blueprint_id: "bp1", project_id: "p1" },
    keys: ["blueprint_id", "features", "grid", "image", "name", "needs_scale", "project_id", "project_name", "scale_label", "scale_unconfirmed", "state", "total", "truncated", "units"],
  },
  view_takeoff: {
    args: { blueprint_id: "bp1", project_id: "p1" },
    keys: ["blueprint_id", "name", "needs_scale", "project_id", "project_name", "rows", "scale_label", "scale_unconfirmed", "shapes", "state", "totals", "units"],
  },
  list_elements: {
    args: { blueprint_id: "bp1", project_id: "p1" },
    keys: ["blueprint_id", "blueprint_name", "elements", "filter_complete", "filter_scanned", "filtered", "geometry_included", "grid", "matched", "needs_scale", "next_cursor", "notes", "project_id", "project_name", "returned", "scale_label", "scale_unconfirmed", "state", "total", "truncated", "units"],
  },
  list_jobs: { args: { project_id: "p1" }, keys: ["count", "jobs"] },
  view_upload: { args: {}, keys: ["project_id", "projects", "state"] },
  open_kamai: { args: {}, keys: ["chrome", "declared_frame_domains", "expand_button", "open_in", "url"] },
  set_opening_height: { args: { blueprint_id: "bp1", project_id: "p1", ids: ["op"], tag: "door" }, keys: ["applied", "changed", "fields", "refused", "written"] },
};

describe("structuredContent of existing tools", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("has exactly the keys it had before", async () => {
    stubApi({
      "GET /v1/me": { body: { uid: "test", app_links: true } },
      "GET /v1/projects": { body: { items: [project], next_cursor: null } },
      "GET /v1/projects/p1/blueprints/bp1/geometry": { body: geometry },
      "GET /v1/projects/p1/blueprints/bp1/takeoff": { body: takeoff },
      "GET /v1/projects/p1/jobs": { body: [job] },
      "POST /v1/projects/p1/blueprints/bp1/opening-pieces": {
        body: {
          applied: true, changed: 1, fields: ["tag"], refused: [],
          written: [{ id: "op", tag: "door", height_units: null, height_m: null, feature_class: "wall_surface_with_opening" }],
        },
      },
    });
    const client = await connect({ queryTools: false });
    for (const [name, { args, keys }] of Object.entries(EXPECTED_KEYS)) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError, `${name}: ${JSON.stringify(result.content).slice(0, 200)}`).toBeFalsy();
      expect(Object.keys(structured(result)).sort(), name).toEqual([...keys].sort());
    }
  });

  it("still strips fields the closed widget schemas do not declare", async () => {
    stubApi({ "GET /v1/projects/p1/blueprints/bp1/takeoff": { body: takeoff } });
    const client = await connect({ queryTools: true });
    const result = await client.callTool({ name: "view_takeoff", arguments: { blueprint_id: "bp1", project_id: "p1" } });
    expect(structured<{ rows: object[] }>(result).rows[0]).not.toHaveProperty("folder");
  });
});

// ── query tools on ───────────────────────────────────────────────────────────────────

const QUERY_VISIBLE = [
  "count_elements",
  "find_elements",
  "calculate_wall_surface_area",
  "render_table",
  "set_scale",
  "export",
  "get_sheet_text",
  "set_rotation",
  "edit_drawing",
  "undo_edit",
  "get_geometry",
];
const QUERY_APP_ONLY = ["get_table_row_elements", "get_element_outlines"];
const PROD_FLAGS = { queryTools: true, panelSignIn: true, printedTables: true, markups: true, viewCommands: true, rotation: true };
const WATCH = { chatgpt: 37, plain: 36, claude: 35 };

describe("tool list, query tools on", () => {
  it("adds the query tools: 29 visible, 36 in all (get_printed_tables off)", async () => {
    const tools = await listTools(true, false, false);
    expect(tools.map((t) => t.name).sort()).toEqual(
      [...TODAY, "list_blueprints", ...QUERY_VISIBLE, ...QUERY_APP_ONLY].sort(),
    );
    expect(tools.filter((t) => !isAppOnly(t))).toHaveLength(29);
    expect(tools.filter(isAppOnly).map((t) => t.name).sort()).toEqual([...APP_ONLY_TODAY, ...QUERY_APP_ONLY].sort());
  });

  it("adds get_printed_tables only with KAMAI_PRINTED_TABLES", async () => {
    expect((await listTools(true, false, true)).map((t) => t.name)).toContain("get_printed_tables");
    expect((await listTools(true, false, false)).map((t) => t.name)).not.toContain("get_printed_tables");
  });

  // A watch number, not a limit: hosts' own advice (Anthropic: choice degrades past 30-50 tools; OpenAI: under 20 at the
  // start of a turn; Cursor: warns past 40 across servers). A change here is recorded with its reason, never refused.
  // Counted on production's flags (2026-11-30).
  it.each([
    ["ChatGPT", { chatgpt: true }, false, WATCH.chatgpt],
    ["no User-Agent", {}, false, WATCH.plain],
    ["Claude", { userAgent: "Claude-User" }, false, WATCH.claude],
    ["ChatGPT, Re-process on", { chatgpt: true }, true, WATCH.chatgpt + 2],
    ["no User-Agent, Re-process on", {}, true, WATCH.plain + 2],
    ["Claude, Re-process on", { userAgent: "Claude-User" }, true, WATCH.claude + 2],
  ])("shows %s the recorded number of visible tools on prod's flags", async (_host, host, reprocess, visible) => {
    const client = await connect({ ...PROD_FLAGS, reprocess }, host);
    const tools = ((await client.listTools()).tools as Tool[]).map(asV1);
    expect(tools.filter((t) => !isAppOnly(t))).toHaveLength(visible);
  });

  it("gives every tool a title and all four hints", async () => {
    assertHintsAndTitles(await listTools(true, true));
  });

  it("advertises no closed output schema", async () => {
    for (const tool of await listTools(true, true)) {
      expect(JSON.stringify(tool.outputSchema ?? {}), tool.name).not.toContain('"additionalProperties":false');
    }
  });

  it("puts no dimension in any description", async () => {
    assertNoFigures(await listTools(true, true));
  });

  // The domain rules. Claude.ai drops server instructions, so each one has to be in a
  // description the model reads.
  it("carries the domain rules in the descriptions", async () => {
    const tools = Object.fromEntries((await listTools(true)).map((t) => [t.name, t]));
    const words = ["count_elements", "find_elements", "calculate_wall_surface_area"]
      .map((name) => JSON.stringify([tools[name]!.description, tools[name]!.inputSchema]))
      .join(" ");
    for (const phrase of [
      "There is NO 'door' sub_class",
      "single swing door",
      "double swing door",
      "sliding door",
      "swing window",
      "safe room window",
      "leaves out",
      "PREFER THIS",
      "never add",
      "not detected",
      "related_to",
      "name_contains",
      "include_inventory",
    ]) {
      expect(words, phrase).toContain(phrase);
    }
    expect(words.toLowerCase()).toContain("quote");
    expect(tools.count_elements!.description).toContain("PREFER THIS");
    expect(tools.calculate_wall_surface_area!.description).toContain("room_height_quote");
  });

  // Each wording below cost a wrong filter or a wasted round trip in live model runs.
  it("words the wall tool's filters for rooms, and says when blueprint_ids is required", async () => {
    const tools = Object.fromEntries((await listTools(true)).map((t) => [t.name, t]));
    type Props = Record<string, { description?: string }>;
    const wallProps = (tools.calculate_wall_surface_area!.inputSchema as { properties: Props }).properties;
    expect(wallProps.name_contains!.description).toMatch(/ROOM's name: this picks rooms, never walls/);
    expect(wallProps.name_contains!.description).not.toMatch(/Exterior wall|Shared wall/);
    expect(wallProps.in_folder!.description).toMatch(/holds ROOMS/);
    expect(wallProps.in_folder!.description).not.toMatch(/WALL TYPE|keep a category/);
    expect(wallProps.blueprint_ids!.description).toMatch(/REQUIRED when you choose no rooms/);
    expect(wallProps.blueprint_ids!.description).not.toMatch(/Omit to cover/);
    expect(tools.calculate_wall_surface_area!.description).toMatch(/cannot choose walls by type/);
    // the shared filters on count and find still teach walls by type and by name
    const countProps = (tools.count_elements!.inputSchema as { properties: Props }).properties;
    expect(countProps.in_folder!.description).toMatch(/WALL TYPE is a folder name/);
    // feet and inches: one height, in both tools that take a height
    expect(wallProps.room_height_unit!.description).toMatch(/Feet and inches written together[^.]*ONE height/);
    const openingProps = (tools.set_opening_height!.inputSchema as { properties: Props }).properties;
    expect(openingProps.height_unit!.description).toMatch(/Feet and inches written together[^.]*ONE height/);
    // a project's id, never its name
    const listProps = (tools.list_blueprints!.inputSchema as { properties: Props }).properties;
    expect(listProps.project_id!.description).toMatch(/never its name/);
    expect(countProps.project_id!.description).toMatch(/never a name/);
  });

  // Door handing (2026-09-28): the rules a model needs to count doors by hand without
  // reporting an undetermined door as "no handing" or a zero.
  it("teaches door handing on count and find", async () => {
    const tools = Object.fromEntries((await listTools(true)).map((t) => [t.name, t]));
    type Props = Record<string, { description?: string; items?: { enum?: string[] } }>;
    for (const name of ["count_elements", "find_elements"]) {
      const props = (tools[name]!.inputSchema as { properties: Props }).properties;
      const handing = props.handing!.description!;
      expect(props.handing!.items?.enum?.sort(), name).toEqual(["LH", "LHR", "RH", "RHR"]);
      for (const phrase of [
        "Single swing doors only",
        "swings away from (push side)",
        "swings toward (pull side)",
        "not determined, never 'no handing'",
        "never where ne / not_in",
        "sub_class ['single swing door'] + where",
        '"op":"is_null"',
        "is_null without that sub_class matches every room",
        "update_elements cannot",
        "דלת שמאלית = LH",
        "דלת ימנית = RH",
        "הפוכה = LHR / RHR",
        "כיוון פתיחה = handing",
        // every clause that steers an answer, pinned (mutation survivors, 2026-09-28 review)
        "every other door, window or element has none",
        "read off the drawing's swing arc",
        "present only where a user stored them",
        "newer ones have it on nearly every single swing door",
        "This filter never counts undetermined doors",
        "`notes` says how many of the matching single swing doors have none, so say that number",
        "For the other hand use handing with the other values",
        "Users set or correct handing on the door in the Kamai app",
      ]) {
        expect(handing, `${name}: ${phrase}`).toContain(phrase);
      }
    }
    const groupBy = (tools.count_elements!.inputSchema as { properties: Props }).properties.group_by!.description!;
    expect(groupBy).toContain("sub_class ['single swing door'] + group_by ['handing']");
    expect(groupBy).toContain("['folder','sub_class','tag','handing'], the 4-key maximum: add no fifth key");
    expect(groupBy).toContain(
      "the group with no handing is not determined (with category doors it also holds every double swing and sliding door)",
    );
    const count = tools.count_elements!.description!;
    expect(count).toMatch(/left-hand or right-hand doors → sub_class \['single swing door'\] \+ group_by \['handing'\]/);
    expect(count).toContain("report the LH (or RH) group AND the not-determined group");
    expect(count).toContain("filter handing ['LH'] / ['RH'] only to list them (reverse: 'LHR' / 'RHR')");
    // the wording that took the live eval from 1/3 to 3/3 (2026-09-28)
    expect(count).toContain(
      "A door with no handing is not determined, never zero and never 'no handing': say how many are not determined, in those words.",
    );
    const find = tools.find_elements!.description!;
    expect(find).toContain("LHR / RHR = the reverse (pull-side) handings, only where a user stored them");
    expect(find).toContain("A row with no handing is not determined (or not a single swing door), never 'no handing'. Never ne / not_in on handing.");
    expect(find).toContain("Users set it in the Kamai app; update_elements cannot.");
    // the baseline tools stay frozen: no handing wording leaked into update_elements
    expect(tools.update_elements!.description).not.toMatch(/handing/i);
  });

  // KAMAI_ROTATION is outside the budget above until it is turned on: one more visible tool.
  it("keeps set_rotation's words free of figures and its hints complete", async () => {
    const client = await connect({ queryTools: true, rotation: true });
    const tools = ((await client.listTools()).tools as Tool[]).map(asV1);
    expect(tools.filter((t) => !isAppOnly(t))).toHaveLength(29);
    assertNoFigures(tools);
    assertHintsAndTitles(tools);
  });

  // Wall groups (data integrity, 2026-10-07): each tool that can filter, group or split by
  // the group says in one sentence what a group is, including that a surface follows its wall.
  it("teaches the wall group on count, find and the wall tool (KAMAI_INTEGRITY_TOOLS on)", async () => {
    type Props = Record<string, { description?: string; type?: string; items?: { type?: string; enum?: string[] } }>;
    const tools = Object.fromEntries((await integrityTools(true, true)).map((t) => [t.name, t]));
    const props = (name: string) => (tools[name]!.inputSchema as { properties: Props }).properties;
    for (const name of ["count_elements", "find_elements"]) {
      const filter = props(name).wall_group!;
      expect(filter, name).toBeDefined();
      expect(filter.type, name).toBe("array");
      expect(filter.items?.type, name).toBe("string");
      expect(filter.description, name).toMatch(/texture group folder/);
      expect(tools[name]!.description, name).toMatch(/A wall group is the texture group folder directly under Wall Areas/);
      // the release files walls in a width folder inside the group: that folder is not the group
      expect(tools[name]!.description, name).toMatch(/width folder inside a group.*is not a group: a wall's thickness is its `width`/);
      expect(tools[name]!.description, name).toMatch(/follows that wall when it moves/);
    }
    // no wall_group group key while the tool enums are pinned to the certified vocabulary
    expect(props("count_elements").group_by!.items?.enum).not.toContain("wall_group");
    expect(props("count_elements").group_by!.description).toMatch(/wall_group/);
    expect(JSON.stringify(props("find_elements").where)).toMatch(/wall_group/);
    const wallTool = tools.calculate_wall_surface_area!;
    expect(props("calculate_wall_surface_area").wall_group?.type).toBe("string");
    expect(wallTool.description).toMatch(/A wall group is the texture group folder directly under Wall Areas/);
    expect(wallTool.description).toMatch(/wall_groups_note/);
    expect(wallTool.description).toMatch(/selection does not keep wall_group/);
    expect(wallTool.description).toMatch(/never split .* yourself/);
    // the room-only wording stays: wall_group splits a room's figure, it does not choose walls
    expect(wallTool.description).toMatch(/cannot choose walls by type/);
  });

  it("marks set_scale destructive, so hosts ask before it rewrites a sheet", async () => {
    const tool = (await listTools(true)).find((t) => t.name === "set_scale")!;
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
  });

  it("steers the older tools toward the exact ones", async () => {
    const tools = Object.fromEntries((await listTools(true)).map((t) => [t.name, t]));
    expect(tools.list_elements!.description).toMatch(/^Outlines and positions of a blueprint's elements/);
    expect(tools.view_takeoff!.description).toMatch(/^Show the takeoff summary of one construction drawing/);
    expect(tools.view_takeoff!.description).toMatch(/Never show a raw id unless the user asks for one\.$/);
    for (const name of ["update_elements", "move_elements"]) {
      expect(tools[name]!.description).toContain("Pass ids from find_elements (id), count_elements (element_ids)");
      expect(JSON.stringify(tools[name]!.inputSchema)).toContain("Local ids from find_elements (id)");
    }
    expect(tools.view_blueprint!.description).toMatch(/show them with render_table and open the plan from a row\.$/);
    expect(tools.list_blueprints!.description).toContain("include_inventory");
  });
});

// One true limits sentence, a when-to-use line and the shared id texts reach every host.
describe("tool words in users' words", () => {
  const ALL_FLAGS = { ...PROD_FLAGS, reprocess: true, integrityTools: true };
  const hosts = [["ChatGPT", { chatgpt: true, userAgent: "openai-mcp/1.0.0" }], ["Claude", { userAgent: "Claude-User" }], ["no User-Agent", {}]] as const;

  it.each(hosts)("states the detection limits where a drawing comes in or is summed up: %s", async (_host, host) => {
    for (const integrity of [false, true]) {
      const client = await connect({ ...PROD_FLAGS, integrityTools: integrity }, host);
      const tools = Object.fromEntries(((await client.listTools()).tools as Tool[]).map((t) => [t.name, t]));
      const want = ["view_upload", "view_takeoff", "count_elements", ...(tools.ingest_blueprint_from_chat ? ["ingest_blueprint_from_chat"] : [])];
      for (const name of want) expect(tools[name]!.description, name).toContain(DETECTION_LIMITS);
    }
    expect(DETECTION_LIMITS).not.toMatch(/urinal|elevation/i);
  });

  it.each(hosts)("describes every visible project_id and blueprint_id: %s", async (_host, host) => {
    const client = await connect(ALL_FLAGS, host);
    // ingest_blueprint_from_chat's input schema is held to ChatGPT's fixed file schema (server.ts), so it is left as it is.
    for (const tool of ((await client.listTools()).tools as Tool[]).filter((t) => !isAppOnly(t) && t.name !== "ingest_blueprint_from_chat")) {
      const props = (tool.inputSchema as { properties?: Record<string, { description?: string }> }).properties ?? {};
      for (const key of ["project_id", "blueprint_id"]) {
        if (props[key]) expect(props[key]!.description, `${tool.name}.${key}`).toBeTruthy();
      }
    }
  });

  it("gives each tool that lacked one a when-to-use line", async () => {
    const client = await connect(ALL_FLAGS, hosts[0][1]);
    const tools = Object.fromEntries(((await client.listTools()).tools as Tool[]).map((t) => [t.name, t]));
    for (const name of [
      "list_markups", "add_markup", "update_markup", "delete_markup", "clip_markups", "quote_reprocess", "kamai_view",
      "get_sheet_text", "get_printed_tables", "edit_drawing", "get_geometry", "view_takeoff", "update_elements",
      "create_folder", "move_elements", "set_opening_height", "set_opening_type", "create_project", "update_project",
      "get_job", "cancel_job", "ingest_blueprint_from_chat", "list_elements",
    ]) {
      expect(tools[name]?.description, name).toMatch(/\bUse this (when|to)\b/);
    }
  });

  it("describes the parameters: get_job job_id, dry_run on create_folder and move_elements", async () => {
    const tools = await integrityTools(true, false, true);
    const prop = (tool: string, name: string) =>
      ((tools.find((t) => t.name === tool)!.inputSchema as { properties: Record<string, { description?: string }> }).properties[name]);
    expect(prop("get_job", "job_id")?.description).toBe("A job id from list_jobs or an upload's result.");
    for (const tool of ["create_folder", "move_elements", "update_elements"]) {
      expect(prop(tool, "dry_run")?.description, tool).toBe("Report what would change without changing it.");
    }
  });
});

describe("server instructions", () => {
  const instructionsOf = async (opts: { queryTools: boolean; instructions?: boolean }) => {
    const client = await connect(opts);
    return client.getInstructions();
  };

  it("keeps today's text with the query tools off, plus the result-link rule and next_step", async () => {
    const text = await instructionsOf({ queryTools: false });
    expect(text).toBe(
      "Tools for managing Kamai construction-blueprint projects, blueprints, and takeoffs. After an action (create, " +
        'update, move, cancel, upload, download), give its `app_url` as a link named "Open in Kamai", never as a bare ' +
        "URL; ids are for tool calls, never shown to the user unless they ask. When a result carries next_step, offer " +
        "the user that step.",
    );
    // ChatGPT reads only the start of the instructions (OpenAI MCP server guide): keep the whole base inside it.
    expect(text!.length).toBeLessThanOrEqual(512);
  });

  it("names the result link and the export rule with the query tools on", async () => {
    const text = await instructionsOf({ queryTools: true });
    expect(text).toContain('give its `app_url` as a link named "Open in Kamai"');
    expect(text).toContain("only with export or download_plan, never by writing one yourself");
    // No ids in chat replies; the instructions never ask for them.
    expect(text).not.toMatch(/reference ids/);
  });

  it("teaches the query tools when they are on", async () => {
    const text = await instructionsOf({ queryTools: true });
    expect(text).toMatch(/^Kamai turns PDF construction drawings into takeoff data: on floor plans it detects rooms, walls, doors, windows, stairs, elevators and plumbing fixtures/);
    expect(text).toContain("Blueprints (sheets) sit inside projects.");
    expect(text).toContain("list_blueprints with project_id and include_inventory");
  });

  it("can be left out, as claude.ai does", async () => {
    expect(await instructionsOf({ queryTools: true, instructions: false })).toBeUndefined();
  });
});

// ── KAMAI_INTEGRITY_TOOLS (data-integrity phase 1: openings own their pieces) ──────────
// Off (the default), the server must advertise what the 2026-10-26 baseline advertised, byte for
// byte: titles, words, inputs, OUTPUT schemas and widget bindings. Hashes rather than the
// descriptors themselves (a quarter of a megabyte); widget versions are masked as above.

const descriptorHash = (tool: Tool) =>
  createHash("sha256").update(JSON.stringify(tool).replace(/@v\d+/g, "@v*")).digest("hex").slice(0, 16);

async function integrityTools(queryTools: boolean, integrity: boolean, chatgpt = false): Promise<Tool[]> {
  const client = await connect(
    { queryTools, integrityTools: integrity, hostProbe: false, openKamaiLink: new Set() },
    { chatgpt },
  );
  return ((await client.listTools()).tools as Tool[]).map(asV1);
}

const OPENINGS_SCOPE_TOOLS = ["count_elements", "find_elements"];
// A job_id or an upload_id is found a few seconds after finalize, not at once. Undo that and
// cancel_job is the 2026-10-26 baseline's.
const CANCEL_UPLOAD_WORDS: [string, string] = [
  "whole upload. Either id is found only a few seconds after finalize, not at once; prefer the `upload_id`",
  "whole upload, and works from its first seconds, so prefer it",
];
const withoutCancelUploadWords = (tool: Tool): Tool => {
  const [now, then] = CANCEL_UPLOAD_WORDS;
  expect(tool.description, tool.name).toContain(now);
  return { ...tool, description: tool.description!.replace(now, then) } as Tool;
};

// The category guide says a
// wall_centerlines row is a segment, not a wall. Undo that and count_elements / find_elements are the 2026-10-26 baseline's.
const CENTERLINE_SEGMENTS: [string, string] = [
  "wall LENGTH, run, linear metres. A row is one line segment, not one wall (a wall cut at an opening is several), so their count is never the number of walls: report their length (they have",
  "wall LENGTH, run, linear metres (they have",
];
const withoutCenterlineSegments = (tool: Tool): Tool => {
  const [now, then] = CENTERLINE_SEGMENTS;
  expect(JSON.stringify(tool), tool.name).toContain(now);
  return JSON.parse(JSON.stringify(tool).replace(now, then)) as Tool;
};

// An element's `i` is a position that shifts as elements are added, not a stable index.
// Undo that and list_elements is the 2026-10-26 baseline's.
const ELEMENT_POSITION: [string, string] = [
  "The element's position in this list of the sheet. It shifts when elements are added or removed: refer to an element by `id`.",
  "The element's index on the sheet. Stable within one blueprint.",
];
const withoutElementPosition = (tool: Tool): Tool => {
  const [now, then] = ELEMENT_POSITION;
  if (!JSON.stringify(tool).includes(now)) return tool;
  return JSON.parse(JSON.stringify(tool).replace(now, then)) as Tool;
};

// Tool and server words in users' words, a when-to-use line, the detection limits, the
// project_id / blueprint_id texts, a shorter result-link rule and a few trims. Undo them and every tool is as it was.
const USERS_WORDS: [string, string][] = [
  [` ${DETECTION_LIMITS}`, ""],
  [
    "Show the user's construction drawings in Kamai (blueprints, floor plans and other sheets, grouped in projects) as an interactive panel. Use this when the user wants to see, browse or pick a project or drawing in Kamai, or asks which drawings they have in Kamai.",
    "Show the user's Kamai projects and their blueprints as an interactive panel. Use this whenever the user wants to see, browse or pick a project or blueprint.",
  ],
  [
    "Open an upload panel where the user picks a construction drawing PDF (a blueprint, a floor plan or a whole drawing set) and watches Kamai process it. Use this when the user wants to upload, add or import a drawing or plan to Kamai.",
    "Open an upload panel where the user can pick a blueprint PDF and watch it process. Use this whenever the user wants to upload, add or import a blueprint.",
  ],
  ["Open the Kamai app in a panel, with the user's construction drawings: browse", "Open the Kamai app in a panel: browse"],
  [
    "Import a construction drawing PDF (a blueprint, floor plan or drawing set) that the user attached to this ChatGPT message, and start processing it. Use this when the user attaches a PDF drawing and asks Kamai to read, measure or count it. Importing counts the file's pages against the user's Kamai page allowance.",
    "Ingest a blueprint PDF the user attached in this ChatGPT message and start processing.",
  ],
  [
    "Show the takeoff summary of one construction drawing (a floor plan or other blueprint sheet) as a panel, grouped by Areas / Lines / Objects with per-class counts, areas and lengths. Use this when the user wants an overview of what was measured on a sheet.",
    "Show one blueprint's take-off summary panel, grouped by Areas / Lines / Objects with per-class counts, areas and lengths.",
  ],
  [" Use this to follow one page's processing by its job id.", ""],
  [" Use this when the user asks to stop an upload or its processing.", ""],
  [" Use this when the user wants a new project for their drawings.", ""],
  [" Use this when the user asks for such a change.", ""],
  [" Use this when the user asks for a new folder.", ""],
  [" Use this when the user asks to put them in another folder.", ""],
  [" Use this when the user asks what is marked up on a sheet.", ""],
  [" Use this when the user asks to cloud, highlight or note something on a sheet.", ""],
  [" Use this when the user asks to change one.", ""],
  [" Use this when the user asks to remove one.", ""],
  [" Use this when the user wants an area of a sheet as a file to send or print.", ""],
  [" Use this when the user asks Kamai to analyse sheets again.", ""],
  [" Use this when the user asks to see something in that panel.", ""],
  [" Use this when the user asks what a sheet says.", ""],
  [" Use this when the user asks about a schedule or other table on a drawing.", ""],
  [" Use this when the user asks to add, delete, retype or rename elements on a sheet, or move them between folders.", ""],
  [" Use this to place or find things before edit_drawing.", ""],
  [" Use this when the user states one of them.", ""],
  [" Use this when the user states how tall doors or windows are.", ""],
  [" Use this when the user corrects what an opening is.", ""],
  [
    "ask the user which one they mean, showing each one's name and when it was last modified, and never pick one yourself.",
    "ask the user which one they mean and never pick one yourself.",
  ],
  [
    "- doors → category doors (class opening alone also counts every window).",
    "- doors → category doors. There is NO 'door' sub_class, and class opening alone also counts every window.",
  ],
  [
    "split on. Independent counts",
    "split on. A second count that only changes group_by, class or wording is the same question asked twice. Independent counts",
  ],
  [
    "and its outline. Use this when the user asks where elements are or what shape they have.\n\nNarrow it",
    "and its outline. This is the per-element counterpart to `view_takeoff`, which returns only per-class totals — use view_takeoff for quantities, and this when the user asks about particular elements, their sizes, where they are, or what is inside one folder.\n\nNarrow it",
  ],
  [
    "Positions are page fractions from the top-left, 0..1 on each axis, as get_sheet_text's bbox: box [x0, y0, x1, y1], point [x, y].",
    "Positions are fractions of the page from its top-left corner, 0..1 on each axis, the same as get_sheet_text's bbox: a box is [x0, y0, x1, y1], a point [x, y].",
  ],
  [
    "Name a markup to the user by its kind, Δ number, text or what it points at, never by its id or version.",
    "In replies, name a markup by what it is: its kind, a cloud's Δ number, a note's text and the room or element it points at. Its id and version are for update_markup and delete_markup, not for the user.",
  ],
  // the size trims that paid for list_elements' when-to-use line and the parameter texts below
  [
    "`highlight` and `element_ids` together draw the union; neither draws every element.",
    "Choose what is drawn with `highlight` (what to show, in plain words: doors, windows, rooms, walls, a class such as sink, or a folder name from the drawing) and/or `element_ids` (exact elements, from list_elements or a selection in the plan view). Both together draw the union; neither draws every element.",
  ],
  [
    "`highlight` and `element_ids` choose what is drawn: together the union, neither draws every element.",
    "Choose what is drawn with `highlight` (what to show, in plain words: doors, windows, rooms, walls, a class such as sink, or a folder name from the drawing) and/or `element_ids` (exact elements); both together draw the union, neither draws every element.",
  ],
  [
    "Id from list_blueprints, never a name. Optional when blueprint_ids is given",
    "The project's id (list_blueprints lists them), never its name. Optional when blueprint_ids is given",
  ],
  [
    "Zoom the image to [x0, y0, x1, y1] in fractions of the page from the top-left; with grid, in list_elements units. Not with refs.",
    "Zoom the image to [x0, y0, x1, y1], x first from the top-left, in fractions of the page as get_sheet_text gives a word's bbox. With grid, in list_elements units instead. Not with refs.",
  ],
  ["Return rings, lines and pts for each element. Default true.", "Return rings, lines and pts for each element. Default true — that geometry is the point of this tool. Set false for a longer, cheaper list of names and measurements."],
  [
    "Elements per page, default 50. A reduction is reported in `notes`.",
    "Elements per page. Default 50; reduced to 100 when include_geometry is true, and reduced further if the outlines on the page are large. Either reduction is reported in `notes`.",
  ],
  [
    "`next_cursor` from a previous call, passed back exactly. It is bound to the exact cls, folder and name that produced it (or to none) and refused with any others: a changed filter starts a new listing, without a cursor.",
    "`next_cursor` from a previous call, passed back exactly as it was given. A filtered cursor is an offset into one filter's matches, so it is bound to the exact cls, folder and name that produced it and is refused with any others; an unfiltered cursor counts rows and is refused if you add a filter. Change a filter and you start a new listing, without a cursor.",
  ],
  [
    "Blueprint-local id, for update_elements and move_elements. Do not show it to the user unless they ask.",
    "Blueprint-local id. Pass this to update_elements, move_elements, or create_folder. Do not show it to the user unless they ask.",
  ],
  ["Measured area in `units.area`; null for a line or a point.", "Measured area in `units.area`. Null for a line or a point, and null for everything when `needs_scale` is true."],
  ["Measured length in `units.length`; null for an area or a point.", "Measured length in `units.length`. Null for an area or a point, and null for everything when `needs_scale` is true."],
  ["Closed polygon outlines. Absent", "Closed polygon outlines, each a flat [x0,y0,x1,y1,...] run of drawing-space integers. Absent"],
  ["Open paths. Absent", "Open paths, same flat [x0,y0,...] form as rings. Absent"],
  ["Point positions. Absent", "Point positions, flat [x0,y0,...]. Absent"],
  [
    "The page spans 0..grid horizontally; y uses the same scale and runs past grid on a portrait sheet.",
    "Width of the drawing space every coordinate is expressed in. The page spans 0..grid horizontally; y uses the same scale and runs past grid on a portrait sheet.",
  ],
  [
    "True when the blueprint has no scale: every area and len is null.",
    "True when the blueprint has no scale, in which case every area and len is null. Do not derive measurements from the coordinates instead.",
  ],
  [
    "Elements in this response; check `truncated` before taking it as the whole blueprint.",
    "Elements in this response. Never assume it is the whole blueprint — check `truncated`. It can be smaller than `limit` even mid-blueprint, because a page of outlines is also held to a size budget.",
  ],
  [
    "Rows on the blueprint, folder rows included, so more than you can receive: folders are never returned.",
    "Rows in the blueprint's source collection. Higher than the number of elements you can ever receive: the folder rows of the drawing's hierarchy are counted here but carry no shape and are never returned.",
  ],
  [
    "Pass back as `cursor` for the next page, with the same cls, folder and name. Null when",
    "Pass back as `cursor` for the next page, together with the identical cls, folder and name. A filtered cursor is an offset into that one filter's matches and is refused if the filter changes. Null when",
  ],
];
// Parameter texts this change added where none was: get_job's job_id, and dry_run on create_folder and move_elements
// (update_elements had it already).
const ADDED_PARAM_TEXTS: [string, string[]][] = [
  ["A job id from list_jobs or an upload's result.", ["get_job"]],
  ["Report what would change without changing it.", ["create_folder", "move_elements"]],
];
const RESULT_LINK_BEFORE =
  "The result carries `app_url`, its page in the Kamai web app: give it to the user as a link named \"Open in Kamai\", never as a bare URL. Keep the result's ids (`reference_ids` and the rest) for later tool calls; never show a raw id unless the user asks.";
const inJson = (text: string) => JSON.stringify(text).slice(1, -1);
function withoutUsersWords(tool: Tool, { resultLink = true } = {}): Tool {
  let json = JSON.stringify(tool);
  const pairs: [string, string][] = resultLink ? [...USERS_WORDS, [RESULT_LINK, RESULT_LINK_BEFORE]] : USERS_WORDS;
  for (const [now, then] of pairs) json = json.split(inJson(now)).join(inJson(then));
  const added = ADDED_PARAM_TEXTS.filter(([, tools]) => tools.includes(tool.name)).map(([text]) => text);
  for (const id of [PROJECT_ID_PARAM, BLUEPRINT_ID_PARAM, ...added]) {
    json = json.split(`"description":${JSON.stringify(id)},`).join("").split(`,"description":${JSON.stringify(id)}`).join("");
  }
  return JSON.parse(json) as Tool;
}

// Manifest release: sheet answers declare a checked app_url, scale_assumed sits beside scale_unconfirmed,
// the room scope declares left_out_types and kept_for_level and names fixtures, the class lists carry the two exterior
// wall surface classes, and view_takeoff says it leaves them out. Undo that and every tool is as it was before.
const RELEASE_PROPS = new Set(["scale_assumed", "left_out_types", "kept_for_level"]);
const RELEASE_CLASSES = new Set(["exterior_wall_surface", "exterior_wall_surface_with_opening"]);
const RELEASE_WORDS: [string, string][] = [
  ["doors, windows and fixtures across a whole project", "doors and windows across a whole project"],
  ["rooms | walls | openings | fixtures: what was narrowed", "rooms | walls | openings: what was narrowed"],
  ["doors | windows | openings | fixtures: what a door, window or fixture query counted", "doors | windows | openings: what a door or window query counted"],
  ["room, wall, door, window or fixture query read", "room, wall, door or window query read"],
  [" Exterior wall surfaces (the building envelope's outer faces) are left out of its rows and totals.", ""],
];
const isSheetSchema = (props: Record<string, unknown>) =>
  ("ready" in props && "analysis" in props) || ("blueprint_id" in props && "progress" in props && "project_name" in props);
function withoutManifestRelease(tool: Tool): Tool {
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.filter((v) => !(typeof v === "string" && RELEASE_CLASSES.has(v))).map(walk);
    if (!value || typeof value !== "object") return value;
    const out = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)])) as Record<string, unknown>;
    const props = out.properties as Record<string, unknown> | undefined;
    if (props && typeof props === "object") {
      const sheet = isSheetSchema(props);
      out.properties = Object.fromEntries(
        Object.entries(props).filter(([k]) => !RELEASE_PROPS.has(k) && !(sheet && k === "app_url")),
      );
      if (Array.isArray(out.required)) {
        out.required = (out.required as string[]).filter((k) => !RELEASE_PROPS.has(k) && !(sheet && k === "app_url"));
      }
    }
    return out;
  };
  let json = JSON.stringify(walk(tool));
  for (const [now, then] of RELEASE_WORDS) json = json.split(JSON.stringify(now).slice(1, -1)).join(JSON.stringify(then).slice(1, -1));
  return JSON.parse(json) as Tool;
}

// A project row of list_blueprints may carry blueprint_count (a names-only page).
// Undo that and list_blueprints is the 2026-10-26 baseline's.
const withoutBlueprintCount = (tool: Tool): Tool => {
  if (tool.name !== "list_blueprints") return tool;
  const copy = JSON.parse(JSON.stringify(tool)) as Tool;
  const row = (copy.outputSchema as { properties: { projects: { items: { properties: Record<string, unknown> } } } })
    .properties.projects.items.properties;
  delete row.blueprint_count;
  return copy;
};

// list_blueprints' cursor also pages one project's blueprints. Undo that and its cursor is
// the 2026-10-26 baseline's.
const PROJECT_CURSOR_WORDS: [string, string] = [
  "next_cursor from the previous page. Without project_id it pages the list of every project; with project_id, " +
    "that project's blueprints, and only with the project_id of that page.",
  "next_cursor from the previous page, when listing every project.",
];
const withoutProjectCursor = (tool: Tool): Tool => {
  if (tool.name !== "list_blueprints") return tool;
  const [now, then] = PROJECT_CURSOR_WORDS;
  expect(JSON.stringify(tool)).toContain(JSON.stringify(now).slice(1, -1));
  return JSON.parse(JSON.stringify(tool).replace(JSON.stringify(now).slice(1, -1), JSON.stringify(then).slice(1, -1))) as Tool;
};

// Export says its #N numbers are given afresh in each file.
const EXPORT_RENUMBERED =
  " The #N numbers are given afresh in each file, in the order of the rows: once elements are added or rows change, " +
  "the same element can carry another number in the next file, so never use a #N to name an element between files.";

// Export says an Excel, spreadsheet or bill of quantities file is its xlsx table.
const EXPORT_BOQ = " When the user asks for Excel, a spreadsheet or a bill of quantities file, this makes it: a table in format xlsx.";
const withoutExportBoq = (tool: Tool): Tool => {
  expect(tool.description).toContain(EXPORT_BOQ);
  return { ...tool, description: tool.description!.replace(EXPORT_BOQ, "") };
};

const OPENINGS_SCOPE_WORDS: Record<string, [string, string]> = {
  count_elements: [
    "Rooms, walls, doors and windows across a whole project are counted on the architectural sheets when the project has any: Kamai leaves out the other disciplines' sheets that redraw them; for rooms, also a plan that draws a level again where its general floor plan is already counted (demolition, finish, signage, furniture, life-safety, power or enlarged plans) and a sheet replaced by a later issue of it; for doors and windows, the architect's own elevations, sections, details and enlarged plans where a full floor plan draws the same doors or windows. It says so in `room_scope` and `notes`: repeat that note in one sentence, and do not call that total every sheet's. Only when the user asks for every sheet (or sheet by sheet), count again with group_by blueprint_discipline, which reads every sheet in one call, or pass those blueprint_ids; a `where` filter on blueprint_discipline reads one discipline's sheets in full.",
    "Rooms and walls across a whole project are counted on the architectural sheets when the project has any: Kamai leaves out the other disciplines' sheets that redraw the same rooms and walls, and says so in `room_scope` and `notes`. Repeat that note in one sentence. To count every sheet, or one discipline, pass those blueprint_ids, a `where` filter on blueprint_discipline, or group_by blueprint_discipline.",
  ],
  find_elements: [
    "- Rooms, walls, doors and windows across a whole project come from the architectural sheets when the project has any (rooms also leave out a plan that draws an already counted level again and a sheet replaced by a later issue; doors and windows also leave out the architect's elevations, sections, details and enlarged plans where a full floor plan draws them);",
    "- Rooms and walls across a whole project come from the architectural sheets when the project has any;",
  ],
};

describe("integrity tools off", () => {
  // Every tool, the wall-group ones included: wall_group (inputs, group key, outputs, words) is
  // behind KAMAI_INTEGRITY_TOOLS like the rest, so flag off is develop byte for byte.
  it("advertises every tool exactly as the 2026-10-26 baseline did, query tools off and on", async () => {
    const recorded = baseline1026 as Record<string, Record<string, string>>;
    for (const queryTools of [false, true]) {
      const now = Object.fromEntries((await integrityTools(queryTools, false, true))
        .map((t) => [t.name, descriptorHash(withoutManifestRelease(withoutProjectName(withoutProjectCursor(withoutBlueprintCount(withoutElementPosition(t.name === "cancel_job" ? withoutCancelUploadWords(withoutUsersWords(t)) : withoutSheetImage(withoutUsersWords(t))))))))]));
      const was = { ...recorded[queryTools ? "query_on" : "query_off"] };
      for (const name of OPENINGS_SCOPE_TOOLS) if (queryTools) now[name] = was[name]!;
      if (queryTools) now.export = was.export!;
      now.open_kamai = was.open_kamai!;
      expect(now, queryTools ? "query on" : "query off").toEqual(was);
    }
  });

  it("explains the exclusion reason processing in count_elements and find_elements", async () => {
    for (const integrity of [false, true]) {
      const tools = await integrityTools(true, integrity, true);
      for (const name of OPENINGS_SCOPE_TOOLS) {
        const words = tools.find((t) => t.name === name)!.description!;
        expect(words, name).toContain(PROCESSING_REASON);
        expect(words.indexOf(PROCESSING_REASON), name).toBeGreaterThan(words.indexOf("excluded with not_analysed"));
      }
    }
  });

  it("advertises blueprint_count on a list_blueprints project row", async () => {
    const tool = (await integrityTools(true, false, true)).find((t) => t.name === "list_blueprints")!;
    expect(JSON.stringify(withoutBlueprintCount(tool))).not.toContain("blueprint_count");
    expect(JSON.stringify(tool.outputSchema)).toContain('"blueprint_count"');
  });

  it("says list_blueprints' cursor pages the projects, or with project_id that project's blueprints", async () => {
    const tool = (await integrityTools(true, false, true)).find((t) => t.name === "list_blueprints")!;
    const cursor = (tool.inputSchema as { properties: { cursor: { description: string } } }).properties.cursor;
    expect(cursor.description).toBe(PROJECT_CURSOR_WORDS[0]);
    expect(Object.keys((tool.inputSchema as { properties: object }).properties)).toEqual(["project_id", "project_name", "cursor", "include_inventory"]);
  });

  it("tells the model element positions and export numbers shift as elements are added", async () => {
    const tools = await integrityTools(true, false, true);
    const named = (name: string) => JSON.stringify(tools.find((t) => t.name === name));
    expect(named("list_elements")).toContain(ELEMENT_POSITION[0]);
    expect(named("list_elements")).not.toContain("Stable within one blueprint");
    expect(named("export")).toContain(EXPORT_RENUMBERED.trim());
  });

  it("tells the model an Excel, spreadsheet or bill of quantities file is export's xlsx table", async () => {
    for (const integrity of [false, true]) {
      const tool = (await integrityTools(true, integrity, true)).find((t) => t.name === "export")!;
      expect(tool.description).toContain(EXPORT_BOQ);
    }
  });

  // open_kamai takes project_id and blueprint_id. Undo that and the descriptor is the 2026-10-26 baseline's.
  it("changes open_kamai only by its sheet inputs, the sentence naming them and its url words", async () => {
    for (const queryTools of [false, true]) {
      const recorded = (baseline1026 as Record<string, Record<string, string>>)[queryTools ? "query_on" : "query_off"]!;
      const tool = withoutUsersWords((await integrityTools(queryTools, false, true)).find((t) => t.name === "open_kamai")!);
      expect(tool.description).toContain(OPEN_KAMAI_SHEET);
      const before = {
        ...tool,
        description: tool.description!.replace(` ${OPEN_KAMAI_SHEET}`, ""),
        inputSchema: withoutSheetInputs(withoutUrlWords(tool.inputSchema)),
      } as Tool;
      expect(descriptorHash(before)).toBe(recorded.open_kamai);
    }
  });

  // list_blueprints takes project_name. Undo that and the descriptor is the 2026-10-26 baseline's.
  it("changes list_blueprints only by its optional project_name and the words naming it", async () => {
    for (const queryTools of [false, true]) {
      const recorded = (baseline1026 as Record<string, Record<string, string>>)[queryTools ? "query_on" : "query_off"]!;
      const tool = withoutUsersWords((await integrityTools(queryTools, false, true)).find((t) => t.name === "list_blueprints")!);
      const schema = tool.inputSchema as { properties: Record<string, { type?: string; maxLength?: number; description?: string }>; required?: string[] };
      expect(schema.properties.project_name).toMatchObject({ type: "string", maxLength: 200 });
      expect(schema.properties.project_name!.description).toMatch(/as the user wrote it/);
      expect(schema.properties.project_id!.description).toMatch(/never its name/);
      expect(schema.required ?? []).not.toContain("project_name");
      expect(descriptorHash(withoutManifestRelease(withoutProjectName(withoutProjectCursor(withoutBlueprintCount(tool)))))).toBe(recorded.list_blueprints);
    }
  });

  // Export offers a plain csv instead of csv_cf. Undo that and the descriptor is the 2026-10-26 baseline's.
  it("changes export only by trading csv_cf for a plain csv", async () => {
    const recorded = (baseline1026 as Record<string, Record<string, string>>).query_on!;
    const tool = withoutExportBoq(withoutUsersWords((await integrityTools(true, false, true)).find((t) => t.name === "export")!));
    const schema = tool.inputSchema as { properties: Record<string, { enum?: string[] }> };
    const props = schema.properties;
    const format = props.format!;
    const out = tool.outputSchema as { properties: Record<string, unknown>; required: string[] };
    const { csv: _csv, rows: _rows, columns: _columns, ...fileProps } = out.properties;
    const before = {
      ...tool,
      description: tool
        .description!.replace(
          "the numbered plan picture), `csv` (the table itself as CSV text in this result: see below). Give ",
          "the numbered plan picture), `csv_cf` (a CSV in the Contractor Foreman import layout). Give ",
        )
        .replace(EXPORT_RENUMBERED, "")
        .replace("never build a spreadsheet or PDF yourself", "never build a spreadsheet, PDF or CSV yourself")
        .replace(/`csv` takes a `selection`[^]*?export it as xlsx then\.\n\nFor xlsx, pdf and png, give/, "Give"),
      inputSchema: { ...schema, properties: { ...props, format: { ...format, enum: [...format.enum!.filter((f) => f !== "csv"), "csv_cf"] } } },
      outputSchema: { ...out, properties: fileProps, required: ["format", "url", "file_name", "bytes", "expires_in"] },
    } as Tool;
    expect(descriptorHash(before)).toBe(recorded.export);
  });

  // Room-scope/5 (doors and windows narrowed) and room-scope/6 (redraws): count_elements and
  // find_elements change only their room-scope passage and the room_scope output. Put back as they were on 2026-10-26.
  it("changes count_elements and find_elements only in their room-scope words and output", async () => {
    const recorded = (baseline1026 as Record<string, Record<string, string>>).query_on!;
    const tools = Object.fromEntries((await integrityTools(true, false, true)).map((t) => [t.name, withoutManifestRelease(withoutUsersWords(t))]));
    const oldScope = (tools.calculate_wall_surface_area!.outputSchema as { properties: Record<string, unknown> }).properties.room_scope;
    for (const name of OPENINGS_SCOPE_TOOLS) {
      const tool = withoutCenterlineSegments(withoutProcessingReason(name === "count_elements" ? withoutFirstResultRule(tools[name]!) : tools[name]!));
      const [now, then] = OPENINGS_SCOPE_WORDS[name]!;
      expect(tool.description, name).toContain(now);
      const out = tool.outputSchema as { properties: Record<string, unknown> };
      expect(JSON.stringify(out.properties.room_scope), name).toMatch(/left_out_sheets.*doors \| windows \| openings|doors \| windows \| openings.*left_out_sheets/);
      const before = {
        ...tool,
        description: tool.description!.replace(now, then),
        outputSchema: { ...out, properties: { ...out.properties, room_scope: oldScope } },
      } as Tool;
      expect(descriptorHash(before), name).toBe(recorded[name]);
    }
  });

  it("advertises the manifest release: each change is there, and undone it is the tool as it was", async () => {
    const tools = Object.fromEntries((await integrityTools(true, false, true)).map((t) => [t.name, t]));
    const json = (name: string) => JSON.stringify(tools[name]);
    const scope = (tools.count_elements!.outputSchema as { properties: Record<string, { properties: Record<string, unknown> }> })
      .properties.room_scope!.properties;
    expect(Object.keys(scope)).toEqual(expect.arrayContaining(["left_out_types", "kept_for_level"]));
    for (const name of ["count_elements", "find_elements"]) expect(json(name), name).toContain("doors, windows and fixtures across a whole project");
    for (const name of ["list_elements", "view_takeoff", "view_blueprint"]) expect(json(name), name).toContain('"scale_assumed"');
    expect(tools.view_takeoff!.description).toContain(RELEASE_WORDS[4]![0].trim());
    for (const name of ["list_blueprints", "get_blueprint", "get_project", "list_projects"]) expect(json(name), name).toContain('"app_url"');
    const classes = (tools.count_elements!.inputSchema as { properties: { class: { items: { enum: string[] } } } }).properties.class.items.enum;
    expect(classes).toEqual(expect.arrayContaining([...RELEASE_CLASSES]));
    for (const tool of Object.values(tools)) expect(JSON.stringify(withoutManifestRelease(tool)), tool.name).not.toMatch(/scale_assumed|left_out_types|kept_for_level|exterior_wall_surface/);
  });

  it("keeps wall_group out of every input, group key and word", async () => {
    const tools = await integrityTools(true, false, true);
    expect(JSON.stringify(tools)).not.toMatch(/wall_group/);
  });

  // The check above is only worth something if it can fail: one changed word must show.
  it("would notice one changed word", async () => {
    const tool = withoutUsersWords((await integrityTools(false, false)).find((t) => t.name === "set_opening_height")!);
    const recorded = (baseline1026 as Record<string, Record<string, string>>).query_off!.set_opening_height;
    expect(descriptorHash(tool)).toBe(recorded);
    expect(descriptorHash({ ...tool, description: `${tool.description} ` })).not.toBe(recorded);
  });

  it("is what an unset flag gives", async () => {
    const names = (await listTools(true)).map((t) => t.name);
    expect(names).not.toContain("set_opening_type");
  });
});

describe("integrity tools on", () => {
  it("adds set_opening_type and nothing else", async () => {
    for (const queryTools of [false, true]) {
      const off = (await integrityTools(queryTools, false)).map((t) => t.name);
      const on = (await integrityTools(queryTools, true)).map((t) => t.name);
      expect(on.sort()).toEqual([...off, "set_opening_type"].sort());
    }
  });

  // set_opening_type is one visible tool on top of every list. Against the budget above (27,
  // ChatGPT and get_printed_tables included) that is 28 of 27: one over. Pinned so the
  // number is a decision someone sees, not a drift.
  it("counts the visible tools it adds", async () => {
    const visible = async (q: boolean, chatgpt: boolean, printedTables = false) =>
      (
        (await (
          await connect({ queryTools: q, integrityTools: true, printedTables, hostProbe: false, openKamaiLink: new Set() }, { chatgpt })
        ).listTools()).tools as Tool[]
      ).filter((t) => !isAppOnly(t)).length;
    // The 2026-10-26 baseline shows 18 / 29 / 30 / 31: the flag adds set_opening_type and nothing else.
    expect(await visible(false, false)).toBe(19);
    expect(await visible(true, false)).toBe(30);
    expect(await visible(true, true)).toBe(31);
    expect(await visible(true, true, true)).toBe(32);
  });

  it("gives every tool a title and all four hints, and no closed output schema", async () => {
    for (const queryTools of [false, true]) {
      const tools = await integrityTools(queryTools, true, true);
      assertHintsAndTitles(tools);
      for (const tool of tools) {
        expect(JSON.stringify(tool.outputSchema ?? {}), tool.name).not.toContain('"additionalProperties":false');
      }
    }
  });

  it("puts no dimension in any description", async () => {
    assertNoFigures(await integrityTools(false, true, true));
    assertNoFigures(await integrityTools(true, true, true));
  });

  it("marks set_opening_type a destructive, idempotent write the model can see", async () => {
    const tool = (await integrityTools(false, true)).find((t) => t.name === "set_opening_type")!;
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    expect(tool._meta?.ui).toBeUndefined();
    type Props = Record<string, { enum?: string[]; description?: string }>;
    const props = (tool.inputSchema as { properties: Props; required?: string[] }).properties;
    expect(Object.keys(props).sort()).toEqual(["blueprint_id", "ids", "project_id", "type"]);
    expect(props.type!.enum!.sort()).toEqual(
      ["door", "double swing door", "safe room window", "single swing door", "sliding door", "swing window", "window"].sort(),
    );
    expect(tool.description).toMatch(/never because of its size/);
    expect(tool.description).toMatch(/both sides of the wall/);
    expect(tool.description).toContain("wall_surface_with_opening");
  });

  it("teaches set_opening_height the opening, the sill and metres", async () => {
    const tool = (await integrityTools(true, true)).find((t) => t.name === "set_opening_height")!;
    type Props = Record<string, { description?: string; enum?: string[]; minimum?: number; maximum?: number }>;
    const props = (tool.inputSchema as { properties: Props }).properties;
    expect(Object.keys(props).sort()).toEqual(
      ["blueprint_id", "height", "height_quote", "height_unit", "ids", "project_id", "sill", "sill_quote", "sill_unit", "tag", "width_m"].sort(),
    );
    // FIX-SPEC C1: the width rides on this tool (no new tool), in metres, bounded as the API layer bounds it
    expect(props.width_m).toMatchObject({ minimum: 0.2, maximum: 6 });
    expect(props.width_m!.description).toMatch(/USER stated[^.]*metres/);
    expect(props.width_m!.description).toMatch(/Never a standard, typical or assumed width/);
    expect(tool.title).toMatch(/width/);
    expect(tool.description).toMatch(/height, sill and width of doors and windows/);
    expect(tool.description).toMatch(/resolved to its door or window/);
    expect(props.sill_unit!.enum).toEqual(["mm", "cm", "m", "in", "ft"]);
    expect(props.sill_quote!.description).toMatch(/user's own words/);
    const words = tool.description!;
    // the rules that were there stay
    expect(words).toMatch(/never pass a standard, typical or assumed/i);
    expect(words).toContain("height_quote");
    expect(words).toMatch(/printed on the sheet/i);
    expect(words).toContain("wall_surface_with_opening");
    // and the new model
    expect(words).toMatch(/door or window/);
    expect(words).toMatch(/in metres/);
    expect(words).toMatch(/both sides of the wall/);
    expect(words).toContain("set_opening_type");
    expect(words).toMatch(/read_only/);
    expect(words).toContain("find_elements with category doors, windows or opening_pieces");
    expect(words).not.toMatch(/the opening itself is refused/);
  });

  it("tells list, update and move that read_only rows follow their source", async () => {
    const tools = Object.fromEntries((await integrityTools(false, true)).map((t) => [t.name, t]));
    expect(tools.list_elements!.description).toMatch(/read_only/);
    expect(tools.list_elements!.description).toMatch(/source_id/);
    for (const name of ["update_elements", "move_elements"]) {
      expect(tools[name]!.description, name).toMatch(/read_only[^.]*refused/);
      expect(tools[name]!.description, name).toMatch(/door or window/);
    }
    expect(JSON.stringify(tools.list_elements!.outputSchema)).toContain("source_id");
  });

  it("rewrites the query tools' words about opening pieces and heights", async () => {
    const tools = Object.fromEntries((await integrityTools(true, true)).map((t) => [t.name, t]));
    type Props = Record<string, { description?: string }>;
    const category = (tools.count_elements!.inputSchema as { properties: Props }).properties.category!.description!;
    expect(category).not.toContain("the only class set_opening_height writes");
    expect(category).toMatch(/opening_pieces = [^\n]*read_only[^\n]*set_opening_type/);
    expect(tools.count_elements!.description).toContain("set_opening_height and set_opening_type take");
    expect(tools.find_elements!.description).toContain("set_opening_height and set_opening_type take");
    expect(tools.find_elements!.description).toMatch(/opening_ref/);
    expect(tools.calculate_wall_surface_area!.description).toMatch(/set_opening_height[^.]*in metres/);
    expect(tools.set_scale!.description).toMatch(/in metres and do not change with the scale/);
    expect(JSON.stringify(tools.set_scale!.outputSchema)).toMatch(/doors and windows are in metres/);
    expect(JSON.stringify(tools.find_elements!.outputSchema)).toContain("opening_ref");
  });
});
