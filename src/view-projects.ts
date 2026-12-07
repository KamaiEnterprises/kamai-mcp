import { api, noticeOf, type ProjectPage } from "./api.ts";
import type { Principal } from "./auth.ts";
import { nextStep } from "./next-step.ts";
import { fitsHost, hostRoom, pickInOrder } from "./query/budget.ts";
import { APP_ID, NAMES_PAGE, blueprintsOf, hostMeasure, namedPage, pickProjects, type Listed } from "./query/names-first.ts";

// One panel of projects: 50 projects with 4,124 blueprints came to 404 KB, and the host then showed no panel
//. Only when no project fits whole is the newest listed with part of its blueprints, so that a list of
// projects never comes back empty.
const PROJECTS_VIEW_PAGE = 45;
export const PROJECTS_VIEW_BYTES = 60_000;

export const OTHER_PROJECTS_NOTE =
  "other_projects are this account's projects that are not in the panel, by name and blueprint_count; " +
  "list_blueprints with a project's project_id lists that project's blueprints.";

const EVERY_PROJECT =
  "list_blueprints without project_id lists every project of this account by name and blueprint_count; " +
  "its next_cursor continues the list page by page.";

export function notListedNote(counted: boolean, beyond: boolean): string {
  const which = counted
    ? "projects_not_listed is the number of this account's projects that are in neither the panel nor other_projects" +
      (beyond ? "; the account has more projects past those, not counted here. " : ". ")
    : "This account has more projects than the panel and other_projects name. ";
  return which + EVERY_PROJECT;
}

type Sheet = { id: string; name?: string | null; ready: boolean };
type PanelProject = { id: string; name: string; app_url?: string; blueprints: Sheet[] };
type Cut = { project_id: string; shown: number; total: number };
export type ProjectsView = { panel: { projects: PanelProject[]; count: number }; forModel: Record<string, unknown> };

// A sheet as the panel lists it, for the estimate before the blueprints are read: an id as long as a UUID, a long name.
const SAMPLE_SHEET: Sheet = { id: "0".repeat(36), name: "x".repeat(48), ready: false };

const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

const panelProject = (p: Listed): PanelProject => ({
  id: p.id,
  name: p.name,
  ...(p.app_url ? { app_url: p.app_url } : {}),
  blueprints: (p.blueprints ?? []).map((b) => ({ id: b.id, name: b.name, ready: b.ready })),
});

const otherProject = (p: Listed) => ({
  project_id: p.id,
  name: p.name,
  ...(p.blueprint_count != null ? { blueprint_count: p.blueprint_count } : {}),
});

function withinBytes<T extends { id: string; blueprints: unknown[] }>(
  projects: T[],
  budget: number,
): { projects: T[]; cut?: Cut } {
  const first = projects[0];
  if (first && bytesOf(first) > budget) {
    let bytes = bytesOf({ ...first, blueprints: [] });
    let shown = 0;
    for (const blueprint of first.blueprints) {
      bytes += bytesOf(blueprint) + 1;
      if (bytes > budget) break;
      shown += 1;
    }
    return {
      projects: [{ ...first, blueprints: first.blueprints.slice(0, shown) }],
      cut: { project_id: first.id, shown, total: first.blueprints.length },
    };
  }
  const kept: T[] = [];
  let bytes = 0;
  for (const project of projects) {
    bytes += bytesOf(project);
    if (bytes > budget) break;
    kept.push(project);
  }
  return { projects: kept };
}

/** view_projects: names and counts first, then the blueprints of the projects that fit, in one request. */
export async function projectsView(principal: Principal, family: string | undefined, chatAttachments = false): Promise<ProjectsView> {
  const named = await namedPage(principal, NAMES_PAGE);
  if (!named) return projectsViewBefore(principal, chatAttachments);
  const notice = noticeOf(named);
  const host = hostMeasure(family);
  let listed = named.items;

  const answer = (projects: PanelProject[], others: Listed[], cut?: Cut): ProjectsView => {
    const more = named.next_cursor != null || listed.length < named.items.length || others.length > 0;
    const step = nextStep(named.items, !more && !cut, notice, chatAttachments);
    const notListed = named.items.length - listed.length;
    const beyond = named.next_cursor != null;
    return {
      panel: { projects, count: projects.length },
      // What is not in the panel goes to the model only: structuredContent keeps the closed schema hosts have pinned.
      forModel: {
        projects,
        count: projects.length,
        ...(others.length ? { other_projects: others.map(otherProject), other_projects_note: OTHER_PROJECTS_NOTE } : {}),
        ...(more ? { more_projects: true } : {}),
        ...(notListed ? { projects_not_listed: notListed } : {}),
        ...(notListed || beyond ? { projects_not_listed_note: notListedNote(notListed > 0, beyond) } : {}),
        ...(cut ? { blueprints_cut: cut } : {}),
        ...(notice ? { notice } : {}),
        ...(step ? { next_step: step } : {}),
      },
    };
  };
  const fits = (view: ProjectsView) => fitsHost(view.forModel, family);
  const othersThan = (ids: ReadonlySet<string>) => listed.filter((p) => !ids.has(p.id));

  while (listed.length > 1 && !fits(answer([], listed))) listed = listed.slice(0, Math.floor(listed.length * 0.9));
  const rooms = [PROJECTS_VIEW_BYTES, hostRoom(family) - host(answer([], listed).forModel)];

  // Nothing fits whole: the newest project with as many of its blueprints as fit, so the panel is never empty.
  const cutFirst = (first: PanelProject): ProjectsView => {
    const total = first.blueprints.length;
    const others = othersThan(new Set([first.id]));
    const viewOf = (n: number) =>
      answer([{ ...first, blueprints: first.blueprints.slice(0, n) }], others, n < total ? { project_id: first.id, shown: n, total } : undefined);
    let shown = withinBytes([first], PROJECTS_VIEW_BYTES).projects[0]!.blueprints.length;
    while (shown > 0 && !fits(viewOf(shown))) shown = Math.floor(shown * 0.9);
    return viewOf(shown);
  };

  if (!listed.length) return answer([], []);
  const shell = (p: Listed) => ({ ...panelProject(p), blueprints: [] });
  const picked = pickProjects(listed, rooms, [bytesOf, host], shell, SAMPLE_SHEET);
  if (!picked.length) {
    const newest = listed.find((p) => APP_ID.test(p.id));
    if (!newest) return answer([], listed);
    const read = await blueprintsOf(principal, [newest]);
    if (!read) return projectsViewBefore(principal, chatAttachments);
    return read.items.length ? cutFirst(panelProject(read.items[0]!)) : answer([], othersThan(new Set([newest.id])));
  }
  const read = await blueprintsOf(principal, picked);
  if (!read) return projectsViewBefore(principal, chatAttachments);
  // The count is the name map's, not the sheets: a project that does not fit in fact is passed over too.
  const shown = pickInOrder(read.items.map(panelProject), rooms, (p) => [bytesOf(p) + 1, host(p) + 2]);
  if (!shown.length && read.items.length) return cutFirst(panelProject(read.items[0]!));
  const gone = picked.filter((p) => !read.items.some((r) => r.id === p.id)).map((p) => p.id);
  const view = answer(shown, othersThan(new Set([...shown.map((p) => p.id), ...gone])));
  return fits(view) ? view : answer([], listed);
}

// TRANSITIONAL until the API layer serves include=blueprint_count and project_ids on every deployment:
// the panel as it was first built. Remove with namedPage's fallback.
async function projectsViewBefore(principal: Principal, chatAttachments: boolean): Promise<ProjectsView> {
  const page: ProjectPage = await api.listProjects(principal, PROJECTS_VIEW_PAGE, undefined, "blueprints");
  const listed = page.items.map(panelProject);
  const { projects, cut } = withinBytes(listed, PROJECTS_VIEW_BYTES);
  const more = page.next_cursor != null || projects.length < listed.length;
  const notice = noticeOf(page);
  const step = nextStep(page.items, !more && !cut, notice, chatAttachments);
  return {
    panel: { projects, count: projects.length },
    forModel: {
      projects,
      count: projects.length,
      ...(more ? { more_projects: true } : {}),
      ...(cut ? { blueprints_cut: cut } : {}),
      ...(notice ? { notice } : {}),
      ...(step ? { next_step: step } : {}),
    },
  };
}
