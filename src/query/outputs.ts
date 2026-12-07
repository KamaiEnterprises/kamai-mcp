import { z } from "zod";

// What the query tools ADVERTISE as their output. Every tool passes these through
// looseOutput(), so unknown fields are allowed at every depth, and row fields are
// optional because compact() moves a field every row shares into `rows_common` /
// `groups_common`. The decoders in contract.ts are the strict half.

const idMap = z.record(z.string(), z.array(z.string())).describe("{blueprint_id: [local ids]}");
const blueprints = z.array(
  z.object({
    blueprint_id: z.string(),
    name: z.string().nullish(),
    units: z.string().nullish(),
    has_scale: z.boolean().nullish(),
  }),
);
const excluded = z.array(z.object({ blueprint_id: z.string(), name: z.string().nullish(), reason: z.string() }));
const excludedCounts = z
  .record(z.string(), z.number())
  .describe("Every reason's full count of excluded blueprints; `excluded` lists up to 25 per reason.");
const notes = z.array(z.string()).describe("Caveats about this exact result. Read them before answering.");
const roomScope = z
  .object({
    rule_version: z.string(),
    narrowed: z.boolean(),
    reason: z.string().nullish(),
    blueprint_ids: z.array(z.string()).nullish(),
    left_out: z.array(z.string()).optional(),
    kind: z.string().nullish().describe("rooms | walls: what was narrowed; null when nothing was"),
  })
  .describe("Which sheets a project-wide room or wall query read. When narrowed, say so in one sentence.");
const countScope = roomScope
  .extend({
    kind: z.string().nullish().describe("rooms | walls | openings | fixtures: what was narrowed; null when nothing was"),
    family: z.string().nullish().describe("doors | windows | openings | fixtures: what a door, window or fixture query counted"),
    left_out_sheets: z
      .record(z.string(), z.array(z.string()))
      .nullish()
      .describe("The blueprints left out, by reason: doors and windows (mep_redraw, other_redraw, ...); rooms (<class>_redraw, superseded)"),
    left_out_types: z
      .array(z.object({ type: z.string(), sheets: z.array(z.string()) }))
      .nullish()
      .describe("A narrowed door, window or fixture query: the sheets left out, by kind of sheet, in order"),
    kept_for_level: z
      .array(z.object({ sheet: z.string(), level: z.string().nullish(), levels: z.array(z.string()).nullish(), discipline: z.string().nullish() }))
      .nullish()
      .describe("A fixture query: another discipline's plans kept because no architectural plan draws their levels"),
    redraw_skip: z.string().nullish().describe("Rooms: why sheets that redraw a counted level were not left out (filtered_query)"),
    notes: z
      .array(z.object({ key: z.string(), params: z.record(z.string(), z.array(z.string())).optional(), text: z.record(z.string(), z.string()).optional() }))
      .optional(),
  })
  .describe("Which sheets a project-wide room, wall, door, window or fixture query read. When narrowed, say so in one sentence.");
const selection = z
  .string()
  .nullable()
  .describe("Pass to render_table as from_result, or (rooms) to calculate_wall_surface_area.");

export const countElementsOutput = z.object({
  project_id: z.string(),
  project_name: z.string().nullish(),
  handing_convention: z.enum(["us", "din"]).nullish(),
  blueprints: blueprints.optional(),
  group_by: z.array(z.string()).optional(),
  groups: z.array(
    z.object({
      blueprint_name: z.string().nullish(),
      count: z.number().optional(),
      area: z.string().nullish(),
      perimeter: z.string().nullish(),
      length: z.string().nullish(),
      width_min: z.string().nullish(),
      width_max: z.string().nullish(),
      area_note: z.string().nullish(),
      units_conflict: z.string().nullish(),
      unmeasured_count: z.number().nullish(),
      element_count: z.number().optional(),
      element_ids: idMap.nullish(),
      element_ids_truncated: z.boolean().nullish(),
      text_ids: idMap.nullish().describe("Words only: word ids. Not element ids: no editing tool takes them."),
      text_ids_truncated: z.boolean().nullish(),
    }),
  ),
  groups_common: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("Fields every group shares, stated once instead of on each group."),
  groups_total: z.number().optional(),
  groups_truncated: z.boolean().optional(),
  total: z
    .object({
      count: z.number(),
      area: z.string().nullish(),
      area_note: z.string().nullish(),
      count_is_partial: z.boolean().optional(),
      area_is_partial: z.boolean().nullish(),
      units_conflict: z.string().nullish(),
      sum_note: z
        .string()
        .nullish()
        .describe("Set when the total is not the plain sum of the groups, and why."),
      not_added: z
        .object({ count: z.number(), length: z.string().nullish(), classes: z.array(z.string()) })
        .nullish()
        .describe("Listed in a group but not added to the total: wall surfaces whose walls the total already holds."),
    })
    .optional(),
  excluded: excluded.optional(),
  excluded_counts: excludedCounts.optional(),
  total_is_partial: z.boolean().optional(),
  notes,
  room_scope: countScope.optional(),
  selection: selection.optional(),
  truncated: z.boolean().optional(),
});

export const findElementsOutput = z.object({
  project_id: z.string(),
  project_name: z.string().nullish(),
  handing_convention: z.enum(["us", "din"]).nullish(),
  blueprints: blueprints.optional(),
  rows: z.array(
    z.object({
      ref: z.string().optional(),
      id: z.string().optional(),
      blueprint_id: z.string().optional(),
      kind: z.string().nullish(),
      class: z.string().nullish(),
      sub_class: z.string().nullish(),
      name: z.string().nullish(),
      tag: z.string().nullish(),
      handing: z.string().nullish(),
      handing_din: z.string().nullish(),
      folder: z.string().nullish(),
      folder_path: z.string().nullish(),
      blueprint_discipline: z.string().nullish(),
      is_user_drawn: z.boolean().nullish(),
      counted_only: z.boolean().nullish(),
      needs_scale: z.boolean().nullish(),
      area: z.string().nullish(),
      perimeter: z.string().nullish(),
      length: z.string().nullish(),
      width: z.string().nullish(),
    }),
  ),
  rows_common: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("Fields every row shares, stated once instead of on each row."),
  total: z.number().optional(),
  returned: z.number().optional(),
  offset: z.number().optional(),
  next_offset: z.number().nullish(),
  excluded: excluded.optional(),
  excluded_counts: excludedCounts.optional(),
  total_is_partial: z.boolean().optional(),
  notes,
  room_scope: countScope.optional(),
  selection: selection.optional(),
  truncated: z.boolean().optional(),
});

// Data-integrity phase 1 (KAMAI_INTEGRITY_TOOLS on): what a converted sheet's rows add.
// Declared only with the flag on, so with it off find_elements advertises what it did.
export const findElementsOutputIntegrity = findElementsOutput.extend({
  rows: z.array(
    findElementsOutput.shape.rows.element.extend({
      // The wall's texture group folder; a wall surface's is its wall's, derived on every read.
      wall_group: z.string().nullish(),
      read_only: z
        .boolean()
        .nullish()
        .describe("True on a row Kamai derives from another element (a wall-surface piece follows its door or window). No tool edits it."),
      opening_ref: z
        .string()
        .nullish()
        .describe("On a read_only piece: the ref of the door or window it follows."),
      type_source: z
        .string()
        .nullish()
        .describe("On a door or window: detector (read off the drawing), user (set by a person) or assumed (type not known; wall-surface figures treat it as a window)."),
    }),
  ),
});

// KAMAI_INTEGRITY_TOOLS on: each group carries its wall group.
export const countElementsOutputIntegrity = countElementsOutput.extend({
  groups: z.array(countElementsOutput.shape.groups.element.extend({ wall_group: z.string().nullish() })),
});

export const wallSurfaceOutput = z.object({
  project_id: z.string(),
  project_name: z.string().nullish(),
  method: z.string().nullish(),
  defaults: z.object({ room: z.string().nullish(), door: z.string().nullish(), window: z.string().nullish() }).nullish(),
  stated_heights: z.array(z.record(z.string(), z.unknown())).nullish(),
  rooms: z.array(
    z.object({
      ref: z.string().optional(),
      id: z.string().optional(),
      blueprint_id: z.string().optional(),
      blueprint_name: z.string().nullish(),
      name: z.string().nullish(),
      basis: z.string().nullish(),
      net_wall_area: z.string().nullish(),
      gross_wall_area: z.string().nullish(),
      opening_area: z.string().nullish(),
      wall_run: z.string().nullish(),
      perimeter: z.string().nullish(),
      coverage_ratio: z.number().nullish(),
      perimeter_net_wall_area: z.string().nullish(),
      room_height: z.string().nullish(),
      room_height_source: z.string().nullish(),
      defaulted_heights: z.array(z.string()).nullish(),
      openings_left_undeducted_count: z.number().nullish(),
      missing_opening_width_count: z.number().nullish(),
      assumed_window_count: z.number().nullish(),
      error: z.string().nullish(),
      note: z.string().nullish(),
      element_ids: idMap.optional(),
      element_count: z.number().optional(),
      element_ids_truncated: z.boolean().optional(),
      opening_ids: idMap.nullish(),
      opening_count: z.number().nullish(),
      opening_ids_truncated: z.boolean().nullish(),
    }),
  ),
  unknown_room_refs: z.array(z.string()).optional(),
  skipped_non_rooms: z.number().optional(),
  total: z
    .object({
      net_wall_area: z.string().nullish(),
      rooms_measured: z.number().optional(),
      rooms_failed: z.number().optional(),
      units_conflict: z.string().nullish(),
    })
    .optional(),
  notes,
  room_scope: roomScope.optional(),
  selection: selection.optional(),
  truncated: z.boolean().optional(),
});

// KAMAI_INTEGRITY_TOOLS on: each wall-faces room's figures split by wall group.
export const wallSurfaceOutputIntegrity = wallSurfaceOutput.extend({
  rooms: z.array(
    wallSurfaceOutput.shape.rooms.element.extend({
      wall_groups: z
        .array(
          z.object({
            wall_group: z.string().nullish(),
            net_wall_area: z.string().nullish(),
            gross_wall_area: z.string().nullish(),
            opening_area: z.string().nullish(),
            wall_run: z.string().nullish(),
            face_count: z.number().nullish(),
          }),
        )
        .nullish(),
      wall_groups_note: z.string().nullish(),
    }),
  ),
});

const scaleInfo = z.object({ label: z.string().nullish(), type: z.string().nullish(), units: z.string().nullish() });

export const setScaleOutput = z.object({
  blueprint_id: z.string(),
  name: z.string().nullish(),
  previous: scaleInfo.nullable().describe("The scale before this call; null when there was none."),
  scale: scaleInfo,
  stored_heights_reinterpreted: z
    .number()
    .describe("Opening heights stored in drawing units that now read differently. Restate them with set_opening_height."),
  needs_scale: z.boolean(),
  scale_unconfirmed: z.boolean(),
});

export const setRotationOutput = z.object({
  blueprint_id: z.string(),
  name: z.string().nullish(),
  previous: z.number().nullish().describe("The rotation before this call."),
  rotation: z.number(),
  auto_rotation: z
    .number()
    .nullish()
    .describe("How far Kamai turned the page upright at upload, clockwise; null when not known."),
});

const cell = z.union([z.string(), z.number(), z.null()]);

export const setScaleOutputIntegrity = setScaleOutput.extend({
  stored_heights_reinterpreted: z
    .number()
    .describe(
      "Opening heights still stored on pieces in drawing units, which now read differently. Heights on doors and windows are in metres and are not counted here. Restate the counted ones with set_opening_height.",
    ),
});

export const renderTableOutput = z.object({
  project_id: z.string(),
  project_name: z.string().nullish(),
  title: z.string(),
  built_by: z.enum(["kamai", "model"]),
  source: z.string().optional(),
  language: z.string().optional(),
  blueprints: z.array(z.object({ blueprint_id: z.string(), name: z.string().nullish() })),
  columns: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      type: z.string().nullish(),
      unit: z.string().nullish(),
      align: z.string().nullish(),
    }),
  ),
  rows: z.array(
    z.object({
      index: z.number().optional(),
      cells: z.record(z.string(), cell),
      kind: z.string().optional(),
      element_count: z.number(),
      element_ids: idMap.optional(),
      element_ids_truncated: z.boolean().optional(),
      from: z.object({ s: z.number(), group: z.record(z.string(), z.string().nullable()).optional() }).optional(),
      key: z.record(z.string(), z.string().nullable()).nullish(),
    }),
  ),
  selection: z.string().optional(),
  selections: z.array(z.string()).optional(),
  notes: z.array(z.string()),
  problems: z.array(z.object({ row: z.number(), reason: z.string() })),
  truncated: z.boolean().optional(),
});

export const rowElementsOutput = z.object({
  element_ids: idMap,
  element_count: z.number(),
  element_ids_truncated: z.boolean(),
  problem: z.string().optional(),
});

export const elementOutlinesOutput = z.object({
  blueprint_id: z.string(),
  grid: z.number(),
  features: z.array(z.record(z.string(), z.unknown())),
  missing: z.array(z.string()),
  omitted: z.array(z.string()).optional(),
});

const sheetBox = z.array(z.number()).describe("[x0, y0, x1, y1] in fractions (0..1) of the page");

export const sheetTextOutput = z.object({
  status: z.string().describe("ok | empty | not_read | unavailable"),
  total: z.number().nullish(),
  next_cursor: z.string().nullish(),
  rooms: z.record(z.string(), z.string()).nullish().describe("{room_id: room name}"),
  words: z.array(
    z.object({
      text: z.string(),
      bbox: sheetBox,
      source: z.string(),
      room_id: z.string().nullish(),
    }),
  ),
  note: z.string().nullish(),
  oversized: z.boolean().optional().describe("The page is larger than a host delivers; ask again with a smaller limit."),
  notes: notes.optional(),
});

export const printedTablesOutput = z.object({
  status: z.string(),
  sheets: z
    .array(z.object({ blueprint_id: z.string(), state: z.string().describe("ok | empty | not_extracted | unavailable | not_analysed"), note: z.string().nullish() }))
    .nullish(),
  tables: z
    .array(
      z.object({
        id: z.string(),
        blueprint_id: z.string().nullish(),
        title: z.string().nullish(),
        lossy: z.boolean().nullish(),
        complete: z.boolean().nullish(),
        coverage: z.object({ cells_present: z.number().nullish(), cells_total: z.number().nullish() }).nullish(),
        n_rows: z.number().nullish(),
        n_cols: z.number().nullish(),
      }),
    )
    .nullish(),
  table: z
    .object({
      id: z.string(),
      title: z.string().nullish(),
      header: z.array(z.unknown()).nullish(),
      rows: z.array(z.unknown()).nullish(),
      markdown: z.string().nullish(),
      lossy: z.boolean().nullish(),
    })
    .nullish(),
  next_cursor: z.string().nullish(),
  note: z.string().nullish(),
  oversized: z.boolean().optional().describe("The page is larger than a host delivers; ask again with a smaller limit."),
  notes: notes.optional(),
});
