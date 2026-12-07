import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import {
  ApiError,
  MESSAGES,
  api,
  integrityError,
  openingAttributesSchema,
  openingPieceAttributesSchema,
  resolveProject,
  type OpeningAttributes,
  type OpeningAttributesBody,
  type OpeningPiecesWritten,
} from "./api.ts";
import { BadArgument } from "./elements.ts";
import { DERIVED_SURFACE_REFUSAL, NEEDS_SCALE_WITH_SET_SCALE, toolErrorText } from "./errors.ts";
import { looseOutput } from "./loose.ts";
import type { ToolContext } from "./query/context.ts";
import { HEIGHT_UNITS, type HeightStatement } from "./query/contract.ts";
import { BLUEPRINT_ID_PARAM, PROJECT_ID_PARAM, RESULT_LINK } from "./query/descriptions.ts";
import { DESTRUCTIVE_IDEMPOTENT, text } from "./tool-kit.ts";

// set_opening_height and, behind KAMAI_INTEGRITY_TOOLS, set_opening_type. With the flag off,
// set_opening_height is develop's tool exactly: one call to Kamai's opening-pieces batch route
// (registerPieceHeightTool, at the end). With it on, both write through the API layer's
// per-feature PATCH, which the phase-1 API layer extends to doors and windows; they share the
// route, the fan-out and the refusals, so they live together.
//
// Data-integrity phase 1 ("openings own their pieces"): on a converted sheet the door or
// window (class `opening`) holds its type, height and sill, in metres, and the wall-surface
// pieces across it are derived from it and read-only. The PATCH then lands on the opening, a
// piece's id is resolved to its opening, and the answer lists every piece. Nothing here
// decides which sheet is which: the API layer's answer says so, so the same code serves an
// unconverted sheet exactly as before.

// The one class the attributes route writes on a sheet that is not converted. Spelled once,
// and used in the tools' prose, in their refusals, and in the filter those refusals tell the
// caller to run, so the three cannot drift apart.
export const OPENING_PIECE_CLASS = "wall_surface_with_opening";

// The API route is per feature, so a selection is N requests, not one. Four at a time on a
// sheet that is not converted: enough that a normal selection finishes inside a turn, few
// enough that a large one cannot arrive as a burst the API layer sheds. A shed request is an
// element the user believes was written. A converted sheet is written one opening at a
// time: the API layer takes that sheet's lock for every write anyway, and one at a time is
// what lets each opening be written once (see writeEach).
const WRITE_CONCURRENCY = 4;

// And a ceiling on the fan-out itself. At one request per element a selection of thousands
// is not a slow call, it is a call that never returns inside a turn, and the caller is
// better told to split it than left waiting.
export const MAX_WRITE_IDS = 200;

/** What set_opening_type writes: door or window when that is all anyone said, or one exact
 * type. The API layer maps door and window onto the opening's type (a door keeps its exact
 * door type, anything else becomes a single swing door; the same for windows). */
export const OPENING_TYPES = [
  "door",
  "window",
  "single swing door",
  "double swing door",
  "sliding door",
  "swing window",
  "safe room window",
] as const;

export type Tool = "set_opening_height" | "set_opening_type";

/** Run `work` over `items`, at most `limit` in flight, results in input order. */
async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < items.length; i = next++) {
      out[i] = await work(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// ── words ────────────────────────────────────────────────────────────────────────────

/** Where the ids of opening pieces come from, in the words the tool list at hand can
 * honour: find_elements exists only with the query tools. */
const openingPieceSource = (queryTools: boolean): string =>
  queryTools
    ? `find_elements with category opening_pieces (or list_elements with cls ${OPENING_PIECE_CLASS})`
    : `list_elements with cls set to ${OPENING_PIECE_CLASS}`;

/** Where the ids of doors, windows and their pieces come from (integrity tools on). */
const openingSource = (queryTools: boolean): string =>
  queryTools
    ? "find_elements with category doors, windows or opening_pieces (or count_elements element_ids)"
    : `list_elements with cls opening, which lists the doors and windows and their ${OPENING_PIECE_CLASS} pieces`;

// A description may instruct; a result states. Same sources, two wordings.
const openingPieceIds = (queryTools: boolean): string => `Get the ids from ${openingPieceSource(queryTools)}.`;
const openingIds = (queryTools: boolean): string => `Get the ids from ${openingSource(queryTools)}.`;
const openingPieceIdsData = (queryTools: boolean): string => `The ids come from ${openingPieceSource(queryTools)}.`;
const openingIdsData = (queryTools: boolean): string => `The ids come from ${openingSource(queryTools)}.`;

const integrityHeightDescription = (queryTools: boolean): string =>
  "Set the height, sill and width of doors and windows: a height, for a window its sill " +
  "height, and the width of the opening across the wall. Use this when the user states one of them. Pass the ids of " +
  `the doors and windows (class opening) or of the wall-surface pieces drawn across them (class ${OPENING_PIECE_CLASS}). ` +
  `${openingIds(queryTools)} ` +
  "Where those pieces are listed read_only, the sheet is converted: the height is stored once on " +
  "the door or window, in metres, and the wall surfaces on both sides of the wall use it. A " +
  "piece's id is resolved to its door or window, each opening is written once however many of " +
  "its pieces you pass, and a later change of scale leaves the height as it is. On a sheet that " +
  "is not converted yet the height lives on the pieces: write their ids, since a door or window " +
  "id is refused there. " +
  "A floor plan carries no vertical dimension, so openings arrive with no height and every " +
  "wall-surface figure computed from them falls back to a declared default. A height written " +
  "here STAYS on the drawing and is read back instead of that default. " +
  "The height is the USER's to give: pass the number, the unit they stated and " +
  "height_quote, their own words containing that number and unit; a height without a " +
  "matching quote is refused. Never pass a standard, typical or assumed height; if the " +
  "user has not said how tall these are, ask them. A sill takes the same three fields " +
  "(sill, sill_unit, sill_quote) under the same rule; doors have no sill. " +
  "A width (width_m, in metres) resizes the door or window itself about its centre, and the " +
  "wall surfaces on both sides of the wall follow it. It is for doors and windows only, on a " +
  "converted sheet: a piece's id is resolved to its door or window. The width is the USER's " +
  "too: pass it only when they stated it, converted to metres, never a standard, typical or " +
  "assumed width, and never one read off the drawing to correct it. " +
  "To change what an opening is (door, window or one exact type), use set_opening_type. " +
  "An opening's own tag is the mark printed on the sheet and the server reads heights out of " +
  "it, so it is never rewritten from here: `tag` takes door or window, for the pieces of a " +
  "sheet that is not converted yet. " +
  "One request per door or window, so pass the selection you mean. Refer to the blueprint by name.";

const TYPE_DESCRIPTION = (queryTools: boolean): string =>
  "Set what a door or window IS: door or window, or one exact type (single swing door, " +
  "double swing door, sliding door, window, swing window, safe room window). Use this when the user corrects what an opening is. One write on the " +
  "opening; the wall surfaces on both sides of the wall follow it. Write a type only when the " +
  "drawing or the user's own words state it, never because of its size. `door` keeps a door's " +
  "exact type and turns anything else into a single swing door; `window` keeps a window's exact " +
  "type and turns anything else into a window. " +
  `Pass the ids of the doors and windows (class opening) or of the wall-surface pieces across them (class ${OPENING_PIECE_CLASS}): ` +
  `a piece's id is resolved to its door or window, and each opening is written once. ${openingIds(queryTools)} ` +
  "On a sheet that is not converted yet (its pieces are not read_only) a door or window id is " +
  "refused: mark its pieces with set_opening_height and tag door or window instead. An " +
  "opening's tag, the mark printed on the sheet, is never changed here. Refer to the blueprint by name.";

export const wrongClass = (tool: Tool, queryTools: boolean): string =>
  "That element is not a door or window, nor a wall-surface piece across one (class " +
  `${OPENING_PIECE_CLASS}), so it has no ${tool === "set_opening_type" ? "type" : "height or sill"} to set. ` +
  `${openingIdsData(queryTools)} Those are the ids this tool writes to.`;

export const legacySheet = (tool: Tool, queryTools: boolean): string =>
  tool === "set_opening_type"
    ? "This sheet is not converted yet, so its doors and windows hold no type that their wall " +
      "surfaces follow. The wall-surface pieces across the opening can be marked instead, with " +
      `set_opening_height and tag door or window. ${openingPieceIdsData(queryTools)}`
    : "This sheet is not converted yet, so its doors and windows hold no height of their own: " +
      `the height lives on the wall-surface pieces across each opening (class ${OPENING_PIECE_CLASS}). ` +
      `${openingPieceIdsData(queryTools)} Those are the ids this tool writes to.`;

export const LEGACY_WIDTH =
  "This sheet is not converted yet, so its doors and windows hold no width of their own and none was stored. A width can only be changed on the drawing in Kamai.";

/** What a write on a converted sheet did, in one line for the model. No figure in it. */
export function effectOf(fields: readonly string[], queryTools: boolean): string {
  const parts: string[] = [];
  if (fields.includes("height")) {
    parts.push(
      "The height is stored once on each door or window, in metres; the wall surfaces on both sides of the wall now use it.",
    );
  }
  if (fields.includes("sill")) {
    parts.push("The sill is stored on the window, in metres; wall-surface figures take no account of the sill yet.");
  }
  if (fields.includes("width")) {
    parts.push(
      "The width is stored on each door or window, in metres: the opening was resized about its centre and the wall surfaces on both sides of the wall now follow it.",
    );
  }
  if (fields.includes("type") || fields.includes("tag")) {
    parts.push("The type is stored once on each door or window; the wall surfaces on both sides of the wall now follow it.");
  }
  if (queryTools && ["height", "width", "type", "tag"].some((field) => fields.includes(field))) {
    parts.push("calculate_wall_surface_area now returns the new figures.");
  }
  return parts.join(" ");
}

// ── refusals ─────────────────────────────────────────────────────────────────────────

/** Refusals that are the same for every element of a call, because every element gets the
 * same body: once one arrives, the rest are not sent. */
const STOPS_FAN_OUT = new Set(["needs_scale", "invalid_request", "route_missing", "no_scale"]);

/** Reasons that name the sheet, not the element: every element of the call would give it. */
const SHEET_WIDE = new Set(["no_scale"]);

/** Reasons a sill was refused on an element that can take the rest of the body: a door, or a
 * piece of a sheet that is not converted. The rest is sent again without the sill. */
const SILL_REFUSALS = new Set(["sill_on_door", "sill_on_piece"]);

/** The snake code of a refusal written as {code, message} (data-integrity spec §5): a 422
 * (or a 400, from a route that has not moved to 422 yet) whose code is not one of the API
 * layer's own problem codes. A 400 with no code at all reads as "internal" and is not one. */
function contractCode(err: ApiError): string | undefined {
  return (err.status === 422 || err.status === 400) && !(err.code in MESSAGES) ? err.code : undefined;
}

/** Why the API layer refused THIS element, when it said: the `reason` extension member, a
 * code that names one, or the code of a {code, message} refusal. */
function elementReason(err: ApiError): string | undefined {
  return (
    err.details.reason ??
    (err.code === "legacy_sheet" || err.code === "wrong_class" ? err.code : undefined) ??
    contractCode(err)
  );
}

/** The plain sentence for a refusal code, for when the API layer sent no message of its own.
 * No figure in any of them: a number offered here is a number that gets copied. */
export function codeSentence(code: string, queryTools: boolean): string | undefined {
  switch (code) {
    case "no_scale":
      return queryTools
        ? NEEDS_SCALE_WITH_SET_SCALE
        : "This sheet has no usable scale, so a width cannot be turned into the drawing's units. The sheet's scale has to be set first, then the width can be written.";
    case "width_out_of_range":
      return "That width is not one a door or window can have. Widths are taken in metres, so a width given in another unit can land out of range.";
    case "sill_on_door":
      return "A door has no sill; a sill is stored on windows only.";
    case "sill_on_piece":
      return "A sill is stored on a converted sheet's door or window, never on a wall-surface piece.";
    default:
      return undefined;
  }
}

/** Why one element was turned away, phrased so the model can fix it in this turn.
 *
 * The wrong-class refusal is checked by status: it is per element (a wall in a selection
 * of opening pieces), and the API layer sends it as invalid_request with 409, so keying on
 * the code alone would stop the whole fan-out over one wrong id. Then the `code`; the
 * status-only branches are for an API layer that answers with a bare `detail` string. The
 * status itself never reaches the prose. */
export function refusalFor(err: ApiError, tool: Tool, ctx: ToolContext): string {
  const { queryTools } = ctx;
  const reason = elementReason(err);
  if (reason === "legacy_sheet") return legacySheet(tool, queryTools);
  // A wall surface the derivation split, which follows no single opening.
  if (reason === "derived") return DERIVED_SURFACE_REFUSAL;
  if (reason === "wrong_class" || err.status === 409) return wrongClass(tool, queryTools);
  // {code, message}: the message is the sentence, written by the API layer for the caller.
  const code = contractCode(err);
  if (code) {
    return err.detail ?? codeSentence(code, queryTools) ?? `Kamai refused this element (${code.replace(/_/g, " ")}).`;
  }
  if (err.code === "needs_scale") return toolErrorText(err, tool, { queryTools, integrityTools: ctx.integrityTools });
  if (err.code === "invalid_request" && err.detail) return err.detail;
  const known = reason ? codeSentence(reason, queryTools) : undefined;
  if (known) return known;
  if (err.code === "route_missing") return err.message;
  if (err.status === 400) {
    return (
      "This sheet has no usable scale, so a height cannot be converted into the drawing's " +
      "units. The sheet's scale has to be set first, then the height can be written."
    );
  }
  if (err.status === 404) {
    return "No element with that id is on this sheet. list_elements lists the ids on it.";
  }
  return toolErrorText(err, tool, { queryTools, integrityTools: ctx.integrityTools, refused: ctx.refused });
}

/** Whether a refusal is about the element rather than the request, so the rest of the
 * selection still goes out: the wrong class, an id not on the sheet, or anything the API
 * layer marks with a `reason` (a sill on a door). */
function perElement(err: ApiError): boolean {
  const reason = elementReason(err);
  if (reason && SHEET_WIDE.has(reason)) return false;
  return err.status === 409 || (err.status === 404 && err.code !== "route_missing") || Boolean(reason);
}

// ── the fan-out ──────────────────────────────────────────────────────────────────────

type Refused = { id: string; reason: string; code?: string };
/** Written, but one field of the body was not: a sill on a door. */
type Partly = { id: string; not_written: string[]; reason: string };
type Covered = { id: string; opening_id: string };
type Outcome =
  | { kind: "written"; row: OpeningAttributes; partly?: Partly }
  | { kind: "refused"; row: Refused }
  | { kind: "covered"; row: Covered };

/** The opening an answer says it wrote, on a converted sheet; undefined on any other. */
const writtenOpening = (row: OpeningAttributes): string | undefined =>
  typeof row.opening_id === "string" && row.opening_id ? row.opening_id : undefined;

/** PATCH every id with the same body, and say what happened to each.
 *
 * Until the first write lands, one at a time: its answer says what kind of sheet this is.
 * An unconverted sheet's answer is a piece, and the rest go out four at a time as they
 * always did. A converted sheet's answer is the opening with every one of its pieces, and
 * the rest go out one at a time, skipping every id an earlier answer already covered: two
 * pieces of one door is one write, not two, and the second id is reported as covered. One
 * at a time costs nothing there, since the API layer writes a sheet under its lock.
 *
 * A refusal every element would give (no scale, words that do not state the figure, a route
 * the API does not have) stops the rest from being sent: N identical failures is N
 * pointless round trips. */
/** One element's answer. `nothing`: the API layer answered, but none of the fields asked for
 * is stored (a width alone, on a sheet that is not converted): a refusal, not a write. */
type Sent = { row: OpeningAttributes; partly?: Omit<Partly, "id">; nothing?: boolean };

async function writeEach(
  ids: readonly string[],
  send: (id: string) => Promise<Sent>,
  refuse: (err: ApiError) => string,
): Promise<Outcome[]> {
  const outcomes = new Array<Outcome>(ids.length);
  const coveredBy = new Map<string, string>();
  let sharedRefusal: string | undefined;
  // An object, not a `let`: the closure sets it, and narrowing would read a let as stuck.
  const seen: { sheet: "unknown" | "legacy" | "converted" } = { sheet: "unknown" };

  const one = async (i: number) => {
    const id = ids[i]!;
    if (sharedRefusal) {
      outcomes[i] = { kind: "refused", row: { id, reason: sharedRefusal } };
      return;
    }
    const covering = coveredBy.get(id);
    if (covering !== undefined) {
      outcomes[i] = { kind: "covered", row: { id, opening_id: covering } };
      return;
    }
    try {
      const { row, partly, nothing } = await send(id);
      const opening = writtenOpening(row);
      if (opening !== undefined) {
        seen.sheet = "converted";
        for (const key of [opening, id, row.resolved_from, ...(row.pieces ?? []).map((piece) => piece.id)]) {
          if (key) coveredBy.set(key, opening);
        }
      } else if (seen.sheet === "unknown") {
        seen.sheet = "legacy";
      }
      if (nothing && partly) {
        // Per element, like any refusal about the element: the rest still go out, so an id
        // that is not an opening piece, or not on the sheet, gets its own reason.
        outcomes[i] = { kind: "refused", row: { id, reason: partly.reason } };
        return;
      }
      outcomes[i] = { kind: "written", row, ...(partly ? { partly: { id, ...partly } } : {}) };
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      const reason = refuse(err);
      if (!perElement(err) && (STOPS_FAN_OUT.has(err.code) || err.status === 400)) sharedRefusal = reason;
      const code = elementReason(err);
      outcomes[i] = { kind: "refused", row: { id, reason, ...(code ? { code } : {}) } };
    }
  };

  let i = 0;
  for (; i < ids.length && seen.sheet === "unknown"; i += 1) await one(i);
  const rest = Array.from({ length: ids.length - i }, (_, k) => i + k);
  if (seen.sheet === "legacy") {
    await mapBounded(rest, WRITE_CONCURRENCY, one);
  } else {
    for (const k of rest) await one(k);
  }
  return outcomes;
}

/** The tool's answer from the outcomes. Throws when nothing was written: that is not a
 * partial success, it is a failed call, and it goes back as an error so the model treats it
 * as one. The reason is the only one there is when every element gave the same answer,
 * which is the common case: one wrong selection, or one unscaled sheet. */
function report(outcomes: readonly Outcome[], fields: string[], queryTools: boolean) {
  // Split on the kind each outcome was given, so a row and a refusal can never both match
  // and an element be counted twice.
  const written = outcomes.flatMap((o) => (o.kind === "written" ? [o.row] : []));
  const refused = outcomes.flatMap((o) => (o.kind === "refused" ? [o.row] : []));
  const covered = outcomes.flatMap((o) => (o.kind === "covered" ? [o.row] : []));
  const partly = outcomes.flatMap((o) => (o.kind === "written" && o.partly ? [o.partly] : []));
  if (written.length === 0) {
    const reasons = [...new Set(refused.map((row) => row.reason))];
    throw new BadArgument(
      reasons.length === 1
        ? `Nothing was written. ${reasons[0]}`
        : `Nothing was written. ${refused.map((row) => `${row.id}: ${row.reason}`).join(" ")}`,
    );
  }
  const converted = written.some((row) => writtenOpening(row) !== undefined);
  // `covered` and `effect` only on a converted sheet: strict clients pin the key set of an
  // unconverted sheet's answer, which is what it always was.
  return {
    applied: true,
    changed: written.length,
    fields,
    written,
    refused,
    ...(covered.length ? { covered } : {}),
    ...(partly.length ? { partly_written: partly } : {}),
    ...(converted ? { effect: effectOf(fields, queryTools) } : {}),
  };
}

// ── output schemas ───────────────────────────────────────────────────────────────────

// One PATCH per element (per opening, on a converted sheet), one row per write in the
// answer. `written` carries what the sheet now stores for each write that landed, and
// `refused` carries the rest with the reason each one gave: an id that was turned away must
// never be folded into a count that reads as a success over it. `applied` is a restatement
// of `changed > 0`, kept because the other write tools all report one.
const legacyOutput = z.object({
  applied: z.boolean(),
  changed: z.number(),
  fields: z.array(z.string()),
  written: z.array(openingPieceAttributesSchema),
  refused: z.array(z.object({ id: z.string(), reason: z.string() })),
});

const integrityOutput = legacyOutput.extend({
  written: z.array(openingAttributesSchema),
  refused: z.array(
    z.object({
      id: z.string(),
      reason: z.string(),
      code: z.string().optional().describe("Kamai's code for the refusal, when it gave one."),
    }),
  ),
  partly_written: z
    .array(z.object({ id: z.string(), not_written: z.array(z.string()), reason: z.string() }))
    .optional()
    .describe("Elements written without some of the fields asked for (a sill on a door), and why. Tell the user."),
  covered: z
    .array(z.object({ id: z.string(), opening_id: z.string() }))
    .optional()
    .describe("Ids not sent because an earlier write in this call already wrote their door or window."),
  effect: z
    .string()
    .optional()
    .describe("What the write did on a converted sheet. Say it to the user in your own words."),
});

// ── registration ─────────────────────────────────────────────────────────────────────

/** One figure as the user stated it: all three fields, or none. A figure without its unit
 * is not a dimension, and one without the user's words is a figure the server will not
 * believe; both are the caller's to fix, so they are checked here. No worked figure in
 * these messages on purpose: a number offered here is a number that gets copied onto a real
 * drawing. */
function statement(
  name: "height" | "sill",
  value: number | undefined,
  unit: HeightStatement["unit"] | undefined,
  quote: string | undefined,
): HeightStatement | undefined {
  if (value !== undefined && unit === undefined) {
    throw new BadArgument(
      `${name} needs ${name}_unit: a bare number is not a dimension, and the unit is the one the user used.`,
    );
  }
  if (value !== undefined && quote === undefined) {
    throw new BadArgument(
      `${name} needs ${name}_quote: the user's own words stating it, copied exactly from their message. ` +
        `If the user did not state ${name === "height" ? "a height" : "a sill height"}, there is no ${name} to write: it has to come from them.`,
    );
  }
  if (value === undefined && (unit !== undefined || quote !== undefined)) {
    throw new BadArgument(`${name}_unit and ${name}_quote were passed without a ${name}.`);
  }
  return value === undefined ? undefined : { value, unit: unit!, quote: quote! };
}

function tooMany(ids: readonly string[]): void {
  if (ids.length > MAX_WRITE_IDS) {
    throw new BadArgument(
      `This writes one element per request, so it takes at most ${MAX_WRITE_IDS} ids at a time. A larger selection goes in several calls.`,
    );
  }
}

export function registerOpeningTools(server: McpServer, ctx: ToolContext): void {
  const { principal, queryTools, integrityTools } = ctx;
  // Flag off: develop's set_opening_height, untouched, and no set_opening_type.
  if (!integrityTools) {
    registerPieceHeightTool(server, ctx);
    return;
  }

  /** The fan-out and the answer, shared by both tools. */
  const write = async (
    tool: Tool,
    blueprintId: string,
    projectIdGiven: string | undefined,
    ids: readonly string[],
    body: OpeningAttributesBody,
    fields: string[],
  ) => {
    const projectId = await resolveProject(principal, blueprintId, projectIdGiven);
    const refuse = (err: ApiError) => refusalFor(err, tool, ctx);
    // Flag on only: the refusal is read the integrity way ({code, message}, per-element reason).
    const patch = (id: string, sent: OpeningAttributesBody) =>
      api.setOpeningAttributes(principal, projectId, blueprintId, id, sent).catch((err: unknown) => {
        throw err instanceof ApiError ? integrityError(err) : err;
      });
    const send = async (id: string): Promise<Sent> => {
      let row: OpeningAttributes;
      let partly: Sent["partly"];
      try {
        row = await patch(id, body);
      } catch (err) {
        // A sill on a door (or on a piece of a sheet that is not converted) refuses the whole
        // body, so a selection of doors and windows given a height and a sill would lose the
        // doors' heights. The API layer has said this element takes no sill: send the rest.
        const { sill, ...rest } = body;
        const reason = err instanceof ApiError ? elementReason(err) : undefined;
        const restSays = Object.values(rest).some((value) => value !== undefined);
        if (!(err instanceof ApiError) || sill === undefined || !reason || !SILL_REFUSALS.has(reason) || !restSays) {
          throw err;
        }
        row = await patch(id, rest);
        partly = { not_written: ["sill"], reason: refuse(err) };
      }
      // A width is the opening's own; an answer that is not an opening (a sheet that is not
      // converted, whose pieces were written) holds no width the call can claim.
      if (body.width_m !== undefined && writtenOpening(row) === undefined) {
        partly = {
          not_written: [...(partly?.not_written ?? []), "width"],
          reason: [partly?.reason, LEGACY_WIDTH].filter(Boolean).join(" "),
        };
      }
      const asked = Object.entries(body).flatMap(([key, value]) =>
        value === undefined ? [] : [key === "width_m" ? "width" : key],
      );
      const nothing = partly !== undefined && asked.every((field) => partly!.not_written.includes(field));
      return { row, ...(partly ? { partly } : {}), ...(nothing ? { nothing } : {}) };
    };
    const outcomes = await writeEach(ids, send, refuse);
    return text(report(outcomes, fields, queryTools));
  };

  const unitGuide =
    "Feet and inches written together are ONE height: pass their total in inches with unit in, never either part alone.";

  const heightShape = {
    blueprint_id: z.string().describe(BLUEPRINT_ID_PARAM),
    project_id: z.string().optional().describe(PROJECT_ID_PARAM),
    ids: z
      .array(z.string())
      .min(1)
      .describe(
        `Ids of doors and windows (class opening) or of their wall-surface pieces (class ${OPENING_PIECE_CLASS}). Any other class is refused.`,
      ),
    height: z
      .number()
      .positive()
      .finite()
      .optional()
      .describe(
        "The height the USER stated, counted in `height_unit`. Ask them for it rather than supplying a standard or assumed figure. Omit to leave heights alone.",
      ),
    height_unit: z
      .enum(HEIGHT_UNITS)
      .optional()
      .describe(`Unit of \`height\`. Mandatory with it, because a bare number is not a dimension. ${unitGuide}`),
    height_quote: z
      .string()
      .min(1)
      .max(300)
      .optional()
      .describe(
        "The user's own words stating this height, copied exactly from their message, feet and inch marks included. Required with height.",
      ),
    sill: z
      .number()
      .nonnegative()
      .finite()
      .optional()
      .describe(
        "The sill height the USER stated, how high the bottom of the window is above the floor, counted in `sill_unit`. Windows only. Ask them for it rather than supplying a standard or assumed figure. Omit to leave sills alone.",
      ),
    sill_unit: z
      .enum(HEIGHT_UNITS)
      .optional()
      .describe(`Unit of \`sill\`. Mandatory with it, because a bare number is not a dimension. ${unitGuide}`),
    sill_quote: z
      .string()
      .min(1)
      .max(300)
      .optional()
      .describe(
        "The user's own words stating this sill height, copied exactly from their message, feet and inch marks included. Required with sill.",
      ),
    width_m: z
      .number()
      .min(0.2)
      .max(6)
      .finite()
      .optional()
      .describe(
        "The width of the door or window across the wall that the USER stated, converted to metres. Doors and windows only (a piece's id is resolved to its door or window); the opening is resized about its centre. Never a standard, typical or assumed width. Omit to leave widths alone.",
      ),
    tag: z
      .enum(["door", "window"])
      .optional()
      .describe(
        "Door or window, on the wall-surface pieces of a sheet that is not converted yet: what the user says they cross. Never read off the opening's size, and never copied from the mark printed on the sheet. To set what a door or window is, use set_opening_type.",
      ),
  };

  server.registerTool(
    "set_opening_height",
    {
      title: "Set a door or window's height, sill or width",
      description: integrityHeightDescription(queryTools),
      inputSchema: heightShape,
      outputSchema: looseOutput(integrityOutput),
      annotations: DESTRUCTIVE_IDEMPOTENT,
    },
    async (args) => {
      const { blueprint_id, project_id, ids, height, height_unit, height_quote, tag, sill, sill_unit, sill_quote, width_m } =
        args;
      try {
        if (height === undefined && sill === undefined && tag === undefined && width_m === undefined) {
          throw new BadArgument(
            "This needs height (with height_unit and height_quote), sill (with sill_unit and sill_quote), width_m or tag. An ids-only call would change nothing.",
          );
        }
        const heightStated = statement("height", height, height_unit, height_quote);
        const sillStated = statement("sill", sill, sill_unit, sill_quote);
        tooMany(ids);
        // The figures travel as the user stated them. The server checks the words, converts
        // to metres and, on a sheet that is not converted yet, into the drawing's units.
        const body: OpeningAttributesBody = { tag, height: heightStated, sill: sillStated, width_m };
        const fields = [
          ...(heightStated ? ["height"] : []),
          ...(sillStated ? ["sill"] : []),
          ...(width_m === undefined ? [] : ["width"]),
          ...(tag === undefined ? [] : ["tag"]),
        ];
        return await write("set_opening_height", blueprint_id, project_id, ids, body, fields);
      } catch (err) {
        ctx.fail(err, "set_opening_height");
      }
    },
  );

  server.registerTool(
    "set_opening_type",
    {
      title: "Set a door or window's type",
      description: TYPE_DESCRIPTION(queryTools),
      inputSchema: {
        blueprint_id: z.string().describe(BLUEPRINT_ID_PARAM),
        project_id: z.string().optional().describe(PROJECT_ID_PARAM),
        ids: z
          .array(z.string())
          .min(1)
          .describe(
            `Ids of doors and windows (class opening) or of their wall-surface pieces (class ${OPENING_PIECE_CLASS}). Any other class is refused.`,
          ),
        type: z
          .enum(OPENING_TYPES)
          .describe(
            "door or window when that is all the drawing or the user says; one exact type when they state it. Never from the opening's size, and never the mark printed on the sheet.",
          ),
      },
      outputSchema: looseOutput(integrityOutput),
      annotations: DESTRUCTIVE_IDEMPOTENT,
    },
    async ({ blueprint_id, project_id, ids, type }) => {
      try {
        tooMany(ids);
        return await write("set_opening_type", blueprint_id, project_id, ids, { type }, ["type"]);
      } catch (err) {
        ctx.fail(err, "set_opening_type");
      }
    },
  );
}

// ── flag off: develop's set_opening_height, word for word ───────────────────────────
// One call to Kamai's opening-pieces batch route (the API layer), which decides what is
// written and what is refused. Moved here from server.ts unchanged when phase 1 met develop's
// batch route, so the advertised tool with KAMAI_INTEGRITY_TOOLS off stays develop's.

/** Why one opening piece was turned away (the API's per-element `code`), phrased so the
 * model can fix it in this turn. */
export function elementRefusal(code: string, queryTools: boolean): string {
  if (code === "wrong_class") {
    return (
      "That element is not a wall-surface opening piece, so no height and no door/window tag " +
      `can be stored on it. Only elements of class ${OPENING_PIECE_CLASS} carry those two ` +
      `fields. ${openingPieceIdsData(queryTools)} Those are the ids this tool writes to. An opening itself ` +
      "is not one of them, and its tag is the mark printed on the sheet, which is never rewritten."
    );
  }
  return "No element with that id is on this sheet. list_elements lists the ids on it.";
}

/** A refusal of the whole call, which Kamai gives before writing anything. */
function callRefusal(err: ApiError, queryTools: boolean): string | null {
  if (err.code === "needs_scale") return toolErrorText(err, "set_opening_height", { queryTools });
  if (err.code === "invalid_request" && err.detail) return err.detail;
  if (err.code === "route_missing") return err.message;
  return null;
}

function registerPieceHeightTool(server: McpServer, ctx: ToolContext): void {
  const { principal, queryTools } = ctx;
  server.registerTool(
    "set_opening_height",
    {
      title: "Set an opening piece's height or door/window tag",
      description:
        "Store a height, or a door/window tag, on the wall-surface pieces drawn across an " +
        `opening. Use this when the user states how tall doors or windows are. Class ${OPENING_PIECE_CLASS} is the ONLY class that carries these two ` +
        "fields: a plain wall, a room, or the opening itself is refused, for the height as " +
        `much as for the tag. ${openingPieceIds(queryTools)} ` +
        "A floor plan carries no vertical dimension, so these pieces arrive with no height and " +
        "every wall-surface figure computed from them falls back to a declared default. A " +
        "height written here STAYS on the drawing and is read back instead of that default. " +
        "The height is the USER's to give: pass the number, the unit they stated and " +
        "height_quote, their own words containing that number and unit; a height without a " +
        "matching quote is refused. Never pass a standard, typical or assumed height; if the " +
        "user has not said how tall these are, ask them. " +
        "An opening's own tag is the mark printed on the sheet and the server reads heights " +
        "out of it, so it is never rewritten from here: door and window are the only values " +
        "accepted, and only on wall-surface opening pieces. " +
        "Pass the whole selection in one call: it is written together, and an element that cannot " +
        "take the value comes back in refused while the rest are written. Refer to the blueprint by name." + " " + RESULT_LINK,
      inputSchema: {
        blueprint_id: z.string().describe(BLUEPRINT_ID_PARAM),
        project_id: z.string().optional().describe(PROJECT_ID_PARAM),
        ids: z
          .array(z.string())
          .min(1)
          .describe(
            `Local ids of class ${OPENING_PIECE_CLASS} only. Any other class is refused.`,
          ),
        height: z
          .number()
          .positive()
          .finite()
          .optional()
          .describe(
            "The height the USER stated, counted in `height_unit`. Ask them for it rather than supplying a standard or assumed figure. Omit to leave heights alone.",
          ),
        height_unit: z
          .enum(HEIGHT_UNITS)
          .optional()
          .describe(
            "Unit of `height`. Mandatory with it, because a bare number is not a dimension. Feet and inches written together are ONE height: pass their total in inches with unit in, never either part alone.",
          ),
        height_quote: z
          .string()
          .min(1)
          .max(300)
          .optional()
          .describe(
            "The user's own words stating this height, copied exactly from their message, feet and inch marks included. Required with height.",
          ),
        tag: z
          .enum(["door", "window"])
          .optional()
          .describe(
            "What the user says these pieces cross. Never read off the opening's size, and never copied from the mark printed on the sheet.",
          ),
      },
      outputSchema: looseOutput(legacyOutput),
      annotations: DESTRUCTIVE_IDEMPOTENT,
    },
    async ({ blueprint_id, project_id, ids, height, height_unit, height_quote, tag }) => {
      try {
        if (height === undefined && tag === undefined) {
          throw new BadArgument(
            "This needs height (with height_unit and height_quote) or tag. An ids-only call would change nothing.",
          );
        }
        // The unit and the words are half the dimension, and they are checked here rather
        // than left to the server because the fix is the caller's: a height whose unit went
        // missing is a height nobody can read back, and one without the user's words is a
        // height the server will not believe. No worked figure in these messages on purpose:
        // a number offered here is a number that gets copied onto a real drawing.
        if (height !== undefined && height_unit === undefined) {
          throw new BadArgument(
            "height needs height_unit: a bare number is not a dimension, and the unit is the one the user used.",
          );
        }
        if (height !== undefined && height_quote === undefined) {
          throw new BadArgument(
            "height needs height_quote: the user's own words stating it, copied exactly from their message. If the user did not state a height, there is no height to write: it has to come from them.",
          );
        }
        if (height === undefined && (height_unit !== undefined || height_quote !== undefined)) {
          throw new BadArgument("height_unit and height_quote were passed without a height.");
        }
        if (ids.length > MAX_WRITE_IDS) {
          throw new BadArgument(
            `This takes at most ${MAX_WRITE_IDS} ids at a time. A larger selection goes in several calls.`,
          );
        }
        const projectId = await resolveProject(principal, blueprint_id, project_id);
        // The height travels as the user stated it. The server checks the words, converts
        // to metres and then into the drawing's units through the sheet's scale.
        const body = {
          tag,
          height:
            height === undefined
              ? undefined
              : { value: height, unit: height_unit!, quote: height_quote! },
        };

        // Kamai writes the whole selection in one call and decides what is written and what is
        // refused (the API layer opening-pieces route); this relays its answer.
        let result: OpeningPiecesWritten;
        try {
          result = await api.setOpeningPieces(principal, projectId, blueprint_id, { ids, ...body });
        } catch (err) {
          const reason = err instanceof ApiError ? callRefusal(err, queryTools) : null;
          if (reason) throw new BadArgument(`Nothing was written. ${reason}`);
          throw err;
        }
        const refused = result.refused.map((row) => ({ id: row.id, reason: elementRefusal(row.code, queryTools) }));
        // Nothing written is a failed call, not a partial success: it goes back as an error.
        if (!result.applied) {
          const reasons = [...new Set(refused.map((row) => row.reason))];
          throw new BadArgument(
            reasons.length === 1
              ? `Nothing was written. ${reasons[0]}`
              : `Nothing was written. ${refused.map((row) => `${row.id}: ${row.reason}`).join(" ")}`,
          );
        }
        const links = Object.fromEntries(
          (["project_id", "blueprint_id", "app_url", "reference_ids"] as const).flatMap((key) => (result[key] ? [[key, result[key]]] : [])),
        );
        return text({ applied: true, changed: result.changed, fields: result.fields, written: result.written, refused, ...links });
      } catch (err) {
        ctx.fail(err, "set_opening_height");
      }
    },
  );
}
