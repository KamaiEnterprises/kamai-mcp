import { ApiError, MESSAGES, RUN_UNAVAILABLE, planRefusalCode, type RouteName } from "./api.ts";
import { BadArgument } from "./elements.ts";

// Routes whose `invalid_request` detail is a fix message the API layer wrote for the
// caller: the query grammar's refusals ("unknown field 'x'. Known fields: …") and the
// validation handler's compact field list, which never echoes an input value. Everywhere
// else the detail stays unread, because it can carry internal wording.
const DETAIL_ROUTES: ReadonlySet<RouteName> = new Set<RouteName>([
  // The API's own sentences about that one file: not a PDF, too large, empty; they may repeat the caller's own mime type.
  "createUpload",
  "completeUpload",
  "importChatAttachment",
  "findOneDriveFiles",
  "importFromOneDrive",
  "querySelect",
  "queryAggregate",
  "queryWallSurface",
  "queryTable",
  "queryResolve",
  "getSheetText",
  "queryPrintedTables",
  "getInventory",
  "setScale",
  "geometrySelect",
  "setOpeningAttributes",
  "getGeometry",
  "setOpeningPieces",
  "createMarkup",
  "updateMarkup",
  "deleteMarkup",
  "clipMarkups",
  "editFeatures",
  "undoFeatures",
  "listFeatureBatches",
  "getEditGeometry",
]);

// Data-integrity phase 1: rows the server derives from another element take no edit from
// any client. The sentences a refusal of one becomes, worded as data.
export const DERIVED_PIECE_REFUSAL =
  "This piece follows its door or window and cannot be edited. Its door or window can be edited instead.";
export const DERIVED_SURFACE_REFUSAL =
  "This wall surface follows the doors and windows on it and cannot be edited. The door or window can be edited instead.";
const DERIVED_ANY_REFUSAL =
  "That element follows another one (a wall-surface piece follows its door or window) and cannot be edited. The door or window can be edited instead.";

/** The sentence for one row refused as derived: its door or window named when known. */
export function derivedRefusal(sourceId: string | null | undefined): string {
  return sourceId ? `${DERIVED_PIECE_REFUSAL} Its door or window is element ${sourceId}.` : DERIVED_SURFACE_REFUSAL;
}

/** Refused rows as a legend write returns them, with `detail` added to the derived ones.
 * Every other row is returned as it came. */
export function explainRefusals<T extends { reason: string; source_id?: string | null }>(
  rows: readonly T[] | null | undefined,
): Array<T & { detail?: string }> | null | undefined {
  if (!rows) return rows as null | undefined;
  return rows.map((row) => (row.reason === "derived" ? { ...row, detail: derivedRefusal(row.source_id) } : row));
}

export const NEEDS_SCALE_WITH_SET_SCALE =
  "This blueprint has no usable scale, so nothing on it can be measured. The scale printed on the sheet, as the user reads it, can be set with set_scale.";

const FINALIZE_NOT_READY =
  "The file has not reached Kamai yet: finalize works only after the file has been PUT to the signed URL.";

// The cancel route's only 409: the job already finished, failed or was cancelled (a page job finishes
// within a minute or two). Seen in Copilot 2026-10-13 01:39Z, where «still being processed» misled.
const CANCEL_FINISHED =
  "That job has already finished, so there is nothing left to cancel. get_job shows how it ended; only a job that is still pending or running can be cancelled.";

// Keyed on the status, not the code: the API layer answers a clip's 504 and 429 by status.
const CLIP_TIMEOUT =
  "Kamai took too long to make the clip PDF, so it was stopped and no link was made. A smaller box may succeed, and so may one repeat of the call; a second failure means the clip cannot be made right now.";
// Our own abort: the API layer may still finish the clip, so nothing is said about a link.
const CLIP_NO_ANSWER =
  "Kamai did not answer in time, so this call was stopped; the clip may still be finishing on the Kamai side. One repeat of the call after a moment may succeed; a second failure means the clip cannot be made right now.";
const CLIP_BUSY = "Kamai is making too many clips right now, so this one was not started. A repeat of the call after a few seconds may succeed.";

const internalError = (tool: string) =>
  `Kamai hit an internal error on ${tool}. One repeat of the call may succeed; a second failure means Kamai cannot complete it right now.`;

export interface ErrorContext {
  queryTools: boolean;
  /** KAMAI_INTEGRITY_TOOLS: a refusal of a derived row gets its own sentence. Off, as develop. */
  integrityTools?: boolean;
  /** Told the code of a plan, quota or entitlement refusal and the tool it refused. */
  refused?: (code: string, tool: string) => void;
}

/** The sentence a failed tool call puts in front of the model. Never an upstream string,
 * except the fix messages of DETAIL_ROUTES; never a status number. */
export function toolErrorText(err: unknown, tool: string, ctx: ErrorContext): string {
  if (err instanceof BadArgument) return err.message;
  if (!(err instanceof ApiError)) return internalError(tool);
  const refusal = planRefusalCode(err);
  if (refusal) ctx.refused?.(refusal, tool);
  if (ctx.integrityTools && (err.integrity?.details.reason ?? err.details.reason) === "derived") return DERIVED_ANY_REFUSAL;
  if (err.code === "invalid_request" && err.detail && err.route && DETAIL_ROUTES.has(err.route)) {
    return err.detail;
  }
  if (err.code === "needs_scale") return ctx.queryTools ? NEEDS_SCALE_WITH_SET_SCALE : err.message;
  if (err.code === "not_ready" && tool === "finalize_blueprint_upload") return FINALIZE_NOT_READY;
  if (err.code === "not_ready" && tool === "cancel_job") return CANCEL_FINISHED;
  if (err.route === "clipMarkups" && err.code === "upstream_timeout") return CLIP_NO_ANSWER;
  if (err.route === "clipMarkups" && err.status === 504) return CLIP_TIMEOUT;
  if (err.route === "clipMarkups" && err.status === 429) return CLIP_BUSY;
  // A run's unknown failure may follow its charge; the same call is the safe repeat, a new quote is not.
  if (err.route === "runReprocess" && (err.code === "internal" || !(err.code in MESSAGES))) return RUN_UNAVAILABLE;
  if (err.code === "internal" || !(err.code in MESSAGES)) return internalError(tool);
  return err.message;
}
