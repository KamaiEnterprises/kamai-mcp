import { z } from "zod";

import { API_BASE_URL } from "./config.ts";
import { sheetAppUrl } from "./sheet-links.ts";
import type { Principal } from "./auth.ts";
import {
  aggregateResultSchema,
  aggregateResultSchemaIntegrity,
  geometrySelectResultSchema,
  inventoryResultSchema,
  printedTablesResultSchema,
  resolveResultSchema,
  rotationResultSchema,
  scaleResultSchema,
  selectResultSchema,
  selectResultSchemaIntegrity,
  sheetTextResultSchema,
  tableResultSchema,
  vocabularySchema,
  wallSurfaceResultSchema,
  wallSurfaceResultSchemaIntegrity,
  type AggregateResult,
  type GeometrySelectResult,
  type HeightStatement,
  type InventoryResult,
  type PrintedTablesResult,
  type ResolveResult,
  type RotationResult,
  type ScaleResult,
  type SelectResult,
  type SheetTextResult,
  type TableResult,
  type Vocabulary,
  type WallSurfaceResult,
} from "./query/contract.ts";

// The API layer's response models are the contract, and these mirror them field for
// field. Types are inferred from the schemas rather than declared alongside them: a
// hand-written twin is exactly how ingest_blueprint_from_chat's file_id drifted from
// ChatGPTFileRef and failed the app scan.
//
// Every optional field there is nullish() here. Today the API serialises those as
// null; nullish() also tolerates the key being dropped if that ever changes. Fields
// carrying a default are always present and stay required.

const blueprintState = z.enum(["ready", "processing", "failed"]);
const units = z.object({ area: z.string(), length: z.string() });

// Clockwise degrees, 0/90/180/270; absent on an older API layer. `rotation` is how the
// user wants the sheet shown (display only: geometry and the image stay as stored);
// `auto_rotation` is how far Kamai turned the page upright at upload, already in the image.
const sheetTurn = {
  rotation: z.number().nullish(),
  auto_rotation: z.number().nullish(),
};

export const rgbaSchema = z.object({
  r: z.number(),
  g: z.number(),
  b: z.number(),
  a: z.number(),
});

// Every key null (levels empty) on a sheet nobody classified: "not classified", never a guess.
export const sheetIdentitySchema = z.object({
  sheet_number: z.string().nullish(),
  title: z.string().nullish(),
  discipline: z.string().nullish(),
  sheet_type: z.number().nullish(),
  sheet_type_label: z.string().nullish(),
  levels: z.array(z.string()).nullish(),
});

export const blueprintSummarySchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  ready: z.boolean(),
  // Only on sheets of a pick-pages upload: light = viewable but not analysed until the user picks it.
  analysis: z.enum(["light", "queued", "running", "full", "failed"]).nullish(),
  identity: sheetIdentitySchema.nullish(),
  // The page of this sheet in the Kamai web app (the API layer builds it).
  app_url: z.string().nullish(),
});

export const projectSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  last_modified: z.number().nullish(),
  handing_convention: z.enum(["us", "din"]).nullish(),
  // Only populated when the request asks for include=blueprints.
  blueprints: z.array(blueprintSummarySchema).nullish(),
  // The page of this result in the Kamai web app (the API layer builds it).
  app_url: z.string().nullish(),
  reference_ids: z.record(z.string(), z.string()).nullish(),
});

// is_demo is read off the page, never advertised: projectSummarySchema is in tools/list output schemas.
const listedProjectSchema = projectSummarySchema.extend({ is_demo: z.boolean().nullish(), blueprint_count: z.number().int().nullish() });

export const projectPageSchema = z.object({
  items: z.array(listedProjectSchema),
  next_cursor: z.string().nullish(),
});

// The project's newest upload (the API layer builds it): its upload_id cancels every page of it.
export const latestUploadSchema = z.object({
  upload_id: z.string().nullish(),
  filename: z.string().nullish(),
  created_at: z.string().nullish(),
  status: z.string().nullish(),
  pages: z.number(),
  open_pages: z.number(),
});
export type LatestUpload = z.infer<typeof latestUploadSchema>;

export const jobSummarySchema = z.object({
  id: z.string(),
  blueprint_id: z.string(),
  status: z.string(),
  state: z.string().nullish(),
  filename: z.string(),
  progress: z.number(),
  error_message: z.string().nullish(),
  error_code: z.string().nullish(),
  // The upload this page job belongs to (finalize_blueprint_upload's upload_id); null before the job tree.
  upload_id: z.string().nullish(),
  // When the job was created: tells two uploads of the same file apart.
  created_at: z.string().nullish(),
  // 0-based page of the uploaded file, and how far Kamai turned it upright.
  page_index: z.number().nullish(),
  auto_rotation: z.number().nullish(),
  project_id: z.string().nullish(),
  // The page of this result in the Kamai web app (the API layer builds it).
  app_url: z.string().nullish(),
  reference_ids: z.record(z.string(), z.string()).nullish(),
});

export const projectDetailSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  handing_convention: z.enum(["us", "din"]).nullish(),
  blueprints: z.array(blueprintSummarySchema),
  jobs: z.array(jobSummarySchema),
});

export const geometryFeatureSchema = z.object({
  i: z.number(),
  // Blueprint-local id. Pass this to update_elements / move_elements. Nullish so a
  // page assembled before the field existed still validates.
  id: z.string().nullish(),
  cls: z.string(),
  name: z.string(),
  // The feature's parent group in the drawing's hierarchy — how the user organises the
  // sheet ("Group 1", "Apartment 5"); null for anything outside the tree. The API layer
  // already sent it; this mirror is what never declared it.
  //
  // Nothing is stripped by declaring it — callApi casts the response with `as T` and never
  // parses it, so the field was reaching view_blueprint's widget all along. What changes is
  // the DECLARED outputSchema: a plain z.object() converts to JSON Schema with
  // "additionalProperties": false, so a client that validates structuredContent against the
  // advertised schema was rejecting every real geometry page. Declaring it is the fix.
  folder: z.string().nullish(),
  color: rgbaSchema,
  rings: z.array(z.array(z.number())).nullish(),
  lines: z.array(z.array(z.number())).nullish(),
  pts: z.array(z.number()).nullish(),
  area: z.number().nullish(),
  len: z.number().nullish(),
});

export const geometryPageSchema = z.object({
  blueprint_id: z.string(),
  name: z.string().nullish(),
  project_id: z.string(),
  project_name: z.string(),
  state: blueprintState,
  grid: z.number(),
  image: z.object({ url: z.string(), w: z.number(), h: z.number() }).nullish(),
  features: z.array(geometryFeatureSchema),
  total: z.number(),
  truncated: z.boolean(),
  next_cursor: z.string().nullish(),
  scale_label: z.string().nullish(),
  needs_scale: z.boolean(),
  scale_unconfirmed: z.boolean(),
  // The scale was never read from the drawing: Kamai assumed it. Absent on an older answer.
  scale_assumed: z.boolean().nullish(),
  units,
  // Features matching the cls / folder / name filter over the whole sheet; null without a filter.
  matched: z.number().nullish(),
  // With include=classes: drawable features per class over the whole sheet, first-seen order.
  classes: z.array(z.object({ cls: z.string(), count: z.number() })).nullish(),
  ...sheetTurn,
});

export const uploadTicketSchema = z.object({
  file_uuid: z.string(),
  project_id: z.string(),
  project_name: z.string().nullish(),
  signed_url: z.string(),
  method: z.string(),
  expires_in: z.number(),
  required_headers: z.record(z.string(), z.string()),
});

export const uploadResultSchema = z.object({
  job_id: z.string().nullish(),
  upload_id: z.string().nullish(),
  blueprint_id: z.string().nullish(),
  project_id: z.string(),
  project_name: z.string().nullish(),
  filename: z.string().nullish(),
  status: z.string().nullish(),
  // The page of this result in the Kamai web app (the API layer builds it).
  app_url: z.string().nullish(),
  reference_ids: z.record(z.string(), z.string()).nullish(),
});

export const oneDriveFilesSchema = z.object({
  files: z.array(z.object({
    item_id: z.string(),
    name: z.string(),
    folder: z.string().nullish(),
    size: z.number(),
    modified: z.string().nullish(),
  })),
});
export type OneDriveFiles = z.infer<typeof oneDriveFilesSchema>;

export const oneDriveUploadSchema = uploadResultSchema.extend({ already_uploaded: z.boolean().nullish() });
export type OneDriveUpload = z.infer<typeof oneDriveUploadSchema>;

export const blueprintLocationSchema = z.object({
  project_id: z.string(),
  project_name: z.string(),
  blueprint_id: z.string(),
  name: z.string().nullish(),
});

export const takeoffRowSchema = z.object({
  group: z.string(),
  cls: z.string(),
  count: z.number(),
  area: z.number(),
  len: z.number(),
  color: rgbaSchema,
});

export const takeoffPageSchema = z.object({
  blueprint_id: z.string(),
  name: z.string().nullish(),
  project_id: z.string(),
  project_name: z.string(),
  state: blueprintState,
  rows: z.array(takeoffRowSchema),
  totals: z.object({ count: z.number(), area: z.number(), len: z.number() }),
  shapes: z.number(),
  scale_label: z.string().nullish(),
  needs_scale: z.boolean(),
  scale_unconfirmed: z.boolean(),
  // The scale was never read from the drawing: Kamai assumed it. Absent on an older answer.
  scale_assumed: z.boolean().nullish(),
  units,
});

export const blueprintDetailSchema = z.object({
  blueprint_id: z.string(),
  name: z.string().nullish(),
  project_id: z.string(),
  project_name: z.string(),
  state: blueprintState,
  progress: z.number(),
  failed: z.boolean(),
  error_message: z.string().nullish(),
  error_code: z.string().nullish(),
  identity: sheetIdentitySchema.nullish(),
  ...sheetTurn,
  app_url: z.string().nullish(),
});

export const legendFolderSchema = z.object({
  id: z.string(),
  name: z.string(),
  parent_id: z.string().nullish(),
  is_root: z.boolean(),
  color: rgbaSchema.nullish(),
  position: z.number(),
});

export const legendPageSchema = z.object({
  blueprint_id: z.string(),
  project_id: z.string(),
  project_name: z.string(),
  folders: z.array(legendFolderSchema),
  count: z.number(),
});

export const featurePatchResultSchema = z.object({
  applied: z.boolean(),
  changed: z.number(),
  ids: z.array(z.string()),
  fields: z.array(z.string()),
  project_id: z.string().nullish(),
  blueprint_id: z.string().nullish(),
  // The page of this result in the Kamai web app (the API layer builds it).
  app_url: z.string().nullish(),
  reference_ids: z.record(z.string(), z.string()).nullish(),
});

/** What one opening piece reports back after a tag/height write.
 *
 * Read back AFTER the write rather than echoed from the request: `height_units`
 * and `height_m` are the same stored length in the two units, so a caller that
 * sent metres can check the conversion the sheet's scale performed, and a
 * tag-only write still learns the height already on the row. Both are nullish
 * because a piece that has never been given a height has neither. */
export const openingPieceAttributesSchema = z.object({
  id: z.string(),
  tag: z.string().nullish(),
  height_units: z.number().nullish(),
  height_m: z.number().nullish(),
  feature_class: z.string(),
});

/** One wall-surface piece of a door or window on a converted sheet (data-integrity
 * phase 1): which room it faces, which side of the wall, and its length in metres. */
export const openingPieceSchema = z.object({
  id: z.string(),
  room_id: z.string().nullish(),
  side: z.number().nullish(),
  length_m: z.number().nullish(),
});

/** What the same PATCH answers on a converted sheet, where the door or window (class
 * `opening`) holds type, height and sill and its pieces follow it. `id` is the id as passed;
 * a piece's id is resolved to its opening (`resolved_from`). Every added field is nullish, so
 * the answer for an unconverted sheet's piece still validates. Advertised only with
 * KAMAI_INTEGRITY_TOOLS on: off, set_opening_height's output is what it was. */
export const openingAttributesSchema = openingPieceAttributesSchema.extend({
  opening_id: z.string().nullish(),
  resolved_from: z.string().nullish(),
  type: z.string().nullish(),
  type_source: z.string().nullish(),
  sill_m: z.number().nullish(),
  // The opening's width across the wall, in metres: its cut length times the sheet's scale.
  // Null with no cut or no scale. Read back after a width write, so the caller sees what
  // the sheet now holds rather than what it asked for.
  width_m: z.number().nullish(),
  pieces: z.array(openingPieceSchema).nullish(),
  revision: z.string().nullish(),
});

export const openingPiecesWrittenSchema = z.object({
  applied: z.boolean(),
  changed: z.number(),
  fields: z.array(z.string()),
  written: z.array(openingPieceAttributesSchema),
  refused: z.array(z.object({ id: z.string(), code: z.string(), detail: z.string() })),
  project_id: z.string().nullish(),
  blueprint_id: z.string().nullish(),
  // The page of this result in the Kamai web app (the API layer builds it).
  app_url: z.string().nullish(),
  reference_ids: z.record(z.string(), z.string()).nullish(),
});

export const folderCreatedSchema = z.object({
  applied: z.boolean(),
  id: z.string().nullish(),
  name: z.string(),
  folder_id: z.string().nullish(),
  parent_id: z.string().nullish(),
  project_id: z.string().nullish(),
  blueprint_id: z.string().nullish(),
  // The page of this result in the Kamai web app (the API layer builds it).
  app_url: z.string().nullish(),
  reference_ids: z.record(z.string(), z.string()).nullish(),
});

export const featureMovedSchema = z.object({
  applied: z.boolean(),
  moved: z.number(),
  parent_id: z.string(),
  ids: z.array(z.string()),
  unknown: z.array(z.string()),
  refused: z.array(z.object({ id: z.string(), reason: z.string() })),
  project_id: z.string().nullish(),
  blueprint_id: z.string().nullish(),
  // The page of this result in the Kamai web app (the API layer builds it).
  app_url: z.string().nullish(),
  reference_ids: z.record(z.string(), z.string()).nullish(),
});

/** A row a legend write turned away. `derived` (data-integrity phase 1) is a row the
 * server derives from another element: `source_id` names that element where there is one
 * (a piece's door or window), and `detail` is the sentence this server adds for the model. */
export const refusedRowSchema = z.object({
  id: z.string(),
  reason: z.string(),
  source_id: z.string().nullish(),
  detail: z.string().nullish(),
});

// The two legend writes as advertised with KAMAI_INTEGRITY_TOOLS on. Off, they are the
// schemas above, unchanged.
export const featurePatchResultIntegritySchema = featurePatchResultSchema.extend({
  refused: z.array(refusedRowSchema).nullish(),
});
export const featureMovedIntegritySchema = featureMovedSchema.extend({
  refused: z.array(refusedRowSchema),
});

export const sheetViewSchema = z.looseObject({
  blueprint_id: z.string(),
  status: z.enum(["ok", "too_small", "too_large", "ambiguous"]),
  whole_page: z.boolean(),
  box: z.array(z.number()).length(4).nullish(),
  dpi: z.number().nullish(),
  px: z.array(z.number()).length(2).nullish(),
  mime_type: z.literal("image/png").optional(),
  bytes: z.number().optional(),
  image_base64: z.string().optional(),
  detail: z.string().nullish(),
});

export type SheetView = z.infer<typeof sheetViewSchema>;

export const planExportSchema = z.object({
  blueprint_id: z.string(),
  name: z.string().nullish(),
  project_id: z.string(),
  project_name: z.string().nullish(),
  url: z.string(),
  file_name: z.string(),
  format: z.string(),
  expires_in: z.number(),
  bytes: z.number(),
  elements: z.number(),
  legend: z.array(z.object({ label: z.string(), count: z.number(), color: rgbaSchema })),
  unmatched_highlight: z.array(z.string()),
  missing_ids: z.array(z.string()),
  markups: z.number().optional(),
  // The page of this result in the Kamai web app (the API layer builds it).
  app_url: z.string().nullish(),
  reference_ids: z.record(z.string(), z.string()).nullish(),
});

export type Rgba = z.infer<typeof rgbaSchema>;
export type BlueprintSummary = z.infer<typeof blueprintSummarySchema>;
export type ProjectSummary = z.infer<typeof projectSummarySchema>;
export type ProjectPage = z.infer<typeof projectPageSchema>;
export type JobSummary = z.infer<typeof jobSummarySchema>;
export type ProjectDetail = z.infer<typeof projectDetailSchema>;
export type GeometryFeature = z.infer<typeof geometryFeatureSchema>;
export type GeometryPage = z.infer<typeof geometryPageSchema>;
export type UploadTicket = z.infer<typeof uploadTicketSchema>;
export type UploadResult = z.infer<typeof uploadResultSchema>;
export type BlueprintLocation = z.infer<typeof blueprintLocationSchema>;
export type TakeoffRow = z.infer<typeof takeoffRowSchema>;
export type TakeoffPage = z.infer<typeof takeoffPageSchema>;
export type BlueprintDetail = z.infer<typeof blueprintDetailSchema>;
export type LegendFolder = z.infer<typeof legendFolderSchema>;
export type LegendPage = z.infer<typeof legendPageSchema>;
export type FeaturePatchResult = z.infer<typeof featurePatchResultSchema>;
export type FolderCreated = z.infer<typeof folderCreatedSchema>;
export type FeatureMoved = z.infer<typeof featureMovedSchema>;
export type OpeningPieceAttributes = z.infer<typeof openingPieceAttributesSchema>;
export type OpeningAttributes = z.infer<typeof openingAttributesSchema>;
export type OpeningPiecesWritten = z.infer<typeof openingPiecesWrittenSchema>;
export type PlanExport = z.infer<typeof planExportSchema>;

const pagePoint = z.array(z.number()).length(2);

export const markupSchema = z.looseObject({
  id: z.string(),
  kind: z.enum(["cloud", "highlight", "note"]),
  blueprint_id: z.string(),
  box: z.array(z.number()).nullish(),
  points: z.array(pagePoint).optional(),
  pointer: pagePoint.optional(),
  text: z.string().nullish(),
  delta: z.number().optional(),
  room: z.string().nullish(),
  element: z.string().nullish(),
  version: z.number(),
  can_edit: z.boolean(),
  deleted: z.boolean().optional(),
});

export const markupListSchema = z.looseObject({
  blueprint_id: z.string(),
  name: z.string().nullish(),
  markups: z.array(markupSchema),
});

export const markupChangeSchema = z.looseObject({
  status: z.enum(["created", "unchanged", "updated", "deleted", "conflict"]),
  markup: markupSchema,
  app_url: z.string().nullish(),
});

// A quote holds the selection on the server; the run takes only its token.
export const reprocessQuoteSchema = z.looseObject({
  project_id: z.string(),
  would_accept: z.array(z.string()),
  would_reject: z.array(z.looseObject({ blueprint_id: z.string(), code: z.string(), reason: z.string().nullish() })),
  would_charge: z.number(),
  pages_left: z.number().nullish(),
  confirm_token: z.string().nullish(),
  expires_at: z.string().nullish(),
  selection: z.looseObject({
    blueprint_ids: z.array(z.string()),
    treat_as_plan: z.record(z.string(), z.boolean()).nullish(),
    pages_charged: z.number(),
  }).nullish(),

  // Added by kamai-mcp from the project read, for the run's name check.
  project_name: z.string().nullish(),
  sheet_names: z.array(z.string()).nullish(),
});
export type ReprocessQuote = z.infer<typeof reprocessQuoteSchema>;

export const reprocessRunSchema = z.looseObject({
  job_id: z.string(),
  project_id: z.string(),
  accepted: z.array(z.string()),
  rejected: z.array(z.looseObject({ blueprint_id: z.string(), code: z.string() })),
  charged: z.number(),
  pages_left: z.number().nullish(),
  app_url: z.string().nullish(),
});
export type ReprocessRun = z.infer<typeof reprocessRunSchema>;

export const markupClipSchema = z.looseObject({
  blueprint_id: z.string(),
  name: z.string().nullish(),
  url: z.string(),
  file_name: z.string(),
  bytes: z.number(),
  expires_in: z.number(),
  page: z.string(),
  markups: z.number(),
  key_plan: z.boolean().nullish(),
});

export type MarkupList = z.infer<typeof markupListSchema>;
export type MarkupChange = z.infer<typeof markupChangeSchema>;
export type MarkupClip = z.infer<typeof markupClipSchema>;

export const tableExportSchema = z.object({
  format: z.string(),
  url: z.string(),
  file_name: z.string(),
  bytes: z.number(),
  expires_in: z.number(),
  badges: z.number().nullish(),
  project_id: z.string().nullish(),
  blueprint_id: z.string().nullish(),
  // The page of this result in the Kamai web app (the API layer builds it).
  app_url: z.string().nullish(),
  reference_ids: z.record(z.string(), z.string()).nullish(),
});

/** What `export` returns: a table export, or a plan export with its legend and what matched nothing. */
export const exportResultSchema = tableExportSchema.extend({
  name: z.string().nullish(),
  project_name: z.string().nullish(),
  elements: z.number().optional(),
  legend: planExportSchema.shape.legend.optional(),
  unmatched_highlight: z.array(z.string()).optional(),
  missing_ids: z.array(z.string()).optional(),
});

/** What the `export` tool advertises: a file (url, expires_in) or, for `csv`, the table itself as text with no
 * link (csv, rows, columns). One object, since an MCP outputSchema must be an object. */
export const exportOutputSchema = exportResultSchema.extend({
  url: z.string().optional(),
  expires_in: z.number().optional(),
  csv: z.string().optional(),
  rows: z.number().optional(),
  columns: z.number().optional(),
});

export type TableExport = z.infer<typeof tableExportSchema>;

/** The PATCH body of setOpeningAttributes. `sill`, `width_m` and `type` only with
 * KAMAI_INTEGRITY_TOOLS. `width_m` is metres: the opening is resized about its centre. */
export interface OpeningAttributesBody {
  tag?: "door" | "window";
  height?: HeightStatement;
  sill?: HeightStatement;
  width_m?: number;
  type?: string;
}

export interface TableExportBody {
  format: "xlsx" | "pdf" | "png";
  include_plan?: boolean;
  blueprint_id?: string;
  saved_table_id?: string;
  selection?: string;
  name?: string;
  language?: string;
  table?: {
    name?: string;
    title?: string | null;
    columns: Array<{ key: string; label: string; type?: string | null }>;
    rows: Array<{
      id?: string;
      index?: number;
      cells: Record<string, string | number | boolean | null>;
      element_ids?: string[] | Record<string, string[]>;
    }>;
  };
}

const looseBlueprintSummarySchema = z
  .object({
    id: z.string(),
    name: z.string().nullish().catch(null),
    ready: z.boolean().catch(false),
    analysis: z.enum(["light", "queued", "running", "full", "failed"]).nullish().catch(null),
    app_url: z.string().nullish().catch(null),
  })
  .passthrough();

const looseProjectSummarySchema = z
  .object({
    id: z.string(),
    name: z.string().nullish().catch(null),
    description: z.string().nullish().catch(null),
    last_modified: z.number().nullish().catch(null),
    handing_convention: z.enum(["us", "din"]).nullish().catch(null),
    is_demo: z.boolean().nullish().catch(null),
    blueprint_count: z.number().int().nonnegative().nullish().catch(null),
    blueprints: z.unknown().optional(),
  })
  .passthrough();

const looseProjectPageSchema = z
  .object({
    items: z.unknown(),
    next_cursor: z.string().nullish().catch(null),
    name_key: z.string().nullish().catch(null),
  })
  .passthrough();

function recordCandidates(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== "object") return [];
  return Object.entries(value as Record<string, unknown>).map(([id, item]) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const record = item as Record<string, unknown>;
    return typeof record.id === "string" ? record : { ...record, id };
  });
}

function parseBlueprintSummaries(value: unknown, projectId: string): BlueprintSummary[] | null {
  if (value == null) return null;
  return recordCandidates(value).flatMap((candidate) => {
    const parsed = looseBlueprintSummarySchema.safeParse(candidate);
    if (!parsed.success) return [];
    return [{ id: parsed.data.id, name: parsed.data.name, ready: parsed.data.ready, analysis: parsed.data.analysis, app_url: sheetAppUrl(parsed.data.app_url, projectId, parsed.data.id) }];
  });
}

const isStringMap = (value: unknown): value is Record<string, string> =>
  !!value && typeof value === "object" && !Array.isArray(value) && Object.values(value).every((v) => typeof v === "string");

export type NamedProjectPage = ProjectPage & { name_key?: string };

export function parseProjectPage(value: unknown): NamedProjectPage {
  const page = looseProjectPageSchema.parse(value);
  const items = recordCandidates(page.items).flatMap((candidate) => {
    const parsed = looseProjectSummarySchema.safeParse(candidate);
    if (!parsed.success) return [];
    return [
      {
        id: parsed.data.id,
        name: parsed.data.name ?? "Untitled project",
        description: parsed.data.description ?? "",
        last_modified: parsed.data.last_modified,
        ...(parsed.data.handing_convention ? { handing_convention: parsed.data.handing_convention } : {}),
        ...(typeof parsed.data.is_demo === "boolean" ? { is_demo: parsed.data.is_demo } : {}),
        ...(typeof parsed.data.blueprint_count === "number" ? { blueprint_count: parsed.data.blueprint_count } : {}),
        app_url: typeof parsed.data.app_url === "string" ? parsed.data.app_url : undefined,
        reference_ids: isStringMap(parsed.data.reference_ids) ? parsed.data.reference_ids : undefined,
        blueprints: parseBlueprintSummaries(parsed.data.blueprints, parsed.data.id),
      },
    ];
  });
  return { items, next_cursor: page.next_cursor, ...(typeof page.name_key === "string" ? { name_key: page.name_key } : {}) };
}

// Every route this client calls, spelled once. Each `api.*` call builds its path from
// here, and scripts/check-routes.ts asserts every entry against a live API's
// /openapi.json: a fetch-mocked tool test passes against a route that does not exist.
// Placeholders use the API layer's own parameter names.
export type HttpMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

export const API_ROUTES = {
  me: { method: "GET", template: "/v1/me" },
  listProjects: { method: "GET", template: "/v1/projects" },
  createProject: { method: "POST", template: "/v1/projects" },
  getProject: { method: "GET", template: "/v1/projects/{project_id}" },
  updateProject: { method: "PATCH", template: "/v1/projects/{project_id}" },
  listJobs: { method: "GET", template: "/v1/projects/{project_id}/jobs" },
  latestUpload: { method: "GET", template: "/v1/projects/{project_id}/uploads/latest" },
  getJob: { method: "GET", template: "/v1/projects/{project_id}/jobs/{job_id}" },
  cancelJob: { method: "POST", template: "/v1/projects/{project_id}/jobs/{job_id}/cancel" },
  getBlueprint: { method: "GET", template: "/v1/projects/{project_id}/blueprints/{blueprint_id}" },
  getGeometry: { method: "GET", template: "/v1/projects/{project_id}/blueprints/{blueprint_id}/geometry" },
  getTakeoff: { method: "GET", template: "/v1/projects/{project_id}/blueprints/{blueprint_id}/takeoff" },
  exportPlan: { method: "POST", template: "/v1/projects/{project_id}/blueprints/{blueprint_id}/export" },
  sheetView: { method: "POST", template: "/v1/projects/{project_id}/blueprints/{blueprint_id}/view" },
  exportTable: { method: "POST", template: "/v1/projects/{project_id}/export" },
  listFolders: { method: "GET", template: "/v1/projects/{project_id}/blueprints/{blueprint_id}/folders" },
  createFolder: { method: "POST", template: "/v1/projects/{project_id}/blueprints/{blueprint_id}/folders" },
  patchFeatures: { method: "POST", template: "/v1/projects/{project_id}/blueprints/{blueprint_id}/features" },
  moveFeatures: { method: "POST", template: "/v1/projects/{project_id}/blueprints/{blueprint_id}/move" },
  setOpeningAttributes: { method: "PATCH", template: "/v1/blueprints/{blueprint_id}/features/{feature_id}" },
  setOpeningPieces: { method: "POST", template: "/v1/projects/{project_id}/blueprints/{blueprint_id}/opening-pieces" },
  locateBlueprint: { method: "GET", template: "/v1/blueprints/{blueprint_id}" },
  postViewCommand: { method: "POST", template: "/v1/view-commands" },
  createUpload: { method: "POST", template: "/v1/uploads" },
  completeUpload: { method: "POST", template: "/v1/uploads/{file_uuid}/complete" },
  importChatAttachment: { method: "POST", template: "/v1/imports/chat-attachment" },
  // A POST with the words in the body: an address is written to the API's request log, and the words are file names.
  findOneDriveFiles: { method: "POST", template: "/v1/onedrive/search" },
  importFromOneDrive: { method: "POST", template: "/v1/onedrive/imports" },
  getVocabulary: { method: "GET", template: "/v1/vocabulary" },
  querySelect: { method: "POST", template: "/v1/projects/{project_id}/query/select" },
  queryAggregate: { method: "POST", template: "/v1/projects/{project_id}/query/aggregate" },
  queryWallSurface: { method: "POST", template: "/v1/projects/{project_id}/query/wall-surface-area" },
  queryTable: { method: "POST", template: "/v1/projects/{project_id}/query/table" },
  queryResolve: { method: "POST", template: "/v1/projects/{project_id}/query/resolve" },
  getInventory: { method: "GET", template: "/v1/projects/{project_id}/inventory" },
  setScale: { method: "PUT", template: "/v1/projects/{project_id}/blueprints/{blueprint_id}/scale" },
  setRotation: { method: "PUT", template: "/v1/projects/{project_id}/blueprints/{blueprint_id}/rotation" },
  getSheetText: { method: "GET", template: "/v1/projects/{project_id}/blueprints/{blueprint_id}/words" },
  queryPrintedTables: { method: "POST", template: "/v1/projects/{project_id}/query/printed-tables" },
  geometrySelect: {
    method: "POST",
    template: "/v1/projects/{project_id}/blueprints/{blueprint_id}/geometry/select",
  },
  listMarkups: { method: "GET", template: "/v1/projects/{project_id}/blueprints/{blueprint_id}/markups" },
  createMarkup: { method: "POST", template: "/v1/projects/{project_id}/blueprints/{blueprint_id}/markups" },
  updateMarkup: { method: "PATCH", template: "/v1/projects/{project_id}/blueprints/{blueprint_id}/markups/{markup_id}" },
  deleteMarkup: { method: "DELETE", template: "/v1/projects/{project_id}/blueprints/{blueprint_id}/markups/{markup_id}" },
  clipMarkups: { method: "POST", template: "/v1/projects/{project_id}/blueprints/{blueprint_id}/markups/clip" },
  quoteReprocess: { method: "POST", template: "/v1/projects/{project_id}/reprocess/quote" },
  runReprocess: { method: "POST", template: "/v1/projects/{project_id}/reprocess" },
  confirmReprocess: { method: "POST", template: "/v1/projects/{project_id}/reprocess/confirm" },
  editFeatures: { method: "POST", template: "/v1/projects/{project_id}/blueprints/{blueprint_id}/features/edit" },
  undoFeatures: { method: "POST", template: "/v1/projects/{project_id}/blueprints/{blueprint_id}/features/undo" },
  listFeatureBatches: { method: "GET", template: "/v1/projects/{project_id}/blueprints/{blueprint_id}/features/batches" },
  getEditGeometry: { method: "GET", template: "/v1/projects/{project_id}/blueprints/{blueprint_id}/edit-geometry" },
} as const satisfies Record<string, { method: HttpMethod; template: string }>;

export type RouteName = keyof typeof API_ROUTES;

/** A route's path with its placeholders filled, each value URL-encoded. A missing value is
 * a bug in this file, not a caller mistake, so it throws rather than sending `{id}`. */
export function routePath(route: RouteName, params: Record<string, string> = {}): string {
  return API_ROUTES[route].template.replace(/\{([a-z_]+)\}/g, (_, name: string) => {
    const value = params[name];
    if (value === undefined) throw new Error(`routePath(${route}): missing ${name}`);
    return encodeURIComponent(value);
  });
}

const REQUOTE = (why: string) =>
  `${why} Nothing ran and nothing was charged. A new quote_reprocess shows what would run now, and running it needs the user's yes to that new quote.`;

// Prose the model may see. Keyed off the frozen `code` vocabulary, never off the
// upstream detail string, which can carry internal hostnames and paths. The one
// exception is `invalid_request` on the query routes, whose detail is the backend's own
// fix message (see errors.ts).
//
// forbidden and not_found say the same thing: telling "exists but not yours" apart from
// "does not exist" is an oracle over other accounts' ids.
const NOTHING_WITH_THAT_ID =
  "Kamai has nothing with that id in this account. view_projects, list_blueprints and list_jobs list the ids it has.";

// An admin blocked the account. The API layer sends `forbidden` with refusal_code account_disabled;
// bare `forbidden` must keep NOTHING_WITH_THAT_ID (no oracle), so only that member picks this sentence.
export const ACCOUNT_DISABLED_TEXT =
  "This Kamai account is disabled, so nothing in it can be changed. Kamai support (support@kamai.io) can re-enable it; until then a repeat of this call is refused the same way.";

// Not in the plan remedies below: the sentence that says a repeat of a refusal that cannot
// change until a person acts is refused the same way.
const DO_NOT_RETRY_PLAN =
  "A repeat of this call is refused the same way until the user has changed the plan in Kamai.";

const DO_NOT_RETRY_PAST_DUE =
  "A repeat of this call is refused the same way until the renewal payment is paid.";

const DO_NOT_RETRY_FILE =
  "A repeat upload of this file is refused the same way until the user has changed the plan in Kamai.";

// The account has no usable OneDrive grant (`state`: not_connected or reconnect), and the two refusals of
// an upload from OneDrive that are about that one file.
const ONEDRIVE_ROUTES: ReadonlySet<RouteName> = new Set(["findOneDriveFiles", "importFromOneDrive"]);
const ONEDRIVE_CONNECTED_WHERE =
  "It is connected in the Kamai sign-in window, which opens when Kamai is connected to this app again. " +
  "A PDF can also be picked by the user in the upload panel, which view_upload opens.";
export const ONEDRIVE_NOT_CONNECTED_TEXT = `OneDrive is not connected to this Kamai account. ${ONEDRIVE_CONNECTED_WHERE}`;
export const ONEDRIVE_RECONNECT_TEXT =
  `The OneDrive connection of this Kamai account has ended, so Kamai cannot read files from it. ${ONEDRIVE_CONNECTED_WHERE}`;
const ONEDRIVE_IMPORT_IN_PROGRESS = "onedrive_import_in_progress";
export const ONEDRIVE_IMPORT_BUSY =
  "This file is being uploaded to Kamai right now. list_jobs shows the upload once it has started; a repeat of the call in a minute returns it.";
export const ONEDRIVE_NOT_FOUND =
  "Kamai found no such file in this OneDrive, or no such project in this account. find_onedrive_pdf lists the PDFs it can read; view_projects lists the projects.";

export const MESSAGES: Record<string, string> = {
  unauthenticated: "You are not signed in to Kamai.",
  // Not "your session expired": this fires for ANY downstream 401, including an audience
  // misconfiguration, where reconnecting never helps.
  invalid_token: "Kamai rejected the access token. If this persists, the connector may need to be reconnected.",
  forbidden: NOTHING_WITH_THAT_ID,
  not_found: NOTHING_WITH_THAT_ID,
  not_ready: "That blueprint is still being processed. list_jobs shows what is still processing; list_blueprints shows `ready`.",
  invalid_request: "That request was not valid.",
  upstream_unavailable: "Kamai is temporarily unavailable. A repeat of the call shortly may succeed.",
  upstream_timeout: "Kamai did not answer in time, so the request was stopped.",
  internal: "Something went wrong on the Kamai side.",
  // A 404 with no problem body is the framework's own "no such route": the API this server
  // talks to is older than the tool. Retrying cannot help within a conversation.
  route_missing:
    "This Kamai feature is not available on the server yet, so this could not be done. A repeat of the call in this conversation fails the same way.",
  needs_scale:
    "This blueprint has no usable scale, so nothing on it can be measured. The scale has to be set in Kamai first.",
  busy: "Kamai is still running this account's other queries. Once they finish, one repeat of the call may succeed.",
  no_open_view: "No Kamai panel is open in this chat. This works once Kamai is open here, which open_kamai does.",
  onedrive_not_connected: ONEDRIVE_NOT_CONNECTED_TEXT,
  subscription_pending: "This Kamai account has no active plan yet, so blueprints cannot be uploaded.",
  subscription_expired: "The Kamai subscription has expired, so blueprints cannot be uploaded.",
  payment_past_due: "The renewal payment of this Kamai account failed, so blueprints cannot be uploaded until it is paid.",
  quota_exceeded: "This Kamai account has used its whole plan allowance.",
  org_quota_exceeded: "This account has reached the limit its organization set.",
  plan_quota_exceeded: "This account has reached its plan's page allowance for this period.",
  entitlement_unavailable: "Kamai could not verify the plan just now. A repeat of the call shortly may succeed.",
  // Re-process refusals: nothing ran and nothing was charged on any of them.
  confirm_required: REQUOTE("Kamai runs a Re-process only with the confirm_token of a quote."),
  token_invalid: REQUOTE("That confirm_token is not one Kamai issued for this quote."),
  user_mismatch: REQUOTE("That confirm_token was issued to another Kamai account."),
  project_mismatch: REQUOTE("That confirm_token was issued for another project."),
  selection_changed: REQUOTE("The sheets sent differ from the ones in that quote."),
  quote_stale: REQUOTE("A sheet in that quote changed after it was quoted."),
  token_used: REQUOTE("That quote has already run once."),
  token_expired:
    "That quote expired: a quote holds for 10 minutes. Nothing ran and nothing was charged. A new quote_reprocess for " +
    "the same sheets gives a new confirm_token; when its sheets and pages are the same as the ones the user agreed to, that agreement covers it.",
  request_id_used: "This Re-process already ran under another quote. Nothing more ran and nothing more was charged.",
  request_in_progress:
    "This Re-process is still being started by an earlier call. One repeat of the same call in a few seconds gives its result and charges nothing more.",
  quote_rate_limited: "This account asked for too many Re-process quotes in the last minute, so no quote was made. A quote after a minute succeeds.",
  confirm_unavailable: "Kamai could not make the Re-process quote just now, and nothing was charged. One repeat of the call shortly may succeed.",
  token_store_unavailable: "Kamai could not make the Re-process quote just now, and nothing was charged. One repeat of the call shortly may succeed.",
};

const VIEW_COMMAND_BUSY = "Too many changes to the Kamai panel in the last minute. One repeat of the call after a moment may succeed.";

// One chat-attachment import per API instance; the next one is refused busy with this reason.
const CHAT_IMPORT_IN_PROGRESS = "chat_import_in_progress";
const CHAT_IMPORT_BUSY = "Another attachment is being imported right now. A repeat of the call in a few seconds may succeed.";

// A table pdf whose layout runs out of time is refused with this reason. Our text, never the API layer's detail.
const TABLE_LAYOUT_TIMEOUT = "table_layout_timeout";
const TABLE_LAYOUT_TIMEOUT_TEXT =
  "This table is too large for Kamai to lay out as a PDF in time, so no file was made. A repeat of the same pdf fails the same way; the table can be exported as xlsx instead (format: xlsx).";

const EXPORT_BUSY = "export_busy";
const exportBusyText = (retryAfter?: number) =>
  `Kamai's plan export is busy with other exports; it is free again ${
    retryAfter === undefined ? "in a few seconds" : `in about ${retryAfter} second${retryAfter === 1 ? "" : "s"}`
  }.`;
const retryAfterSeconds = (value: string | null): number | undefined =>
  value !== null && /^\s*\d+\s*$/.test(value) ? Math.min(300, Math.max(1, Number(value))) : undefined;

// The plan sentences above name the upload; the same refusal on any other route (wave 2
// enforce: listing, querying) must not tell the user an upload was refused.
const UPLOAD_ROUTES: ReadonlySet<RouteName> = new Set(["createUpload", "completeUpload", "importChatAttachment", "importFromOneDrive"]);
const PLAN_STATE: Record<string, string> = {
  subscription_pending: "This Kamai account has no active plan yet.",
  subscription_expired: "The Kamai subscription has expired.",
  payment_past_due:
    "The renewal payment of this Kamai account failed. New uploads, re-processing, chat and page analysis are closed until it is paid. " +
    "Viewing, editing and exporting projects stay open.",
};

// RFC 9457 extension members the API layer attaches to an entitlement refusal. Every one
// is optional: a refusal that arrives without them still produces the static sentence
// above rather than a half-built one.
const problemDetailsSchema = z.object({
  // A re-process or Analyse refusal carries `plan` as an object with the name in `.plan`.
  plan: z.preprocess(
    (v) => (typeof v === "string" ? v : typeof v === "object" && v !== null && "plan" in v && typeof v.plan === "string" ? v.plan : null),
    z.string().nullish(),
  ),
  quota_type: z.string().nullish(),
  limit: z.number().nullish(),
  current: z.number().nullish(),
  action_required: z.string().nullish(),
  checkout_url: z.string().nullish(),
  update_card_url: z.string().nullish(),
  // An upload refused at its entry names the file's pages against what is left.
  file_pages: z.number().nullish(),
  pages_left: z.number().nullish(),
  is_trial: z.boolean().nullish(),
  // Set by the API layer for a client whose store forbids selling (commerce: info_only):
  // what to tell the user instead of the plan remedies below. With refusal_code it rides on
  // every refusal, for either kind of client.
  remedy: z.string().nullish(),
  // A partner plan refusal names the file's pages and what the plan has left this period.
  pages: z.number().nullish(),
  left: z.number().nullish(),
  // Which meter refused, beside the frozen `code`.
  refusal_code: z.string().nullish(),
  // Why an account has no usable OneDrive grant (not_connected or reconnect).
  state: z.string().nullish(),
  used: z.number().nullish(),
  period_ends_on: z.string().nullish(),
  resets_at: z.string().nullish(),
  period_start: z.string().nullish(),
  confirm_url: z.string().nullish(),
  token_id: z.string().nullish(),
  remedy_kind: z.string().nullish(),
  // A refused Re-process names the pages it needs.
  requested: z.number().nullish(),
});

// KAMAI_INTEGRITY_TOOLS on only: why THIS element was refused, when the refusal is about the
// element rather than the request (data-integrity phase 1: wrong_class, legacy_sheet, derived,
// ...). A refusal carrying it is per element, so a fan-out over a selection does not stop at it.
// Off, nothing reads it: an ApiError carries develop's parse in code/detail/details.
const problemDetailsIntegritySchema = problemDetailsSchema.extend({
  reason: z.string().nullish(),
});

export type ProblemDetails = z.infer<typeof problemDetailsIntegritySchema>;

// The remedy, not the diagnosis, stated as a fact. A refusal without one costs the user a
// round trip: it reads as a Kamai fault rather than as something they can fix.
const REMEDY: Record<string, string> = {
  subscription_pending: `A plan can be chosen in Kamai, which the \`open_kamai\` tool opens. ${DO_NOT_RETRY_PLAN}`,
  subscription_expired: `The plan can be renewed in Kamai, which the \`open_kamai\` tool opens. ${DO_NOT_RETRY_PLAN}`,
  quota_exceeded: `The plan can be changed in Kamai, which the \`open_kamai\` tool opens. ${DO_NOT_RETRY_PLAN}`,
  org_quota_exceeded: `An administrator of the organization has to raise the limit. ${DO_NOT_RETRY_PLAN}`,
  payment_past_due:
    "The card can be updated in the Kamai app: app.kamai.io → Settings → Subscription → Update card. " +
    `The \`open_kamai\` tool opens Kamai. ${DO_NOT_RETRY_PAST_DUE}`,
};
// The allowance of the partner plan the user signs in under. No administrator and no Kamai plan raises it.
const PLAN_QUOTA_REMEDY = "The allowance comes back at the reset, or with a change of plan made with the provider.";
const DO_NOT_RETRY_PARTNER_PLAN =
  "A repeat of this call is refused the same way until the allowance resets or the plan has been changed with the provider.";
const PLAN_QUOTA_REMEDY_ALL_TIME = "The allowance comes back with a change of plan made with the provider.";
const DO_NOT_RETRY_PARTNER_PLAN_ALL_TIME =
  "A repeat of this call is refused the same way until the plan has been changed with the provider.";
// DO_NOT_RETRY_FILE's partner form: its "changed the plan in Kamai" is not a remedy for a partner plan.
const DO_NOT_RETRY_PARTNER_FILE =
  "A repeat upload of this file is refused the same way until the allowance resets or the plan has been changed with the provider.";
const DO_NOT_RETRY_PARTNER_FILE_ALL_TIME =
  "A repeat upload of this file is refused the same way until the plan has been changed with the provider.";
// The server's own check on a partner plan name (the API layer's partner plan list); anything else is left out, not shown.
const PARTNER_PLAN_NAME = /^[A-Za-z0-9_ -]{1,64}$/;

function planQuotaMessage(details: ProblemDetails, route?: RouteName): string {
  const plan = details.plan && details.plan !== "*" && PARTNER_PLAN_NAME.test(details.plan) ? details.plan : null;
  const left = details.left;
  const resets = !(details.period_start === "all_time" || (details.resets_at === null && details.period_ends_on === null));
  const period = resets ? " this period" : "";
  // Pages left that a smaller file could use: say so, and say nothing of waiting for the reset.
  if (route !== undefined && UPLOAD_ROUTES.has(route) && left != null && left > 0) {
    const named = plan ? `the ${plan} plan` : "the plan";
    const of = details.limit != null ? `${left} of its ${details.limit} pages` : `${left} pages`;
    const first = details.pages != null
      ? `This file has ${details.pages} pages, and ${named} has ${of} left${period}.`
      : `${named.charAt(0).toUpperCase()}${named.slice(1)} has ${of} left${period}.`;
    return [first, `A file of up to ${left} pages can still be uploaded.`, resets ? DO_NOT_RETRY_PARTNER_FILE : DO_NOT_RETRY_PARTNER_FILE_ALL_TIME].join(" ");
  }
  const base = plan
    ? `This account has reached the page allowance of its ${plan} plan${resets ? " for this period" : ""}.`
    : resets ? MESSAGES.plan_quota_exceeded! : "This account has reached its plan's page allowance.";
  const remedy = details.remedy && !UPSELL.test(details.remedy)
    ? details.remedy.slice(0, MAX_DETAIL)
    : resets ? PLAN_QUOTA_REMEDY : PLAN_QUOTA_REMEDY_ALL_TIME;
  return [base, remedy, resets ? DO_NOT_RETRY_PARTNER_PLAN : DO_NOT_RETRY_PARTNER_PLAN_ALL_TIME].join(" ");
}

const END_TRIAL_REMEDY =
  "Ending the trial now starts the paid plan and unlocks its full allowance (Kamai → Settings → Subscription → End trial now). " +
  `The \`open_kamai\` tool opens Kamai. ${DO_NOT_RETRY_PLAN}`;

const APP_ORIGIN = "https://app.kamai.io";

// The link goes into the model's context verbatim: only the Kamai app's own page at `path`, rebuilt from its parts.
// The raw prefix check refuses userinfo, a port and a percent-encoded host, which URL() would normalise away.
function safeAppUrl(raw: string | null | undefined, path: string): string | null {
  if (!raw || !raw.startsWith(`${APP_ORIGIN}/`)) return null;
  try {
    const url = new URL(raw);
    return url.origin === APP_ORIGIN && !url.username && !url.password && !url.port && url.pathname === path
      ? `${APP_ORIGIN}${path}`
      : null;
  } catch {
    return null;
  }
}

const pagesOf = (n: number): string => (n === 1 ? "1 page" : `${n} pages`);

// Each meter's sentence, our own words over the refusal's numbers; the API layer's `detail` stays unread.
const METER: Record<string, { usedUp: string; pool: (limit: number) => string; ends?: string; plural?: boolean }> = {
  trial_quota_exhausted: {
    usedUp: "This account's trial page quota",
    pool: (n) => `this account's ${n} trial ${n === 1 ? "page" : "pages"}`,
    ends: "The trial ends on",
  },
  subscription_quota_exhausted: {
    usedUp: "This account's monthly page quota",
    pool: (n) => `this account's ${n} monthly ${n === 1 ? "page" : "pages"}`,
    ends: "The current billing period ends on",
  },
  pack_quota_exhausted: { usedUp: "This account's page pack", pool: (n) => `the ${pagesOf(n)} of this account's page pack` },
  grant_quota_exhausted: {
    usedUp: "The pages granted to this account",
    pool: (n) => `the ${pagesOf(n)} granted to this account`,
    plural: true,
  },
  free_quota_exhausted: {
    usedUp: "This account's free pages",
    pool: (n) => `this account's ${n} free ${n === 1 ? "page" : "pages"}`,
    plural: true,
  },
  org_member_quota_exhausted: {
    usedUp: "The page limit this account's organization set for it",
    pool: (n) => `the ${pagesOf(n)} this account's organization allows it`,
  },
  // The problem does not say whether the account has a company, so neither does the sentence.
  org_company_quota_exhausted: {
    usedUp: "The company page limit that applies to this account",
    pool: (n) => `the ${pagesOf(n)} of the company limit that applies to this account`,
  },
  org_total_quota_exhausted: {
    usedUp: "The page limit of this account's organization",
    pool: (n) => `the ${pagesOf(n)} of this account's organization's limit`,
  },
};
const ORG_REFUSALS: ReadonlySet<string> = new Set([
  "org_member_quota_exhausted", "org_company_quota_exhausted", "org_total_quota_exhausted",
]);
// A call refused on the account's plan, quota or entitlement, and the meters that name such a refusal.
const PLAN_REFUSALS: ReadonlySet<string> = new Set([
  "subscription_pending", "subscription_expired", "payment_past_due", "quota_exceeded", "org_quota_exceeded", "plan_quota_exceeded",
]);
const NAMED_REFUSALS: ReadonlySet<string> = new Set([...Object.keys(METER), "partner_plan_quota_exhausted", "payment_past_due"]);

/** The meter of a plan, quota or entitlement refusal when Kamai knows it, else its code; undefined for any other error. */
export function planRefusalCode(err: unknown): string | undefined {
  if (!(err instanceof ApiError) || !PLAN_REFUSALS.has(err.code)) return undefined;
  const meter = err.details.refusal_code;
  return meter && NAMED_REFUSALS.has(meter) ? meter : err.code;
}
// Only these name a purchase; anything else, a missing kind included, is read as a client that may not sell.
const SELLING_REMEDIES: ReadonlySet<string> = new Set(["start_paid_plan", "upgrade"]);
const UPSELL = /paid plan|upgrade|app\.kamai\.io|\bbuy|checkout|get-started|subscription|https?:/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** A real calendar day: the shape, and a parse that gives the same y-m-d back (no 2026-02-30). */
const isDay = (value: string | null | undefined): value is string => {
  if (!value || !DAY.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === value;
};
const ASK_ORG_ADMIN = "An administrator of the organization can raise it.";
const DO_NOT_RETRY_ORG =
  "A repeat of this call is refused the same way until an organization admin has raised the limit.";
const DO_NOT_RETRY_ORG_FILE =
  "A repeat upload of this file is refused the same way until an organization admin has raised the limit.";
// The API layer's own account line, word for word.
const KAMAI_ACCOUNT_LINE = "You can manage your Kamai account at kamai.io.";
const DO_NOT_RETRY_ACCOUNT = "A repeat of this call is refused the same way until more pages are available on this account.";
const DO_NOT_RETRY_ACCOUNT_FILE = "A repeat upload of this file is refused the same way until more pages are available on this account.";

/** A page-quota refusal that names its meter; null for an older API layer or an unknown meter. */
function meterMessage(code: string, details: ProblemDetails, notUpload: boolean): string | null {
  if (code !== "quota_exceeded" && code !== "org_quota_exceeded") return null;
  const meter = details.refusal_code ? METER[details.refusal_code] : undefined;
  if (!meter || details.limit == null) return null;
  const limit = details.limit;
  const org = code === "org_quota_exceeded" || ORG_REFUSALS.has(details.refusal_code!);
  const file = !notUpload && details.file_pages != null;
  const left = details.pages_left;
  const parts = [
    !file
      ? `${meter.usedUp} ${meter.plural ? "are" : "is"} used up (${details.used != null ? `${details.used} of ${pagesOf(limit)}` : `limit: ${pagesOf(limit)}`}).`
      : left != null
        ? `This file has ${pagesOf(details.file_pages!)}, but only ${left} of ${meter.pool(limit)} ${left === 1 ? "is" : "are"} left.`
        : `This file has ${pagesOf(details.file_pages!)}, more than is left of ${meter.pool(limit)}.`,
  ];
  if (file && left != null && left > 0) parts.push(`A file of up to ${pagesOf(left)} can still be uploaded.`);

  const server = details.remedy?.trim().slice(0, MAX_DETAIL);
  const sells = !org && SELLING_REMEDIES.has(details.remedy_kind ?? "");
  if (org) {
    parts.push(server && !UPSELL.test(server) ? server : ASK_ORG_ADMIN, file ? DO_NOT_RETRY_ORG_FILE : DO_NOT_RETRY_ORG);
  } else if (sells) {
    parts.push(server || REMEDY.quota_exceeded!.replace(` ${DO_NOT_RETRY_PLAN}`, ""));
    if (details.refusal_code === "free_quota_exhausted" && !parts.some((p) => p.includes(KAMAI_ACCOUNT_LINE))) parts.push(KAMAI_ACCOUNT_LINE);
    parts.push(file ? DO_NOT_RETRY_FILE : DO_NOT_RETRY_PLAN);
  } else {
    // A store that forbids selling: what is used and when it resets, never where more can be bought.
    const ends = meter.ends && isDay(details.period_ends_on)
      ? `${meter.ends} ${details.period_ends_on}.`
      : server && !UPSELL.test(server) ? server : null;
    if (ends) parts.push(ends);
    parts.push(file ? DO_NOT_RETRY_ACCOUNT_FILE : DO_NOT_RETRY_ACCOUNT);
  }
  return parts.join(" ");
}

// A run can fail after its pages were charged (project_layout_unsupported): on it, no sentence says nothing was charged.
export const RUN_UNAVAILABLE =
  "Kamai could not confirm that the Re-process started. One repeat of the same call shortly gives its result; the same call is never charged twice.";
const RUN_UNAVAILABLE_CODES: ReadonlySet<string> = new Set(["confirm_unavailable", "token_store_unavailable", "upstream_unavailable", "upstream_timeout"]);
const QUOTA_CODES: ReadonlySet<string> = new Set(["quota_exceeded", "org_quota_exceeded", "plan_quota_exceeded"]);

// Re-process quota refusals carry numbers only; a remedy is the server's, never ours.
function reprocessMessage(code: string, details: ProblemDetails, route: RouteName): string | undefined {
  if (route === "runReprocess" && RUN_UNAVAILABLE_CODES.has(code)) return RUN_UNAVAILABLE;
  if (!QUOTA_CODES.has(code)) return undefined;
  const pages = (n: number) => `${n} page${n === 1 ? "" : "s"}`;
  const need = details.requested != null && details.pages_left != null
    ? `This Re-process needs ${pages(details.requested)} and ${pages(details.pages_left)} ${details.pages_left === 1 ? "is" : "are"} left.`
    : null;
  const metered = meterMessage(code, details, true);
  if (metered) return need ? `${metered} ${need}` : metered;
  const parts = [MESSAGES[code]!];
  if (need) parts.push(need);
  if (details.remedy) parts.push(details.remedy.slice(0, MAX_DETAIL));
  return parts.join(" ");
}

function messageFor(code: string, details: ProblemDetails, route?: RouteName, reason?: string, retryAfter?: number): string {
  if (code === "forbidden" && details.refusal_code === "account_disabled") return ACCOUNT_DISABLED_TEXT;
  if (route === "quoteReprocess" || route === "runReprocess") {
    const own = reprocessMessage(code, details, route);
    if (own) return own;
  }
  const notUpload = route !== undefined && !UPLOAD_ROUTES.has(route);
  if (code === "plan_quota_exceeded") return planQuotaMessage(details, route);
  const metered = meterMessage(code, details, notUpload);
  if (metered) return metered;
  if (code === "busy" && reason === CHAT_IMPORT_IN_PROGRESS) return CHAT_IMPORT_BUSY;
  if (code === "busy" && reason === ONEDRIVE_IMPORT_IN_PROGRESS) return ONEDRIVE_IMPORT_BUSY;
  if (code === "onedrive_not_connected") return details.state === "reconnect" ? ONEDRIVE_RECONNECT_TEXT : ONEDRIVE_NOT_CONNECTED_TEXT;
  if ((code === "not_found" || code === "forbidden") && route !== undefined && ONEDRIVE_ROUTES.has(route)) return ONEDRIVE_NOT_FOUND;
  if (code === "busy" && route === "postViewCommand") return VIEW_COMMAND_BUSY;
  if (route === "exportTable" && code === "invalid_request" && reason === TABLE_LAYOUT_TIMEOUT) return TABLE_LAYOUT_TIMEOUT_TEXT;
  if (route === "exportPlan" && code === "upstream_unavailable" && reason === EXPORT_BUSY) return exportBusyText(retryAfter);
  const base = (notUpload ? PLAN_STATE[code] : undefined) ?? MESSAGES[code] ?? MESSAGES.internal!;
  const parts = [base];

  const sized = !notUpload && details.file_pages != null && details.pages_left != null;
  if (code === "quota_exceeded" && sized && details.limit != null) {
    // A store that forbids selling (remedy set) is not told about a trial either.
    const unit = details.is_trial && !details.remedy ? "trial pages" : "pages";
    parts[0] = `This file has ${details.file_pages} pages, and this Kamai account has ${details.pages_left} of its ${details.limit} ${unit} left.`;
  } else if (code === "org_quota_exceeded" && sized) {
    parts[0] = `This file has ${details.file_pages} pages, and the organization's limit has ${details.pages_left} pages left for this account.`;
  } else if (code === "quota_exceeded" && details.limit != null) {
    const unit = details.quota_type ?? "uploads";
    const used = details.current ?? details.limit;
    parts[0] = details.plan
      ? `This Kamai account is on the ${details.plan} plan and has used ${used} of its ${details.limit} ${unit}.`
      : `This Kamai account has used ${used} of its ${details.limit} ${unit}.`;
  } else if (code === "org_quota_exceeded" && details.limit != null) {
    const used = details.current ?? details.limit;
    parts[0] = `This account has used ${used} of the ${details.limit} pages its organization allows.`;
  } else if (code === "subscription_expired" && details.plan && details.plan !== "expired") {
    parts[0] = notUpload
      ? `The Kamai ${details.plan} subscription has expired.`
      : `The Kamai ${details.plan} subscription has expired, so blueprints cannot be uploaded.`;
  }

  // The server's narrowing wins: an info_only client gets its remedy and never a plan link.
  const checkout = !details.remedy && code === "subscription_pending" ? safeAppUrl(details.checkout_url, "/get-started") : null;
  const updateCard = !details.remedy && code === "payment_past_due"
    ? safeAppUrl(details.update_card_url, "/settings/subscription")
    : null;
  const remedy = details.remedy
    ? details.remedy.slice(0, MAX_DETAIL)
    : checkout
      ? `A plan can be chosen at ${checkout} ; until then a project link opens the plan screen. ${DO_NOT_RETRY_PLAN}`
      : updateCard
        ? `The card can be updated at ${updateCard} (Settings → Subscription → Update card). ${DO_NOT_RETRY_PAST_DUE}`
        : code === "quota_exceeded" && details.is_trial
          ? END_TRIAL_REMEDY
          : REMEDY[code];
  if (sized && details.pages_left! > 0 && (code === "quota_exceeded" || code === "org_quota_exceeded")) {
    parts.push(`A file of up to ${details.pages_left} pages can still be uploaded.`);
  }
  if (remedy) parts.push(sized ? remedy.replace(DO_NOT_RETRY_PLAN, DO_NOT_RETRY_FILE) : remedy);
  return parts.join(" ");
}

export const NOTICE_HEADER = "kamai-notice";

/** The API layer's notice that callApi attached to a decoded result, for handlers that rebuild it. */
export const noticeOf = (result: unknown): string | undefined =>
  result && typeof result === "object" && typeof (result as { notice?: unknown }).notice === "string"
    ? (result as { notice: string }).notice
    : undefined;

// The longest backend fix message worth carrying. The validation handler caps its own
// detail at this length; the cap here is so a misbehaving server cannot flood the model.
const MAX_DETAIL = 600;

/** The same refusal read the data-integrity way (KAMAI_INTEGRITY_TOOLS on): a {code, message}
 * body, bare or wrapped by FastAPI as {detail: {...}}, and the per-element `reason`. */
export interface IntegrityProblem {
  code: string;
  detail?: string;
  details: ProblemDetails;
}

export class ApiError extends Error {
  /** The problem document's `detail`, trimmed. Never shown by default: see errors.ts for
   * the routes whose detail is a fix message written for the caller. */
  readonly detail?: string;
  /** Which route refused, so the message can depend on it. */
  readonly route?: RouteName;
  /** The integrity reading of this refusal. Read only by code behind KAMAI_INTEGRITY_TOOLS
   * (see integrityError); with the flag off every caller sees develop's parse above. */
  readonly integrity?: IntegrityProblem;

  constructor(
    readonly code: string,
    readonly status: number,
    readonly details: ProblemDetails = {},
    extra: { detail?: string; route?: RouteName; integrity?: IntegrityProblem; reason?: string; retryAfter?: number } = {},
  ) {
    super(messageFor(code, details, extra.route, extra.reason, extra.retryAfter));
    this.detail = extra.detail;
    this.route = extra.route;
    this.integrity = extra.integrity;
  }
}

/** The error as the integrity tools read it: develop's error when the refusal has nothing
 * more to say. Call only on a path that runs with KAMAI_INTEGRITY_TOOLS on. */
export function integrityError(err: ApiError): ApiError {
  const view = err.integrity;
  if (!view) return err;
  if (view.code === err.code && view.detail === err.detail && view.details.reason == null) return err;
  return new ApiError(view.code, err.status, view.details, {
    detail: view.detail, route: err.route, reason: view.details.reason ?? undefined,
  });
}

type CallOptions<T> = {
  params?: Record<string, string>;
  query?: Record<string, string | number | string[] | undefined>;
  body?: unknown;
  decode?: (value: unknown) => T;
  timeoutMs?: number;
  headers?: Record<string, string>;
};

// Between the API layer's MCP clip and plan export bound (~45 s + upload) and the MCP SDK client's 60 s: the API layer's 504/429 must reach the model first,
// and ours must still beat the client's own timeout.
export const CLIP_TIMEOUT_MS = 55_000;
export const CONFIRM_TIMEOUT_MS = 20_000;

const isTimeout = (err: unknown) => err instanceof Error && err.name === "TimeoutError";

async function callApi<T>(principal: Principal, route: RouteName, options: CallOptions<T> = {}): Promise<T> {
  if (!principal.token) throw new ApiError("invalid_token", 401, {}, { route });
  const url = new URL(API_BASE_URL + routePath(route, options.params));
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (Array.isArray(value)) for (const item of value) url.searchParams.append(key, item);
    else if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }

  const headers: Record<string, string> = {
    ...options.headers,
    authorization: `Bearer ${principal.token}`,
    accept: "application/json",
  };
  if (options.body !== undefined) headers["content-type"] = "application/json";

  let response: Response;
  try {
    response = await fetch(url, {
      method: API_ROUTES[route].method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.timeoutMs === undefined ? undefined : AbortSignal.timeout(options.timeoutMs),
    });
  } catch (err) {
    if (isTimeout(err)) throw new ApiError("upstream_timeout", 504, {}, { route });
    throw new ApiError("upstream_unavailable", 503, {}, { route });
  }

  if (!response.ok) {
    let code: string | null = null;
    let detail: string | undefined;
    let details: ProblemDetails = {};
    let reason: string | undefined;
    // The integrity reading (KAMAI_INTEGRITY_TOOLS), kept apart so develop's parse is untouched.
    let iCode: string | null = null;
    let iDetail: string | undefined;
    let iDetails: ProblemDetails = {};
    try {
      const body = (await response.json()) as { code?: unknown; detail?: unknown; message?: unknown; reason?: unknown; details?: unknown };
      if (typeof body.code === "string") code = body.code;
      if (typeof body.reason === "string") reason = body.reason;
      else if (body.details !== null && typeof body.details === "object" && "reason" in body.details && typeof body.details.reason === "string") {
        reason = body.details.reason;
      }
      if (typeof body.detail === "string" && body.detail.trim()) {
        detail = body.detail.trim().slice(0, MAX_DETAIL);
      }
      // Parsed leniently: an unparseable extension member must not turn a precise
      // refusal into a generic one.
      const parsed = problemDetailsSchema.safeParse(body);
      if (parsed.success) details = parsed.data;

      // A refusal written as {code, message} (data-integrity spec §5), bare or wrapped by
      // FastAPI as {detail: {code, message}}; older routes wrapped {error, message} the same
      // way. The code is read as the problem code, the message as its detail.
      iCode = code;
      iDetail = detail;
      const nested =
        body.detail !== null && typeof body.detail === "object" && !Array.isArray(body.detail)
          ? (body.detail as Record<string, unknown>)
          : undefined;
      const nestedCode = nested?.code ?? nested?.error;
      if (iCode === null && typeof nestedCode === "string" && nestedCode) iCode = nestedCode;
      const message = typeof body.message === "string" ? body.message : nested?.message;
      if (iDetail === undefined && typeof message === "string" && message.trim()) {
        iDetail = message.trim().slice(0, MAX_DETAIL);
      }
      const iParsed = problemDetailsIntegritySchema.safeParse(body);
      if (iParsed.success) iDetails = iParsed.data;
      if (nested && !iDetails.reason) {
        const inner = problemDetailsIntegritySchema.safeParse(nested);
        if (inner.success && inner.data.reason) iDetails = { ...iDetails, reason: inner.data.reason };
      }
    } catch {
      /* non-problem body: keep the generic code */
    }
    // Every refusal of the API layer's own carries a `code`. A 404 or 405 without one is
    // the framework saying the route itself is not there.
    if (code === null && (response.status === 404 || response.status === 405)) code = "route_missing";
    if (iCode === null && (response.status === 404 || response.status === 405)) iCode = "route_missing";
    const integrity: IntegrityProblem = { code: iCode ?? "internal", detail: iDetail, details: iDetails };
    const retryAfter = retryAfterSeconds(response.headers.get("retry-after"));
    throw new ApiError(code ?? "internal", response.status, details, { detail, route, integrity, reason, retryAfter });
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch (err) {
    if (isTimeout(err)) throw new ApiError("upstream_timeout", 504, {}, { route });
    throw err;
  }
  const decoded = options.decode ? options.decode(body) : (body as T);
  // The API layer's word for the user that belongs to no field of the result, e.g. why a
  // project comes back without its web-app link.
  const notice = response.headers.get(NOTICE_HEADER)?.trim().slice(0, MAX_DETAIL);
  return notice && decoded && typeof decoded === "object" && !Array.isArray(decoded)
    ? ({ ...decoded, notice } as T)
    : decoded;
}

/** Decode a query-route response against its contract schema. A response that does not
 * match is treated as a server fault rather than passed on half-understood: a refusal is
 * recoverable, a wrong number stated confidently is not. */
function decodeWith<S extends z.ZodType>(schema: S, route: RouteName) {
  return (value: unknown): z.infer<S> => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      // Paths and issue codes only, never values: a value is a customer's data. stderr,
      // because in local mode stdout is the MCP transport.
      console.error(
        JSON.stringify({
          severity: "WARNING",
          event_name: "api_contract_mismatch",
          event_data: {
            route,
            issues: parsed.error.issues.slice(0, 5).map((issue) => `${issue.path.join(".")}: ${issue.code}`),
          },
        }),
      );
      throw new ApiError("internal", 502, {}, { route });
    }
    return parsed.data;
  };
}

const bp = (projectId: string, blueprintId: string) => ({ project_id: projectId, blueprint_id: blueprintId });

const meSchema = z.object({
  uid: z.string(),
  email: z.string().nullish(),
  app_links: z.boolean().optional(),
  notice: z.string().nullish(),
});

export type Me = z.infer<typeof meSchema>;

export const api = {
  me: (p: Principal) => callApi<Me>(p, "me", { decode: (value) => meSchema.parse(value) }),
  // `include` is a comma-separated extras list; today the only value is "blueprints", which
  // embeds each project's blueprint summaries. The records already carry them, so asking for
  // them costs the API layer nothing — and NOT asking costs one extra request per project.
  listProjects: (p: Principal, limit = 50, cursor?: string, include?: string, projectIds?: readonly string[], name?: string) =>
    callApi<NamedProjectPage>(p, "listProjects", {
      query: { limit, cursor, include, project_ids: projectIds?.join(","), name },
      decode: parseProjectPage,
    }),

  getProject: (p: Principal, projectId: string) =>
    callApi<ProjectDetail>(p, "getProject", { params: { project_id: projectId } }),

  getBlueprint: (p: Principal, projectId: string, blueprintId: string) =>
    callApi<BlueprintDetail>(p, "getBlueprint", { params: bp(projectId, blueprintId) }),

  getGeometry: (
    p: Principal,
    projectId: string,
    blueprintId: string,
    limit = 400,
    cursor?: string,
    extra: { cls?: string; folder?: string; name?: string; include?: string } = {},
  ) =>
    callApi<GeometryPage>(p, "getGeometry", {
      params: bp(projectId, blueprintId),
      query: { limit, cursor, ...extra },
    }),

  getSheetView: (
    p: Principal,
    projectId: string,
    blueprintId: string,
    body: { refs?: string[]; box?: number[]; grid?: number } = {},
  ) =>
    callApi<SheetView>(p, "sheetView", {
      params: bp(projectId, blueprintId),
      body,
      decode: decodeWith(sheetViewSchema, "sheetView"),
      timeoutMs: CLIP_TIMEOUT_MS,
    }),

  getTakeoff: (p: Principal, projectId: string, blueprintId: string) =>
    callApi<TakeoffPage>(p, "getTakeoff", { params: bp(projectId, blueprintId) }),

  exportPlan: (
    p: Principal,
    projectId: string,
    blueprintId: string,
    body: { element_ids?: string[]; highlight?: string[]; legend?: boolean; include_markups?: boolean },
  ) =>
    callApi<PlanExport>(p, "exportPlan", {
      params: bp(projectId, blueprintId),
      body,
      decode: decodeWith(planExportSchema, "exportPlan"),
      timeoutMs: CLIP_TIMEOUT_MS,
    }),

  listMarkups: (p: Principal, projectId: string, blueprintId: string) =>
    callApi<MarkupList>(p, "listMarkups", {
      params: bp(projectId, blueprintId),
      decode: decodeWith(markupListSchema, "listMarkups"),
    }),

  createMarkup: (p: Principal, projectId: string, blueprintId: string, body: Record<string, unknown>) =>
    callApi<MarkupChange>(p, "createMarkup", {
      params: bp(projectId, blueprintId),
      body,
      decode: decodeWith(markupChangeSchema, "createMarkup"),
    }),

  updateMarkup: (p: Principal, projectId: string, blueprintId: string, markupId: string, body: Record<string, unknown>) =>
    callApi<MarkupChange>(p, "updateMarkup", {
      params: { ...bp(projectId, blueprintId), markup_id: markupId },
      body,
      decode: decodeWith(markupChangeSchema, "updateMarkup"),
    }),

  deleteMarkup: (p: Principal, projectId: string, blueprintId: string, markupId: string, version: number) =>
    callApi<MarkupChange>(p, "deleteMarkup", {
      params: { ...bp(projectId, blueprintId), markup_id: markupId },
      query: { version },
      decode: decodeWith(markupChangeSchema, "deleteMarkup"),
    }),

  quoteReprocess: (p: Principal, projectId: string, body: { blueprint_ids: string[]; treat_as_plan?: Record<string, boolean> }) =>
    callApi<ReprocessQuote>(p, "quoteReprocess", {
      params: { project_id: projectId },
      body,
      decode: decodeWith(reprocessQuoteSchema, "quoteReprocess"),
    }),

  runReprocess: (p: Principal, projectId: string, body: { confirm_token: string; request_id: string; blueprint_ids: string[]; pages_charged: number; free: string[] }) =>
    callApi<ReprocessRun>(p, "runReprocess", {
      params: { project_id: projectId },
      body,
      decode: decodeWith(reprocessRunSchema, "runReprocess"),
    }),
  confirmReprocess: (p: Principal, projectId: string, tokenId: string, serviceIdToken: string) =>
    callApi<Record<string, unknown>>(p, "confirmReprocess", {
      params: { project_id: projectId },
      body: { token_id: tokenId },
      headers: { "x-kamai-service-auth": `Bearer ${serviceIdToken}` },
      timeoutMs: CONFIRM_TIMEOUT_MS,
    }),

  clipMarkups: (p: Principal, projectId: string, blueprintId: string, body: Record<string, unknown>) =>
    callApi<MarkupClip>(p, "clipMarkups", {
      params: bp(projectId, blueprintId),
      body,
      decode: decodeWith(markupClipSchema, "clipMarkups"),
      timeoutMs: CLIP_TIMEOUT_MS,
    }),

  exportTable: (p: Principal, projectId: string, body: TableExportBody) =>
    callApi<TableExport>(p, "exportTable", {
      params: { project_id: projectId },
      body,
      decode: decodeWith(tableExportSchema, "exportTable"),
    }),

  createProject: (p: Principal, name: string, description: string) =>
    callApi<ProjectSummary>(p, "createProject", { body: { name, description } }),

  updateProject: (
    p: Principal,
    projectId: string,
    patch: { name?: string; description?: string; handing_convention?: "us" | "din" | null },
  ) =>
    callApi<ProjectSummary>(p, "updateProject", { params: { project_id: projectId }, body: patch }),

  listJobs: (p: Principal, projectId: string, page: { limit?: number; offset?: number } = {}) =>
    callApi<JobSummary[]>(p, "listJobs", { params: { project_id: projectId }, query: { ...page } }),

  latestUpload: (p: Principal, projectId: string) =>
    callApi<LatestUpload>(p, "latestUpload", { params: { project_id: projectId } }),

  getJob: (p: Principal, projectId: string, jobId: string) =>
    callApi<JobSummary>(p, "getJob", { params: { project_id: projectId, job_id: jobId } }),

  cancelJob: (p: Principal, projectId: string, jobId: string) =>
    callApi<JobSummary>(p, "cancelJob", { params: { project_id: projectId, job_id: jobId } }),

  createUpload: (
    p: Principal,
    body: { filename?: string; project_id?: string; mime_type?: string },
  ) => callApi<UploadTicket>(p, "createUpload", { body }),

  completeUpload: (p: Principal, fileUuid: string) =>
    callApi<UploadResult>(p, "completeUpload", { params: { file_uuid: fileUuid } }),

  listFolders: (p: Principal, projectId: string, blueprintId: string) =>
    callApi<LegendPage>(p, "listFolders", { params: bp(projectId, blueprintId) }),

  patchFeatures: (
    p: Principal,
    projectId: string,
    blueprintId: string,
    body: { ids: string[]; name?: string; color?: Rgba; dry_run?: boolean },
  ) => callApi<FeaturePatchResult>(p, "patchFeatures", { params: bp(projectId, blueprintId), body }),

  /** The app chat's features/edit, undo and geometry, as the API layer's MCP routes run them. */
  editFeatures: (
    p: Principal,
    projectId: string,
    blueprintId: string,
    body: { ops: unknown[]; folder_name?: string; frame?: string },
  ) => callApi<Record<string, unknown>>(p, "editFeatures", { params: bp(projectId, blueprintId), body }),

  undoFeatures: (p: Principal, projectId: string, blueprintId: string, body: { batch_id: string }) =>
    callApi<Record<string, unknown>>(p, "undoFeatures", { params: bp(projectId, blueprintId), body }),

  listFeatureBatches: (p: Principal, projectId: string, blueprintId: string) =>
    callApi<Record<string, unknown>>(p, "listFeatureBatches", { params: bp(projectId, blueprintId) }),

  getEditGeometry: (
    p: Principal,
    projectId: string,
    blueprintId: string,
    query: { refs?: string[]; names?: string[]; q?: string },
  ) => callApi<Record<string, unknown>>(p, "getEditGeometry", { params: bp(projectId, blueprintId), query }),

  /** Set the attributes of ONE door, window or opening piece: the door|window tag, the
   * height, and (data-integrity phase 1) the sill and the type.
   *
   * Field-level and single-feature by contract. The alternative on the API
   * side is a whole-collection PUT, which makes an editor echo back every
   * feature on the sheet to change one number and races anything else editing
   * that sheet. A caller holding a selection fans it out itself.
   *
   * The blueprint owns the path and the project rides in the query string,
   * which is how the API layer spells its blueprint-first routes; the
   * project-first spelling belongs to the batch `features` endpoint above.
   *
   * A height or sill travels as the user stated it: the number, the unit and the user's
   * own words. The server checks the words contain that figure and unit (a height nobody
   * stated is refused), converts to metres, and on a sheet that is not converted yet
   * converts again into the drawing's units through the sheet's scale. None of that is
   * done here.
   *
   * On a converted sheet the write lands on the door or window: a piece's id is resolved
   * to its opening, and the answer is the opening with every piece it has (`opening_id`,
   * `resolved_from`, `pieces`).
   *
   * Refusals: 409 the feature is neither an opening nor one of its pieces (per element;
   * `reason` wrong_class), or an opening id on a sheet that is not converted (`reason` or
   * `code` legacy_sheet); 404 not_found no such feature on this sheet (per element);
   * needs_scale the sheet has no usable scale; invalid_request the words do not state the
   * figure (the same for every element, since every element gets the same body) or, with a
   * `reason`, a field this element cannot take (a sill on a door). */
  setOpeningAttributes: (
    p: Principal,
    projectId: string,
    blueprintId: string,
    featureId: string,
    body: OpeningAttributesBody,
  ) =>
    callApi<OpeningAttributes>(p, "setOpeningAttributes", {
      params: { blueprint_id: blueprintId, feature_id: featureId },
      query: { project_id: projectId },
      body,
    }),

  setOpeningPieces: (
    p: Principal,
    projectId: string,
    blueprintId: string,
    body: { ids: string[]; tag?: "door" | "window"; height?: HeightStatement },
  ) =>
    callApi<OpeningPiecesWritten>(p, "setOpeningPieces", { params: bp(projectId, blueprintId), body }),

  createFolder: (
    p: Principal,
    projectId: string,
    blueprintId: string,
    body: { name: string; parent_id?: string; color?: Rgba; dry_run?: boolean },
  ) => callApi<FolderCreated>(p, "createFolder", { params: bp(projectId, blueprintId), body }),

  moveFeatures: (
    p: Principal,
    projectId: string,
    blueprintId: string,
    body: { ids: string[]; parent_id: string; index?: number; dry_run?: boolean },
  ) => callApi<FeatureMoved>(p, "moveFeatures", { params: bp(projectId, blueprintId), body }),

  importChatAttachment: (
    p: Principal,
    body: {
      download_url: string;
      file_name?: string;
      mime_type?: string;
      project_id?: string;
    },
  ) => callApi<UploadResult>(p, "importChatAttachment", { body }),

  /** PDFs of the person's own OneDrive by name: at most ten; 409 onedrive_not_connected without a grant. */
  findOneDriveFiles: (p: Principal, query: string) =>
    callApi<OneDriveFiles>(p, "findOneDriveFiles", { body: { query } }),

  /** The API layer fetches the file itself; the same version into the same project is uploaded once. */
  importFromOneDrive: (p: Principal, body: { item_id: string; expected_name: string; project_id?: string }) =>
    callApi<OneDriveUpload>(p, "importFromOneDrive", { body }),

  /** View only: the API layer picks this connector's open panel; 409 no_open_view when there is none. */
  postViewCommand: (p: Principal, body: Record<string, unknown>) =>
    callApi<{ queued: boolean }>(p, "postViewCommand", { body }),

  locateBlueprint: (p: Principal, blueprintId: string) =>
    callApi<BlueprintLocation>(p, "locateBlueprint", { params: { blueprint_id: blueprintId } }),

  // ── query routes (behind KAMAI_QUERY_TOOLS) ────────────────────────────────────────
  // Bodies are the route models' own field names. Responses are decoded against the
  // contract schemas in query/contract.ts.

  getVocabulary: (p: Principal) =>
    callApi<Vocabulary>(p, "getVocabulary", { decode: decodeWith(vocabularySchema, "getVocabulary") }),

  querySelect: (p: Principal, projectId: string, body: Record<string, unknown>, integrity = false) =>
    callApi<SelectResult>(p, "querySelect", {
      params: { project_id: projectId },
      body,
      decode: integrity ? decodeWith(selectResultSchemaIntegrity, "querySelect") : decodeWith(selectResultSchema, "querySelect"),
    }),

  queryAggregate: (p: Principal, projectId: string, body: Record<string, unknown>, integrity = false) =>
    callApi<AggregateResult>(p, "queryAggregate", {
      params: { project_id: projectId },
      body,
      decode: integrity ? decodeWith(aggregateResultSchemaIntegrity, "queryAggregate") : decodeWith(aggregateResultSchema, "queryAggregate"),
    }),

  queryWallSurface: (p: Principal, projectId: string, body: Record<string, unknown>, integrity = false) =>
    callApi<WallSurfaceResult>(p, "queryWallSurface", {
      params: { project_id: projectId },
      body,
      decode: integrity ? decodeWith(wallSurfaceResultSchemaIntegrity, "queryWallSurface") : decodeWith(wallSurfaceResultSchema, "queryWallSurface"),
    }),

  queryTable: (
    p: Principal,
    projectId: string,
    body: {
      selection: string;
      language?: string;
      ids_per_row?: number;
      max_ids?: number;
      row?: number;
      row_key?: Record<string, string | null>;
    },
  ) =>
    callApi<TableResult>(p, "queryTable", {
      params: { project_id: projectId },
      body,
      decode: decodeWith(tableResultSchema, "queryTable"),
    }),

  queryResolve: (
    p: Principal,
    projectId: string,
    body: {
      selections: string[];
      rows: Array<{ s: number; group?: Record<string, string | null>; ids?: Record<string, string[]> }>;
      ids_per_row?: number;
      max_ids?: number;
    },
  ) =>
    callApi<ResolveResult>(p, "queryResolve", {
      params: { project_id: projectId },
      body,
      decode: decodeWith(resolveResultSchema, "queryResolve"),
    }),

  getInventory: (p: Principal, projectId: string, blueprintIds?: readonly string[]) =>
    callApi<InventoryResult>(p, "getInventory", {
      params: { project_id: projectId },
      query: { blueprint_ids: blueprintIds?.length ? blueprintIds.join(",") : undefined },
      decode: decodeWith(inventoryResultSchema, "getInventory"),
    }),

  setScale: (p: Principal, projectId: string, blueprintId: string, label: string) =>
    callApi<ScaleResult>(p, "setScale", {
      params: bp(projectId, blueprintId),
      body: { label },
      decode: decodeWith(scaleResultSchema, "setScale"),
    }),

  setRotation: (p: Principal, projectId: string, blueprintId: string, rotation: number) =>
    callApi<RotationResult>(p, "setRotation", {
      params: bp(projectId, blueprintId),
      body: { rotation },
      decode: decodeWith(rotationResultSchema, "setRotation"),
    }),

  getSheetText: (
    p: Principal,
    projectId: string,
    blueprintId: string,
    query: Record<string, string | number | undefined>,
  ) =>
    callApi<SheetTextResult>(p, "getSheetText", {
      params: bp(projectId, blueprintId),
      query,
      decode: decodeWith(sheetTextResultSchema, "getSheetText"),
    }),

  queryPrintedTables: (p: Principal, projectId: string, body: Record<string, unknown>) =>
    callApi<PrintedTablesResult>(p, "queryPrintedTables", {
      params: { project_id: projectId },
      body,
      decode: decodeWith(printedTablesResultSchema, "queryPrintedTables"),
    }),

  geometrySelect: (p: Principal, projectId: string, blueprintId: string, ids: string[], grid?: number) =>
    callApi<GeometrySelectResult>(p, "geometrySelect", {
      params: bp(projectId, blueprintId),
      body: grid === undefined ? { ids } : { ids, grid },
      decode: decodeWith(geometrySelectResultSchema, "geometrySelect"),
    }),
};

// The API layer scopes blueprints under their project, so a tool holding only a
// blueprint id needs its project first. The resolve endpoint does that lookup
// server-side in one round trip rather than walking every project from here.
export async function resolveProject(
  principal: Principal,
  blueprintId: string,
  projectId?: string,
): Promise<string> {
  if (projectId) return projectId;
  const found = await api.locateBlueprint(principal, blueprintId);
  return found.project_id;
}
