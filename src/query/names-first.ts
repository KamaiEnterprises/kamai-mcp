import { ApiError, api, type NamedProjectPage, type ProjectPage } from "../api.ts";
import type { Principal } from "../auth.ts";
import { entryCost, hostCost, pickInOrder } from "./budget.ts";

export type Listed = ProjectPage["items"][number];

// Every project of a large account in one call: names and blueprint_count only, read from the list itself.
export const NAMES_PAGE = 200;
// The API layer's ceiling on project_ids.
export const PROJECT_IDS_MAX = 50;
// Ids become app path segments in open_kamai; nothing that could leave the segment is let through. It is also the API layer's
// project_ids shape, and one id outside it is a 400 for the whole request.
export const APP_ID = /^[A-Za-z0-9_-]{1,128}$/;

// TRANSITIONAL until the API layer serves include=blueprint_count and project_ids on every deployment:
// null is an API layer that refuses the include, and the caller answers as it did before. Remove with it.
export async function namedPage(principal: Principal, limit: number, cursor?: string, name?: string): Promise<NamedProjectPage | null> {
  try {
    return await api.listProjects(principal, limit, cursor, "blueprint_count", undefined, name);
  } catch (err) {
    if (err instanceof ApiError && err.status === 400 && /include/i.test(err.detail ?? "")) return null;
    throw err;
  }
}

/** The blueprints of `picked` in one request, in list order. null (TRANSITIONAL): the API layer
 * answered with a project it was not asked for, so it does not know project_ids. */
export async function blueprintsOf(principal: Principal, picked: readonly Listed[]): Promise<ProjectPage | null> {
  const ids = picked.map((p) => p.id);
  const page = await api.listProjects(principal, ids.length, undefined, "blueprints", ids);
  const asked = new Set(ids);
  return page.items.every((p) => asked.has(p.id)) ? page : null;
}

/** In list order, the projects whose estimated blueprints fit `rooms` (one per measure), passing over a project
 * that does not. A project of unknown count is counted as one blueprint: an empty project is read. */
export function pickProjects(
  listed: readonly Listed[],
  rooms: readonly number[],
  measures: ReadonlyArray<(value: unknown) => number>,
  shell: (p: Listed) => unknown,
  row: unknown,
): Listed[] {
  return pickInOrder(
    listed.filter((p) => APP_ID.test(p.id)),
    rooms,
    (p) => measures.map((measure) => entryCost(measure, shell(p), row, p.blueprint_count ?? 1)),
    PROJECT_IDS_MAX,
  );
}

/** The measure fitsHost applies for `family`. */
export const hostMeasure = (family: string | undefined) => (value: unknown) => hostCost(value, family);
