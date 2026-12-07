import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { ApiError, api, noticeOf, type NamedProjectPage } from "../api.ts";
import { BadArgument } from "../elements.ts";
import { looseOutput } from "../loose.ts";
import { nextStep } from "../next-step.ts";
import { quoted } from "../quote.ts";
import { sheetAppUrl, sheetLinks, withLinks } from "../sheet-links.ts";
import { READONLY, text } from "../tool-kit.ts";
import { fitsHost, hostRoom, pickInOrder, resultCost, RESULT_BUDGET } from "./budget.ts";
import type { ToolContext } from "./context.ts";
import { NAMES_PAGE, blueprintsOf, hostMeasure, namedPage, pickProjects, type Listed } from "./names-first.ts";
import {
  INCLUDE_INVENTORY_GUIDE,
  LIST_CURSOR_GUIDE,
  LIST_PROJECT_ID_GUIDE,
  LIST_PROJECT_NAME_GUIDE,
  listBlueprintsDescription,
} from "./descriptions.ts";

const PAGE = 50;
// A blueprint as rowOf lists it, for the estimate before the blueprints are read: an id as long as a UUID, a long name,
// and the sheet's app_url on the app's own route.
const SAMPLE_ROW: BlueprintRow = {
  blueprint_id: "0".repeat(36),
  name: "x".repeat(48),
  ready: false,
  app_url: `https://app.kamai.io/projects/${"0".repeat(36)}/${"0".repeat(36)}?plans=0`,
};

const NOT_ANALYSED_NOTE =
  "Blueprints with analysis 'light' were uploaded to be picked page by page and are not analysed: they can be " +
  "viewed in Kamai, but hold no rooms, measurements, tables or objects until the user picks them in the app " +
  "(Analyse). Waiting alone does not change that; 'queued' or 'running' means the analysis is on its way.";

function rowOf(projectId: string, b: {
  id: string;
  name?: string | null;
  ready: boolean;
  analysis?: BlueprintRow["analysis"] | null;
  app_url?: string | null;
}): BlueprintRow {
  const row: BlueprintRow = { blueprint_id: b.id, name: b.name ?? null, ready: b.ready };
  if (b.analysis && b.analysis !== "full") row.analysis = b.analysis;
  const url = sheetAppUrl(b.app_url, projectId, b.id);
  if (url) row.app_url = url;
  return row;
}

function noteNotAnalysed(result: Output): void {
  if (result.projects.some((p) => p.blueprints.some((b) => b.analysis))) result.notes.push(NOT_ANALYSED_NOTE);
}

const blueprintRow = z.object({
  blueprint_id: z.string(),
  name: z.string().nullish(),
  ready: z.boolean(),
  analysis: z.enum(["light", "queued", "running", "full", "failed"]).optional(),
  app_url: z.string().optional(),
  inventory: z.record(z.string(), z.unknown()).optional(),
});

export const listBlueprintsOutput = z.object({
  projects: z.array(
    z.object({
      project_id: z.string(),
      project_name: z.string().nullish(),
      blueprint_count: z.number().optional(),
      blueprints: z.array(blueprintRow),
    }),
  ),
  language_sample: z.string().optional(),
  count: z.number(),
  next_cursor: z.string().nullable(),
  notes: z.array(z.string()),
  truncated: z.boolean().optional(),
});

type BlueprintRow = z.infer<typeof blueprintRow>;
type Output = z.infer<typeof listBlueprintsOutput>;

export function registerListBlueprints(server: McpServer, ctx: ToolContext): void {
  const inputShape = {
    // An empty project_id means "no project": models send "" when they mean to list every
    // project, and refusing it cost a round trip in live runs.
    project_id: z.string().max(200).optional().describe(LIST_PROJECT_ID_GUIDE),
    project_name: z.string().max(200).optional().describe(LIST_PROJECT_NAME_GUIDE),
    cursor: z.string().min(1).optional().describe(LIST_CURSOR_GUIDE),
    ...(ctx.queryTools ? { include_inventory: z.boolean().optional().describe(INCLUDE_INVENTORY_GUIDE) } : {}),
  };

  server.registerTool(
    "list_blueprints",
    {
      title: "List blueprints",
      description: listBlueprintsDescription(ctx.queryTools),
      inputSchema: z.strictObject(inputShape),
      outputSchema: looseOutput(listBlueprintsOutput),
      annotations: READONLY,
    },
    async (input) => {
      try {
        const args = input as { project_id?: string; project_name?: string; cursor?: string; include_inventory?: boolean };
        const project_id = args.project_id?.trim() || undefined;
        const project_name = !project_id && args.project_name?.trim() ? args.project_name : undefined;
        const { cursor } = args;
        const includeInventory = args.include_inventory === true;
        if (includeInventory && !project_id) throw new BadArgument("include_inventory needs project_id.");
        if (!project_id && cursor?.startsWith(PROJECT_CURSOR)) {
          throw new BadArgument("This cursor continues the blueprints of one project, so it goes only with that project's project_id.");
        }
        if (project_name) {
          const { result, links } = await byName(ctx, project_name, cursor);
          return withLinks(text(result), links);
        }
        if (!project_id) return text(await allProjects(ctx, cursor));
        const at = cursor ? cursorAt(cursor, project_id) : null;
        const { result, links } = await oneProject(ctx, project_id, includeInventory, at);
        return withLinks(text(result), links);
      } catch (err) {
        ctx.fail(err, "list_blueprints");
      }
    },
  );
}

// A next_cursor inside one project's blueprints. The API layer's cursor over the project list is a decimal offset, so this
// prefix never starts one.
const PROJECT_CURSOR = "bp.";

// The last blueprint shown rides along: the API layer's sheet order shifts when an upload finishes or a sheet is renamed.
export function projectCursor(projectId: string, offset: number, lastShown: string): string {
  return PROJECT_CURSOR + Buffer.from(JSON.stringify([projectId, offset, lastShown]), "utf8").toString("base64url");
}

type At = { offset: number; lastShown: string };

function cursorAt(cursor: string, projectId: string): At {
  const foreign = new BadArgument(
    "cursor is not a next_cursor of this project's blueprints: with project_id, cursor takes only the next_cursor " +
      "of a page of that same project.",
  );
  if (!cursor.startsWith(PROJECT_CURSOR)) throw foreign;
  let read: unknown;
  try {
    read = JSON.parse(Buffer.from(cursor.slice(PROJECT_CURSOR.length), "base64url").toString("utf8"));
  } catch {
    throw foreign;
  }
  if (!Array.isArray(read) || read.length !== 3 || typeof read[0] !== "string") throw foreign;
  const [id, offset, lastShown] = read as [string, unknown, unknown];
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 1) throw foreign;
  if (typeof lastShown !== "string" || !lastShown) throw foreign;
  if (projectCursor(id, offset, lastShown) !== cursor) throw foreign;
  if (id !== projectId) throw new BadArgument("This cursor continues the blueprints of another project, not of this project_id.");
  return { offset, lastShown };
}

const INVENTORY_MISSING_NOTE = "This Kamai server cannot list what the blueprints contain yet, so there is no inventory here.";

const withoutInventoryNote = (without: number, covered: number) =>
  `${without} blueprint(s) have no inventory in this result: it covers the ${covered} oldest ` +
  "blueprints of the project. What they contain is unknown here, not absent; count_elements with " +
  "their blueprint_ids answers the same questions.";

const strippedNote = (stripped: number) =>
  `Inventory was left out for the last ${stripped} blueprint(s) listed, to keep this result within ` +
  "what a host delivers. Their contents are unknown here, not absent: count_elements with their " +
  "blueprint_ids and group_by ['class','sub_class'] or ['folder'] answers the same questions.";

export const OVER_HOST_NOTE =
  "This page holds one blueprint and is still larger than what this host is known to take, even without " +
  "inventory, so the host may cut it.";

const RESTARTED_NOTE =
  "The project's list of blueprints changed since the previous page, so this page starts again from its first blueprint.";

type Sheet = Parameters<typeof sheetLinks>[1][number];

type Facts = {
  inventoryMissing: boolean;
  covered: number | null;
  stripped: ReadonlySet<BlueprintRow>;
  uncovered: ReadonlySet<BlueprintRow>;
  lead: readonly string[];
};

function notesOf(rows: readonly BlueprintRow[], facts: Facts): string[] {
  const notes: string[] = [...facts.lead];
  if (rows.some((b) => b.analysis)) notes.push(NOT_ANALYSED_NOTE);
  if (facts.inventoryMissing) notes.push(INVENTORY_MISSING_NOTE);
  const without = rows.filter((b) => facts.uncovered.has(b)).length;
  if (facts.covered != null && without) notes.push(withoutInventoryNote(without, facts.covered));
  return notes;
}

async function oneProject(
  ctx: ToolContext,
  projectId: string,
  includeInventory: boolean,
  at: At | null,
  lead: readonly string[] = [],
): Promise<{ result: Output; links: string | null }> {
  let inventoryMissing = false;
  const [detail, inventory] = await Promise.all([
    api.getProject(ctx.principal, projectId),
    includeInventory
      ? api.getInventory(ctx.principal, projectId).catch((err: unknown) => {
          // The inventory is an add-on to the list. An API layer without the route still
          // answers the list; anything else fails the call as usual.
          if (err instanceof ApiError && err.code === "route_missing") {
            inventoryMissing = true;
            return undefined;
          }
          throw err;
        })
      : Promise.resolve(undefined),
  ]);
  const byId = new Map((inventory?.blueprints ?? []).map((entry) => [entry.blueprint_id, entry]));
  const blueprints: BlueprintRow[] = detail.blueprints.map((b) => {
    const row = rowOf(projectId, b);
    const entry = byId.get(b.id);
    if (entry) {
      const { blueprint_id: _id, name: _name, ...rest } = entry;
      row.inventory = rest;
    }
    return row;
  });
  const stripped = new Set<BlueprintRow>();
  const facts: Facts = {
    inventoryMissing,
    covered: inventory ? byId.size : null,
    stripped,
    uncovered: new Set(inventory ? blueprints.filter((b) => !b.inventory) : []),
    lead,
  };
  const result: Output = {
    projects: [{ project_id: detail.id, project_name: detail.name, blueprints }],
    count: blueprints.length,
    next_cursor: null,
    notes: notesOf(blueprints, facts),
  };
  if (inventory) {
    result.language_sample = inventory.language_sample;
    // Inventory is the bulky part. Past the budget it is taken off the newest blueprints first, so every blueprint
    // still appears with its name and id. Its exact cost is subtracted: re-measuring per row took seconds at 890.
    let cost = resultCost(result);
    for (let i = blueprints.length - 1; i >= 0 && cost > RESULT_BUDGET - 1_500; i -= 1) {
      const row = blueprints[i]!;
      if (row.inventory) {
        cost -= resultCost({ inventory: row.inventory }) - resultCost({}) + 2;
        delete row.inventory;
        stripped.add(row);
      }
    }
    if (stripped.size) {
      result.truncated = true;
      result.notes.push(strippedNote(stripped.size));
    }
  }
  return paged(ctx, projectId, result, detail.blueprints, at, facts);
}

// A project's blueprints past what the caller's host takes go on pages of this project, after the
// inventory is fitted, so every page fits; the link lines count too. A project that fits whole is answered as before.
function paged(
  ctx: ToolContext,
  projectId: string,
  whole: Output,
  sheets: readonly Sheet[],
  at: At | null,
  facts: Facts,
): { result: Output; links: string | null } {
  const measure = hostMeasure(ctx.family);
  const room = hostRoom(ctx.family);
  const fits = (page: { result: Output; links: string | null }) =>
    measure(page.result) + (page.links ? Buffer.byteLength(page.links, "utf8") : 0) <= room;
  const links = sheetLinks(projectId, [...sheets]);
  if (!at && fits({ result: whole, links })) return { result: whole, links };

  const project = whole.projects[0]!;
  const rows = project.blueprints;
  const total = rows.length;
  const restarted = at != null && rows[at.offset - 1]?.blueprint_id !== at.lastShown;
  const offset = at && !restarted ? at.offset : 0;
  const name = quoted(project.project_name ?? "", "with no name");
  const left = new Set(facts.stripped);
  const leftOut = ({ inventory: _inventory, ...row }: BlueprintRow): BlueprintRow => (left.add(row), row);
  const pageOf = (n: number, bare = false) => {
    const end = Math.min(total, offset + n);
    const shown = rows.slice(offset, end).map((b) => (bare && b.inventory ? leftOut(b) : b));
    const stripped = shown.filter((b) => left.has(b)).length;
    const where =
      end > offset
        ? `This page holds blueprints ${offset + 1}–${end} of ${total} of the project ${name}`
        : `This page holds none of the ${total} blueprint(s) of the project ${name}: the cursor is past the last of them`;
    const result: Output = {
      projects: [{ ...project, blueprint_count: total, blueprints: shown }],
      count: shown.length,
      next_cursor: end < total ? projectCursor(projectId, end, rows[end - 1]!.blueprint_id) : null,
      notes: [
        ...(restarted ? [RESTARTED_NOTE] : []),
        `${where}; ${end < total ? "next_cursor continues the project." : "it is the last page of the project."}`,
        ...notesOf(shown, facts),
        ...(stripped ? [strippedNote(stripped)] : []),
      ],
      ...(whole.language_sample !== undefined ? { language_sample: whole.language_sample } : {}),
      ...(stripped ? { truncated: true } : {}),
    };
    return { result, links: sheetLinks(projectId, sheets.slice(offset, end)) };
  };
  // At least one blueprint a page, so next_cursor always moves on.
  let lo = 1;
  let hi = Math.max(1, total - offset);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(pageOf(mid))) lo = mid;
    else hi = mid - 1;
  }
  const page = pageOf(lo);
  if (lo > 1 || fits(page)) return page;
  // One blueprint past the host: its inventory goes first; a row that is too large alone is said so, never sent as fitting.
  const bare = pageOf(1, true);
  if (fits(bare)) return bare;
  bare.result.truncated = true;
  bare.result.notes.push(OVER_HOST_NOTE);
  return bare;
}

// next_step, notice and candidates ride outside the advertised schema (looseOutput), so tools/list is unchanged.
type Listing = Output & { next_step?: string; notice?: string };
type Candidate = { project_id: string; project_name: string; last_modified: string | null };

const isoTime = (ms: number | null | undefined) => (typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : null);

// The API layer finds the project by its name (GET /v1/projects?name=, name_key in the answer). Every branch is held
// to the caller's host as the listing without a name is.
async function byName(ctx: ToolContext, name: string, cursor: string | undefined): Promise<{ result: Listing; links: string | null }> {
  const page = await namedPage(ctx.principal, NAMES_PAGE, cursor, name);
  if (page?.name_key === undefined) {
    const lookedUp =
      `Kamai could not look the name "${name}" up here, so every project is listed below by its name instead; ` +
      "more than one of them may match it.";
    return { result: await allProjects(ctx, cursor, page, [lookedUp]), links: null };
  }
  const [only] = page.items;
  if (only && page.items.length === 1 && !cursor && page.next_cursor == null) {
    return oneProject(ctx, only.id, false, null, [`This is the one project whose name matches "${name}".`]);
  }
  let listing = candidatesOf(page, name, cursor);
  if (fitsHost(listing, ctx.family)) return { result: listing, links: null };
  // Asked again for a page that fits, so next_cursor resumes right after the last candidate shown.
  let fit = page.items.length;
  while (fit > 1 && !fitsHost(candidatesOf({ ...page, items: page.items.slice(0, fit) }, name, cursor), ctx.family)) {
    fit = Math.max(1, Math.floor(fit * 0.8));
  }
  listing = candidatesOf((await namedPage(ctx.principal, fit, cursor, name)) ?? page, name, cursor);
  return { result: listing, links: null };
}

function candidatesOf(page: NamedProjectPage, name: string, cursor: string | undefined): Listing & { candidates?: Candidate[] } {
  const notice = noticeOf(page);
  const listing: Listing & { candidates?: Candidate[] } = {
    projects: [],
    count: 0,
    next_cursor: page.next_cursor ?? null,
    notes: [],
    ...(notice ? { notice } : {}),
  };
  if (!page.items.length && !cursor) {
    listing.notes.push(
      `No project of this user is named "${name}". list_blueprints without project_name lists every project's name.`,
    );
    return listing;
  }
  listing.candidates = page.items.map((p) => ({ project_id: p.id, project_name: p.name, last_modified: isoTime(p.last_modified) }));
  listing.notes.push(
    `${page.items.length} project(s) here match the name "${name}"; each is listed in \`candidates\` with its name and ` +
      "when it was last modified. list_blueprints with one of their project_ids lists that project's blueprints.",
  );
  if (listing.next_cursor) listing.notes.push("More projects match: next_cursor with the same project_name lists them.");
  return listing;
}

type Named = Listing["projects"][number];

const namedRow = (p: Listed): Named => ({
  project_id: p.id,
  project_name: p.name,
  ...(p.blueprint_count != null ? { blueprint_count: p.blueprint_count } : {}),
  blueprints: [],
});

const readRow = (p: Listed): Named => ({ project_id: p.id, project_name: p.name, blueprints: (p.blueprints ?? []).map((b) => rowOf(p.id, b)) });

// Names and counts first; then, in one request, the blueprints of the projects whose estimate fits what is left,
// passing over a project that does not. A project not read stays listed by name and blueprint_count.
// `first` is a names page already read (null: the API layer refused the include); `tail` notes count against the budget.
async function allProjects(
  ctx: ToolContext,
  cursor: string | undefined,
  first?: NamedProjectPage | null,
  tail: readonly string[] = [],
): Promise<Listing> {
  const named = first !== undefined ? first : await namedPage(ctx.principal, NAMES_PAGE, cursor);
  if (!named) return allProjectsBefore(ctx, cursor, tail);
  const names = namesListing(named, cursor, tail, ctx.chatAttachments);
  if (!fitsHost(names, ctx.family)) return namesOnly(ctx, cursor, names, tail);
  const host = hostMeasure(ctx.family);
  const room = [hostRoom(ctx.family) - host({ ...names, notes: [...names.notes, NOT_ANALYSED_NOTE] })];
  const shell = (p: Listed) => ({ project_id: p.id, project_name: p.name, blueprints: [] });
  const picked = pickProjects(named.items, room, [host], shell, SAMPLE_ROW);
  if (!picked.length) return names;
  const read = await blueprintsOf(ctx.principal, picked);
  if (!read) return allProjectsBefore(ctx, cursor, tail);
  // The count is the name map's, not the sheets: a project that does not fit in fact is passed over too.
  const shown = new Map(pickInOrder(read.items.map(readRow), room, (p) => [host(p) + 2]).map((p) => [p.project_id, p]));
  const gone = new Set(picked.filter((p) => !read.items.some((r) => r.id === p.id)).map((p) => p.id));
  const projects = named.items.filter((p) => !gone.has(p.id)).map((p) => shown.get(p.id) ?? namedRow(p));
  const unread = projects.filter((p) => !shown.has(p.project_id));
  const notice = noticeOf(named);
  const step = cursor ? undefined : nextStep(named.items, named.next_cursor == null, notice, ctx.chatAttachments);
  const result: Listing = {
    projects,
    count: projects.reduce((sum, p) => sum + (shown.has(p.project_id) ? p.blueprints.length : (p.blueprint_count ?? 0)), 0),
    next_cursor: named.next_cursor ?? null,
    notes: unread.length ? [unreadNote(unread, projects.length)] : [],
    ...(unread.length ? { truncated: true } : {}),
    ...(notice ? { notice } : {}),
    ...(step ? { next_step: step } : {}),
  };
  noteNotAnalysed(result);
  result.notes.push(...tail);
  return fitsHost(result, ctx.family) ? result : names;
}

// A sum over projects some of whose counts are unknown is not their total: it is said as a floor, or not at all.
function blueprintsIn(projects: ReadonlyArray<{ blueprint_count?: number }>): string | null {
  const known = projects.filter((p) => p.blueprint_count != null);
  const sheets = known.reduce((sum, p) => sum + p.blueprint_count!, 0);
  if (!known.length && projects.length) return null;
  return known.length < projects.length ? `at least ${sheets} blueprint(s)` : `${sheets} blueprint(s) in all`;
}

function unreadNote(unread: Named[], listed: number): string {
  const sheets = blueprintsIn(unread);
  const unknown = unread.filter((p) => p.blueprint_count == null).length;
  return (
    `${unread.length} of the ${listed} project(s) here are listed by name and blueprint_count only` +
    `${sheets ? ` (${sheets})` : ""}: their blueprints are not in this result, which keeps it within what a host delivers. ` +
    "list_blueprints with a project's project_id lists that project's blueprints." +
    (unknown ? ` The number of blueprints of ${unknown} project(s) is unknown here, not zero.` : "")
  );
}

// TRANSITIONAL until the API layer serves include=blueprint_count and project_ids on every deployment:
// the listing as it was before names came first. Remove with namedPage's fallback, and namesPage with it.
async function allProjectsBefore(ctx: ToolContext, cursor: string | undefined, tail: readonly string[]): Promise<Listing> {
  const page = await api.listProjects(ctx.principal, PAGE, cursor, "blueprints");
  const projects = page.items.map(readRow);
  const notice = noticeOf(page);
  const step = cursor ? undefined : nextStep(page.items, page.next_cursor == null, notice, ctx.chatAttachments);
  const result: Listing = {
    projects,
    count: projects.reduce((sum, p) => sum + p.blueprints.length, 0),
    next_cursor: page.next_cursor ?? null,
    notes: [],
    ...(notice ? { notice } : {}),
    ...(step ? { next_step: step } : {}),
  };
  noteNotAnalysed(result);
  result.notes.push(...tail);
  if (fitsHost(result, ctx.family)) return result;
  return namesOnly(ctx, cursor, undefined, tail);
}

// TRANSITIONAL: an API layer that refuses include=blueprint_count is asked for the blueprints and they
// are counted here.
async function namesPage(ctx: ToolContext, limit: number, cursor: string | undefined) {
  try {
    return await api.listProjects(ctx.principal, limit, cursor, "blueprint_count");
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 400 && /include/i.test(err.detail ?? ""))) throw err;
    // No heavier than the first page: at most PAGE whole projects.
    return api.listProjects(ctx.principal, Math.min(limit, PAGE), cursor, "blueprints");
  }
}

function namesListing(
  page: Awaited<ReturnType<typeof namesPage>>,
  cursor: string | undefined,
  tail: readonly string[],
  chatAttachments?: boolean,
): Listing {
  const projects = page.items.map((p) => {
    const known = p.blueprint_count ?? p.blueprints?.length;
    return { project_id: p.id, project_name: p.name, ...(known != null ? { blueprint_count: known } : {}), blueprints: [] };
  });
  const notice = noticeOf(page);
  const step = cursor ? undefined : nextStep(page.items, page.next_cursor == null, notice, chatAttachments);
  const unknown = projects.filter((p) => p.blueprint_count == null).length;
  const sheets = blueprintsIn(projects);
  return {
    projects,
    count: projects.reduce((sum, p) => sum + (p.blueprint_count ?? 0), 0),
    next_cursor: page.next_cursor ?? null,
    notes: [
      `Projects are listed by name and blueprint_count only (${projects.length} project(s)${sheets ? `, ${sheets}` : ""}): ` +
        "their blueprints are not in this result, which keeps it within what a host " +
        "delivers. list_blueprints with a project's project_id lists that project's blueprints." +
        (unknown ? ` The number of blueprints of ${unknown} project(s) is unknown here, not zero.` : ""),
      ...tail,
    ],
    truncated: true,
    ...(notice ? { notice } : {}),
    ...(step ? { next_step: step } : {}),
  };
}

// Too many blueprints for one result: every project by id, name and sheet count, so one call shows
// the whole account and the next call names the project. Depth goes before breadth.
async function namesOnly(ctx: ToolContext, cursor: string | undefined, first: Listing | undefined, tail: readonly string[]): Promise<Listing> {
  const build = async (limit: number) => namesListing(await namesPage(ctx, limit, cursor), cursor, tail, ctx.chatAttachments);
  let result = first ?? (await build(NAMES_PAGE));
  if (fitsHost(result, ctx.family)) return result;
  // Asked again for a page that fits, so next_cursor resumes right after the last project shown.
  let fit = result.projects.length;
  while (fit > 1) {
    fit = Math.max(1, Math.floor(fit * 0.8));
    const copy = structuredClone(result);
    copy.projects = copy.projects.slice(0, fit);
    if (fitsHost(copy, ctx.family)) break;
  }
  result = await build(fit);
  result.notes.push(
    `This page holds ${result.projects.length} project(s), fewer than usual, to stay within what a host ` +
      "delivers; next_cursor continues the list.",
  );
  return result;
}
