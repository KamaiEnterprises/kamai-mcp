import { z } from "zod";

import { geometryPageSchema, type GeometryFeature, type GeometryPage } from "./api.ts";

// view_takeoff answers "how many doors"; this answers "which doors, where, and how big".
// The whole reason the tool exists is that the geometry the blueprint widget draws was
// never reachable as data — a user who wanted a shape had to read it off the picture.
//
// Two limits, because a row with geometry and a row without are not the same size — and a
// row count alone cannot bound either. `text()` in server.ts emits the payload TWICE, once
// JSON-escaped inside content[0].text and again as structuredContent, so the tool result
// is about twice the page; the ~150k-character ceiling past which a host writes the result
// to the sandbox instead of rendering it is on that whole result.
// Measured end to end through an in-memory MCP client at 60-point rings: 50 rows is 69k
// characters, 100 rows is 137k, 150 rows is 205k and never renders. And ring length is
// whatever tracing produced — the route quantises to the grid and drops repeated points
// but never simplifies — so 50 rows of 500-point rings is 466k. A row count is therefore
// only the coarse limit. RESULT_BUDGET below is the one that actually holds.
export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 400;
export const GEOMETRY_PAGE_MAX = 100;

// Ceiling on the whole tool result, both copies, with room for the envelope and notes.
// Rows past it are dropped from the end of the page and the drop is reported in `notes`.
export const RESULT_BUDGET = 140_000;
const ENVELOPE_RESERVE = 6_000;
const ELEMENT_BUDGET = RESULT_BUDGET - ENVELOPE_RESERVE;

/** A caller mistake whose message is already the fix. Distinguished from anything else
 * this module can throw so server.ts can pass it through instead of flattening it into
 * the generic "something went wrong on the Kamai side". */
export class BadArgument extends Error {}

export const elementSchema = z.object({
  i: z.number().describe("The element's position in this list of the sheet. It shifts when elements are added or removed: refer to an element by `id`."),
  id: z
    .string()
    .nullish()
    .describe("Blueprint-local id, for update_elements and move_elements. Do not show it to the user unless they ask."),
  cls: z
    .string()
    .describe("Class from Kamai's taxonomy: room, wall, door, window, opening, a fixture type, or Unclassified."),
  folder: z
    .string()
    .nullable()
    .describe("The group the user filed this element under in the drawing, or null if it sits outside the tree."),
  name: z.string().describe("The element's display name on the drawing."),
  area: z
    .number()
    .nullable()
    .describe("Measured area in `units.area`; null for a line or a point."),
  len: z
    .number()
    .nullable()
    .describe("Measured length in `units.length`; null for an area or a point."),
  rings: z
    .array(z.array(z.number()))
    .nullish()
    .describe("Closed polygon outlines. Absent when include_geometry is false."),
  lines: z
    .array(z.array(z.number()))
    .nullish()
    .describe("Open paths. Absent when include_geometry is false."),
  pts: z
    .array(z.number())
    .nullish()
    .describe("Point positions. Absent when include_geometry is false."),
});

export const listElementsOutput = z.object({
  blueprint_id: z.string(),
  blueprint_name: z.string().nullable().describe("Call the blueprint this in your reply, not by its id."),
  project_id: z.string(),
  project_name: z.string(),
  state: geometryPageSchema.shape.state,
  grid: z
    .number()
    .describe("The page spans 0..grid horizontally; y uses the same scale and runs past grid on a portrait sheet."),
  units: geometryPageSchema.shape.units,
  scale_label: z.string().nullable(),
  needs_scale: z
    .boolean()
    .describe("True when the blueprint has no scale: every area and len is null."),
  scale_unconfirmed: z
    .boolean()
    .describe("True when a scale exists but nobody has confirmed it, so the measurements are provisional."),
  scale_assumed: z
    .boolean()
    .nullish()
    .describe("True when the scale was never read from the drawing and Kamai assumed it: the measurements rest on that guess."),
  elements: z.array(elementSchema),
  returned: z
    .number()
    .describe("Elements in this response; check `truncated` before taking it as the whole blueprint."),
  total: z
    .number()
    .describe("Rows on the blueprint, folder rows included, so more than you can receive: folders are never returned."),
  truncated: z.boolean().describe("True when this response is not the whole answer, whether or not `next_cursor` can reach the rest."),
  next_cursor: z
    .string()
    .nullable()
    .describe("Pass back as `cursor` for the next page, with the same cls, folder and name. Null when there is no reachable next page."),
  filtered: z.boolean(),
  matched: z
    .number()
    .nullable()
    .describe("Elements on the blueprint matching the filter, counted by Kamai over the whole sheet. Null when no filter was given, or while the blueprint is not ready."),
  filter_scanned: z
    .number()
    .nullable()
    .describe("Rows Kamai examined for the filter: every row on the blueprint. Null when no filter was given."),
  filter_complete: z
    .boolean()
    .nullable()
    .describe("True when a filter was given: Kamai checks every row on the blueprint. Null when no filter was given."),
  geometry_included: z.boolean(),
  notes: z
    .array(z.string())
    .describe("Caveats about this exact response — truncation, an unread tail, a missing scale. Read them before describing the blueprint to the user."),
});

// Data-integrity phase 1. The API layer marks the rows it derives from another element; the
// two fields are declared only with KAMAI_INTEGRITY_TOOLS on, so with it off list_elements
// advertises what it always did. The rows carry them either way when the API sends them:
// a model that cannot read the mark is still refused by the edit, but should not have to be.
const readOnlyFields = {
  read_only: z
    .boolean()
    .optional()
    .describe("True on a row Kamai derives from another element: a wall-surface piece follows its door or window, a split wall surface follows the doors and windows on it. No tool edits it; edit its source instead. Absent on every other row."),
  source_id: z
    .string()
    .optional()
    .describe("On a read_only piece: the id of the door or window it follows. Pass that id to edit it."),
};

export const elementIntegritySchema = elementSchema.extend(readOnlyFields);

export type Element = z.infer<typeof elementSchema> & { read_only?: boolean; source_id?: string };
export const listElementsOutputIntegrity = listElementsOutput.extend({ elements: z.array(elementIntegritySchema) });

export type ListElementsPage = Omit<z.infer<typeof listElementsOutput>, "elements"> & { elements: Element[] };

export type ListElementsArgs = {
  cls?: string;
  folder?: string;
  name?: string;
  include_geometry?: boolean;
  limit?: number;
  cursor?: string;
};

export type GeometryFilter = { cls?: string; folder?: string; name?: string };

export type FetchGeometry = (limit: number, cursor?: string, filter?: GeometryFilter) => Promise<GeometryPage>;

/** A geometry row as the API layer sends it from data-integrity phase 1 on. The mirror in
 * api.ts leaves these two out so view_blueprint's widget output stays what it was. */
type SourcedFeature = GeometryFeature & { read_only?: boolean | null; source_id?: string | null };

function toElement(feature: SourcedFeature, includeGeometry: boolean, integrity: boolean): Element {
  const row: Element = {
    i: feature.i,
    cls: feature.cls,
    folder: feature.folder ?? null,
    name: feature.name,
    area: feature.area ?? null,
    len: feature.len ?? null,
  };
  if (feature.id) row.id = feature.id;
  // KAMAI_INTEGRITY_TOOLS on, and only on the rows the API marks: an unconverted sheet's rows
  // keep exactly their keys. Off, every row is develop's.
  if (integrity && feature.read_only === true) row.read_only = true;
  if (integrity && feature.source_id) row.source_id = feature.source_id;
  // Omitted, not nulled, when geometry was declined: three null keys per row is pure
  // payload, and `geometry_included` already says why they are gone.
  if (includeGeometry) {
    row.rings = feature.rings ?? null;
    row.lines = feature.lines ?? null;
    row.pts = feature.pts ?? null;
  }
  return row;
}

/** What one row costs the host: its own JSON, plus that JSON escaped into the text copy,
 * plus the separators. Both copies are counted because server.ts sends both. */
function rowCost(row: Element): number {
  const json = JSON.stringify(row);
  return json.length + JSON.stringify(json).length + 2;
}

/** How many rows of this page fit the budget. Never zero: a page with nothing in it
 * answers nothing, and a single oversized row is reported rather than silently dropped. */
function fitToBudget(rows: Element[]): number {
  let spent = 0;
  for (let n = 0; n < rows.length; n += 1) {
    spent += rowCost(rows[n]!);
    if (spent > ELEMENT_BUDGET) return Math.max(n, 1);
  }
  return rows.length;
}

/** Where an unfiltered page must resume after the budget dropped rows the route already
 * read. The route pages by a plain row offset and `i` is the row's index in that same
 * collection, but that is its business, not a contract — so an offset is only minted when
 * this exact response proves the shape: an offset cursor in, an offset cursor back out,
 * rows indexed at or past where we started, and a resume point inside the window the route
 * says it read. Short of that proof it returns null and the caller asks the route for the
 * smaller page, rather than inventing a cursor that quietly loses the rows in between. */
function resumeAfterRow(page: GeometryPage, cursor: string | undefined, lastRow: number): string | null {
  const offset = cursor === undefined ? 0 : /^\d+$/.test(cursor) ? Number(cursor) : null;
  if (offset === null) return null;
  const first = page.features[0]?.i;
  if (first === undefined || first < offset) return null;
  const next = page.next_cursor;
  if (!next || !/^\d+$/.test(next)) return null;
  const resume = lastRow + 1;
  return resume > offset && resume <= Number(next) ? String(resume) : null;
}

/** The filters as the route takes them: only those given. The route applies them to the
 * whole sheet and refuses a blank one or a cursor from another filter with a fix message. */
function filterQuery(args: ListElementsArgs): GeometryFilter | undefined {
  const filter: GeometryFilter = {};
  if (args.cls !== undefined) filter.cls = args.cls;
  if (args.folder !== undefined) filter.folder = args.folder;
  if (args.name !== undefined) filter.name = args.name;
  return Object.keys(filter).length ? filter : undefined;
}

export async function buildElementsPage(
  fetchPage: FetchGeometry,
  args: ListElementsArgs,
  integrity = false,
): Promise<ListElementsPage> {
  const geometryIncluded = args.include_geometry ?? true;
  const requested = Math.min(args.limit ?? DEFAULT_LIMIT, MAX_LIMIT);
  const limit = geometryIncluded ? Math.min(requested, GEOMETRY_PAGE_MAX) : requested;
  const filter = filterQuery(args);
  const filtered = filter !== undefined;

  const notes: string[] = [];
  let head = await fetchPage(limit, args.cursor, filter);
  // A route without the filter answers an unfiltered page, which must never read as the
  // matches.
  if (filtered && head.state === "ready" && typeof head.matched !== "number") {
    throw new Error("geometry route did not apply the cls/folder/name filter");
  }
  let elements = head.features.map((f) => toElement(f, geometryIncluded, integrity));
  let truncated = head.truncated;
  let nextCursor = head.next_cursor ?? null;
  let budgetDropped = 0;

  const fit = fitToBudget(elements);
  if (fit < elements.length) {
    budgetDropped = elements.length - fit;
    const resume = filtered ? null : resumeAfterRow(head, args.cursor, elements[fit - 1]!.i);
    if (resume !== null) {
      elements = elements.slice(0, fit);
    } else {
      // No cursor of the route's that resumes where this page now stops, and minting one
      // by guesswork is how a caller silently loses rows. Ask for the smaller page and
      // let the route mint its own.
      head = await fetchPage(fit, args.cursor, filter);
      elements = head.features.map((f) => toElement(f, geometryIncluded, integrity));
    }
    truncated = true;
    nextCursor = resume ?? head.next_cursor ?? null;
  }
  const matched = filtered ? (head.matched ?? null) : null;

  if (head.state === "failed") {
    notes.push("This blueprint failed to process, so Kamai holds no elements for it.");
  } else if (head.state === "processing") {
    notes.push("This blueprint is still being processed, so it has no elements yet. A repeat of the call shortly may return them.");
  }

  if (head.needs_scale) {
    notes.push(
      "This blueprint has no scale set, so every area and len is null: the measurements are " +
        "unavailable until a scale is set. The coordinates are drawing space, not metres, so they " +
        "give no measurement either.",
    );
  } else if (head.scale_unconfirmed) {
    notes.push(
      "The scale on this blueprint has not been confirmed, so every area and length is " +
        "provisional, and so is any figure quoted from them.",
    );
  }

  if (!geometryIncluded) {
    notes.push(
      "Geometry was not requested, so rings, lines and pts are absent. list_elements with " +
        "include_geometry true returns the shapes themselves.",
    );
  }

  if (geometryIncluded && requested > GEOMETRY_PAGE_MAX) {
    notes.push(
      `limit was reduced from ${requested} to ${GEOMETRY_PAGE_MAX} because geometry was ` +
        "included; a larger page of outlines does not survive the host's result-size limit. " +
        "The cursor pages through the rest, and include_geometry false allows a longer list.",
    );
  }

  if (budgetDropped > 0) {
    notes.push(
      `${budgetDropped} element(s) this page had room for were left out of it to keep the ` +
        `response under ~${RESULT_BUDGET} characters, which is the point past which a host ` +
        `stops delivering a tool result to the model. Outlines are what make a row big: ` +
        `the cursor reaches the rest, and a call with include_geometry false leaves the outlines out.`,
    );
  }

  if (geometryIncluded && elements.length === 1 && rowCost(elements[0]!) > ELEMENT_BUDGET) {
    notes.push(
      "This single element's outline is on its own larger than the result-size budget, so " +
        "this response may not reach the model at all. list_elements with include_geometry " +
        "false returns its class, name and measurements without the shape.",
    );
  }

  if (truncated) {
    notes.push(
      nextCursor
        ? `This is a partial list: ${elements.length} element(s) here, not the whole blueprint. ` +
            `The rest comes from list_elements with cursor "${nextCursor}" and the same arguments.`
        : "This is a partial list and no cursor reaches the rest, so this is not everything on " +
            "the blueprint.",
    );
  }

  return {
    blueprint_id: head.blueprint_id,
    blueprint_name: head.name ?? null,
    project_id: head.project_id,
    project_name: head.project_name,
    state: head.state,
    grid: head.grid,
    units: head.units,
    scale_label: head.scale_label ?? null,
    needs_scale: head.needs_scale,
    scale_unconfirmed: head.scale_unconfirmed,
    ...(head.scale_assumed != null ? { scale_assumed: head.scale_assumed } : {}),
    elements,
    returned: elements.length,
    total: head.total,
    truncated,
    next_cursor: nextCursor,
    filtered,
    matched,
    filter_scanned: filtered ? head.total : null,
    filter_complete: filtered ? true : null,
    geometry_included: geometryIncluded,
    notes,
  };
}
