import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { api, resolveProject } from "../api.ts";
import { looseOutput } from "../loose.ts";
import { READONLY, text } from "../tool-kit.ts";
import type { ToolContext } from "./context.ts";
import { BLUEPRINT_ID_PARAM, PROJECT_ID_PARAM, RESULT_LINK } from "./descriptions.ts";

// The in-app chat's edit_drawing / undo_edit / get_geometry, over the API layer's MCP
// routes, which run the app's own features/edit code. Names and arguments follow the chat's.

const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;

export const EDIT_DRAWING_DESCRIPTION =
  "Change ONE blueprint the way a user does in the Kamai viewer; ops run in order, in one write. Use this when the user " +
  "asks to add, delete, retype or rename elements on a sheet, or move them between folders. " +
  '{op:"create", type, geom, name?, folder?}: type point | line | area (plain Count / Line / Area) or a Kamai type ' +
  "(room, wall, toilet, single swing door... as vocabulary lists them), never wall surfaces, centerlines or opening " +
  "pieces; geom is GeoJSON (Point, LineString, Polygon) in metres from the sheet's top-left as shown, x right, y down " +
  '(call get_geometry first to place things relative to what is there). {op:"create_folder", name, parent?} ("$n" ' +
  'names the folder op n of this call made). {op:"delete", refs, with_contents?}. {op:"set", refs, type?, name?, ' +
  "color?, folder?, parent?}: folder is a folder id or a NAME, found or made. refs are element ids from " +
  "find_elements, count_elements (element_ids), list_elements or list_folders. folder_name: the new folder plain " +
  "objects of this call go into, named after the request. The answer's batch_id undoes the whole call with " +
  "undo_edit. There is no retry key: after a timeout or a lost answer, call undo_edit without batch_id to list " +
  "the sheet's recent edits before sending the same ops again, or they are made twice. " + RESULT_LINK;

export const UNDO_EDIT_DESCRIPTION =
  "Only when the user asks to undo or take back an edit_drawing call: reverses that one batch (deletes what it " +
  "created where unchanged since, restores what it deleted or changed). Rows changed since are left as they are and " +
  "listed in `kept`. Pass the batch_id edit_drawing answered. Without batch_id nothing is changed: it lists the " +
  "sheet's recent edits, newest first, so you can name one. The undo is a batch of its own: undoing it is a redo. " +
  "To delete objects the user wants gone, use edit_drawing's delete instead. " + RESULT_LINK;

export const GET_GEOMETRY_DESCRIPTION =
  "Where elements are on ONE blueprint, in edit_drawing's frame (metres from the sheet's top-left as shown, y down; " +
  "page fractions on a sheet without a scale): bbox, corners, centroid, size, and for an area its m². refs: element " +
  "ids (their outlines too); names: rooms or objects to find by name (at most 10); q: printed words to find. Use this to place or find things before edit_drawing.";

const coordinates = z.array(z.unknown());

const op = z.strictObject({
  op: z.enum(["create", "create_folder", "delete", "set"]),
  type: z.string().min(1).optional().describe("create, set: point | line | area, or a Kamai type."),
  geom: z
    .looseObject({ type: z.enum(["Point", "LineString", "Polygon"]), coordinates })
    .optional()
    .describe("create: GeoJSON in metres from the sheet's top-left as shown, y down."),
  name: z.string().max(512).optional(),
  color: z.array(z.number().int().min(0).max(255)).min(3).max(4).optional().describe("[r,g,b] or [r,g,b,a]."),
  folder: z.string().min(1).optional().describe('A folder id, "$n" for this call\'s folder op n, or (set) a folder name.'),
  parent: z.string().min(1).optional().describe('create_folder, set: a folder id, "$n" or a name.'),
  refs: z.array(z.string().min(1)).min(1).max(2000).optional().describe("delete, set: element ids on this blueprint."),
  with_contents: z.boolean().optional().describe("delete: a folder with its contents."),
});

const editInput = z.strictObject({
  blueprint_id: z.string().min(1).describe(BLUEPRINT_ID_PARAM),
  project_id: z.string().min(1).optional().describe(PROJECT_ID_PARAM),
  ops: z.array(op).min(1).max(600),
  folder_name: z.string().min(1).max(512).optional(),
  frame: z.enum(["m", "page"]).optional().describe("'m' (default with a scale) or 'page' (fractions of the page as shown)."),
});

const undoInput = z.strictObject({
  blueprint_id: z.string().min(1).describe(BLUEPRINT_ID_PARAM),
  project_id: z.string().min(1).optional().describe(PROJECT_ID_PARAM),
  batch_id: z.string().min(1).max(80).optional().describe("From edit_drawing's answer. Omit to list the recent edits."),
});

const geometryInput = z.strictObject({
  blueprint_id: z.string().min(1).describe(BLUEPRINT_ID_PARAM),
  project_id: z.string().min(1).optional().describe(PROJECT_ID_PARAM),
  refs: z.array(z.string().min(1)).max(200).optional(),
  names: z.array(z.string().min(1).max(200)).max(10).optional(),
  q: z.string().min(1).max(200).optional(),
});

const ref = z.object({ ref: z.string() });

const editOutput = z.object({
  applied: z.boolean(),
  batch_id: z.string().nullish(),
  blueprint_id: z.string(),
  created: z.array(ref).optional(),
  deleted: z.array(ref).optional(),
  changed: z.array(ref).optional(),
  unknown: z.array(z.string()).optional(),
  app_url: z.string().nullish(),
});

const undoOutput = z.object({
  blueprint_id: z.string(),
  applied: z.boolean().optional(),
  batch_id: z.string().nullish(),
  undoes: z.string().optional(),
  status: z.string().optional(),
  removed_refs: z.array(z.string()).optional(),
  restored_refs: z.array(z.string()).optional(),
  kept: z.array(z.unknown()).optional(),
  batches: z.array(z.unknown()).optional(),
  app_url: z.string().nullish(),
});

const geometryOutput = z.object({
  blueprint_id: z.string(),
  frame: z.string(),
  features: z.array(z.unknown()),
  missing: z.array(z.string()),
});

export function registerEditDrawingTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "edit_drawing",
    {
      title: "Edit a drawing",
      description: EDIT_DRAWING_DESCRIPTION,
      inputSchema: editInput,
      outputSchema: looseOutput(editOutput),
      annotations: DESTRUCTIVE,
    },
    async ({ blueprint_id, project_id, ops, folder_name, frame }) => {
      try {
        const projectId = await resolveProject(ctx.principal, blueprint_id, project_id);
        return text(await api.editFeatures(ctx.principal, projectId, blueprint_id, { ops, folder_name, frame }));
      } catch (err) {
        ctx.fail(err, "edit_drawing");
      }
    },
  );

  server.registerTool(
    "undo_edit",
    {
      title: "Undo a drawing edit",
      description: UNDO_EDIT_DESCRIPTION,
      inputSchema: undoInput,
      outputSchema: looseOutput(undoOutput),
      annotations: DESTRUCTIVE,
    },
    async ({ blueprint_id, project_id, batch_id }) => {
      try {
        const projectId = await resolveProject(ctx.principal, blueprint_id, project_id);
        if (batch_id === undefined) {
          return text(await api.listFeatureBatches(ctx.principal, projectId, blueprint_id));
        }
        return text(await api.undoFeatures(ctx.principal, projectId, blueprint_id, { batch_id }));
      } catch (err) {
        ctx.fail(err, "undo_edit");
      }
    },
  );

  server.registerTool(
    "get_geometry",
    {
      title: "Where elements are",
      description: GET_GEOMETRY_DESCRIPTION,
      inputSchema: geometryInput,
      outputSchema: looseOutput(geometryOutput),
      annotations: READONLY,
    },
    async ({ blueprint_id, project_id, refs, names, q }) => {
      try {
        const projectId = await resolveProject(ctx.principal, blueprint_id, project_id);
        return text(await api.getEditGeometry(ctx.principal, projectId, blueprint_id, { refs, names, q }));
      } catch (err) {
        ctx.fail(err, "get_geometry");
      }
    },
  );
}
