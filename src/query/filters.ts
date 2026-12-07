import { z } from "zod";

import { ApiError } from "../api.ts";

import {
  BLUEPRINT_IDS_GUIDE,
  CATEGORY_GUIDE,
  CATEGORY_GUIDE_INTEGRITY,
  CLASS_GUIDE,
  HANDING_GUIDE,
  IN_FOLDER_GUIDE,
  NAME_CONTAINS_GUIDE,
  PROJECT_ID_GUIDE,
  RELATED_TO_GUIDE,
  SUB_CLASS_GUIDE,
  TAG_GUIDE,
  WALL_GROUP_GUIDE,
  WHERE_GUIDE,
  WHERE_GUIDE_INTEGRITY,
} from "./descriptions.ts";
import { vocabulary } from "./vocabulary.ts";

// A ref is `s<sheet hash>:<local id>`, the handle every query row carries.
export const REF_RE = /^s[0-9a-f]{4,16}:.{1,200}$/;
// A selection token minted by the API layer: q1 for count/find, w1 for wall surface.
export const SELECTION_RE = /^[qw]1\.[A-Za-z0-9_-]{1,4092}$/;

export const selectionSchema = z.string().regex(SELECTION_RE);

export const scopeShape = {
  project_id: z.string().min(1).optional().describe(PROJECT_ID_GUIDE),
  blueprint_ids: z.array(z.string().min(1)).min(1).max(25).optional().describe(BLUEPRINT_IDS_GUIDE),
};

// The API layer decides which sheets a project-wide room, wall, door or window query reads (room-scope/5);
// kamai-mcp only asks for it. "auto" is always sent: explicit blueprint_ids,
// a discipline filter or a query of anything else come back unchanged with a reason.
export const ROOM_SCOPE = "auto";
// Opts door and window queries in (count and find only: /query/wall-surface-area forbids the field).
export const ROOM_SCOPE_OPENINGS = true;
// Opts room queries in to room-scope/6: sheets that redraw a counted level, and superseded
// sheets, are left out. Implies the openings opt-in. Count and find only, as above.
export const ROOM_SCOPE_REDRAWS = true;
// Opts room queries in to room-scope/7: general sheets (cover, title, code, index, key
// plans) are left out too. Count and find only, as above.
export const ROOM_SCOPE_GENERAL = true;

// The opt-ins an older API layer refuses (extra="forbid"), each with the log event its fallback writes.
const OPT_INS: Record<string, string> = {
  room_scope_redraws: "room_scope_redraws_fallback",
  room_scope_general: "room_scope_general_fallback",
};

/** The opt-ins a refusal names: an API layer before room-scope/6 names both, one before /7 only general. Empty for any other refusal. */
export function refusedOptIns(err: unknown): string[] {
  if (!(err instanceof ApiError) || (err.status !== 400 && err.status !== 422)) return [];
  return Object.keys(OPT_INS).filter((field) => (err.detail ?? "").includes(field));
}

export const optInFallbackEvent = (field: string): string => OPT_INS[field]!;

/** A door or window answer under a rule older than room-scope/5: ask again without the opt-in (every sheet, as before). */
export function openingsRuleTooOld(out: Record<string, unknown>): boolean {
  const rs = out.room_scope as { rule_version?: unknown; family?: unknown; kind?: unknown } | null | undefined;
  if (!rs || (rs.family == null && rs.kind !== "openings")) return false;
  const m = /^room-scope\/(\d+)$/.exec(String(rs.rule_version ?? ""));
  return !m || Number(m[1]) < 5;
}

/** The filter fields of a query tool, their enums taken from Kamai's vocabulary as it is now. */
export const filterShape = (v = vocabulary()) => ({
  category: z.enum(v.categories).optional().describe(CATEGORY_GUIDE),
  class: z.array(z.enum(v.classes)).min(1).max(8).optional().describe(CLASS_GUIDE),
  sub_class: z.array(z.enum(v.sub_classes)).min(1).max(15).optional().describe(SUB_CLASS_GUIDE),
  name_contains: z.string().min(1).max(200).optional().describe(NAME_CONTAINS_GUIDE),
  tag: z.array(z.string().min(1).max(100)).min(1).max(100).optional().describe(TAG_GUIDE),
  in_folder: z.string().min(1).max(200).optional().describe(IN_FOLDER_GUIDE),
  handing: z.array(z.enum(v.handing)).min(1).max(4).optional().describe(HANDING_GUIDE),
  related_to: z.array(z.string().regex(REF_RE)).min(1).max(50).optional().describe(RELATED_TO_GUIDE),
  where: z.union([z.record(z.string(), z.unknown()), z.string().max(8192)]).optional().describe(WHERE_GUIDE),
});

/** filterShape as KAMAI_INTEGRITY_TOOLS advertises it: the integrity category guide, and the
 * wall_group filter (with the `where` guide that names it). Off, filterShape exactly. */
export const filterShapeFor = (integrityTools: boolean, v = vocabulary()) => {
  const shape = filterShape(v);
  if (!integrityTools) return shape;
  const { where: _where, ...rest } = shape;
  return {
    ...rest,
    category: z.enum(v.categories).optional().describe(CATEGORY_GUIDE_INTEGRITY),
    wall_group: z.array(z.string().min(1).max(200)).min(1).max(26).optional().describe(WALL_GROUP_GUIDE),
    where: z.union([z.record(z.string(), z.unknown()), z.string().max(8192)]).optional().describe(WHERE_GUIDE_INTEGRITY),
  };
};

// Every key a body may carry. wall_group only ever arrives with the flag on: the flag-off
// input is strict and has no such key.
const FILTER_KEYS = Object.keys(filterShapeFor(true)) as Array<keyof ReturnType<typeof filterShapeFor>>;

const COMBINATOR: Record<string, string> = { any: "any", anyof: "any", or: "any", all: "all", allof: "all", and: "all" };
const FIELD_ALIAS: Record<string, string> = { id: "ref" };

/** Coerce the `where` shapes models actually send into the one the API takes, instead
 * of refusing them: each refusal costs a whole model round trip over the full context.
 *
 * Applied at every nested node. A JSON string is parsed (a double-encoded filter); `{}`, `[]` and
 * `""` mean no filter (undefined); `anyOf` / `or` / `ALL` / `and` and the like become
 * `any` / `all`, at any depth: inside `any`, `all`, `not`, `related.match`, `related.via`
 * and `spatial.of`. A leaf keyed `name` instead of `field` gets `field`, and field `id`
 * (which the grammar has no other meaning for) becomes `ref`; a bare element id is then
 * refused by the grammar with what a ref looks like. Anything else passes through
 * untouched for the API's grammar to judge: this fixes shapes, never meaning. Two keys
 * that would land on one combinator ({any, or}) keep their own names, so the grammar
 * refuses the node instead of one branch silently replacing the other. A string
 * that is not JSON is passed through as it is, so the grammar can say what is wrong with it. */
export function repairWhere(where: unknown): unknown {
  if (typeof where === "string") {
    const trimmed = where.trim();
    if (!trimmed) return undefined;
    try {
      where = JSON.parse(trimmed);
    } catch {
      return where;
    }
  }
  if (Array.isArray(where) && where.length === 0) return undefined;
  if (isRecord(where) && Object.keys(where).length === 0) return undefined;
  return repairNode(where);
}

function repairNode(node: unknown): unknown {
  if (!isRecord(node)) return node;
  const out: Record<string, unknown> = {};
  const canonOf = (key: string) => COMBINATOR[key.toLowerCase()] ?? key;
  const keys = Object.keys(node);
  for (const [key, value] of Object.entries(node)) {
    const canon = canonOf(key);
    out[keys.filter((k) => canonOf(k) === canon).length > 1 ? key : canon] = value;
  }
  if ("op" in out && !("field" in out) && typeof out.name === "string") {
    out.field = out.name;
    delete out.name;
  }
  if (typeof out.field === "string") out.field = FIELD_ALIAS[out.field.toLowerCase()] ?? out.field;
  for (const combo of ["any", "all"]) {
    const parts = out[combo];
    if (Array.isArray(parts)) out[combo] = parts.map(repairNode);
  }
  if ("not" in out) out.not = repairNode(out.not);
  if (isRecord(out.related)) {
    const related = { ...out.related };
    if ("match" in related) related.match = repairNode(related.match);
    if ("via" in related) related.via = repairNode(related.via);
    out.related = related;
  }
  if (isRecord(out.spatial)) {
    const spatial = { ...out.spatial };
    if ("of" in spatial) spatial.of = repairNode(spatial.of);
    out.spatial = spatial;
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The filter fields of a tool call as the API's filter body: only what was
 * given, with `where` repaired and dropped when it means no filter. */
export function filterBody(args: Record<string, unknown>): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const key of FILTER_KEYS) {
    const value = args[key];
    if (value === undefined) continue;
    if (key === "where") {
      const repaired = repairWhere(value);
      if (repaired !== undefined) body.where = repaired;
      continue;
    }
    body[key] = value;
  }
  return body;
}
