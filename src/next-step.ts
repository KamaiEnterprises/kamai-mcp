import type { ProjectPage } from "./api.ts";

const OWN_DRAWING =
  "No project of the user's own yet; a project listed here is the Kamai demo, a sample. Next steps open to the " +
  "user: explore the demo (for example, count its doors or list its rooms), or add their own drawing as a PDF ";
const EMPTY_ACCOUNT = "No project in this account yet. Next step open to the user: adding their own drawing, as a PDF ";
const ATTACHED_OR_PANEL = "attached to this chat or through the upload panel (view_upload).";
const PANEL = "through the upload panel (view_upload).";

export const OWN_DRAWING_NEXT_STEP = OWN_DRAWING + ATTACHED_OR_PANEL;
export const OWN_DRAWING_PANEL_NEXT_STEP = OWN_DRAWING + PANEL;
export const EMPTY_ACCOUNT_NEXT_STEP = EMPTY_ACCOUNT + ATTACHED_OR_PANEL;
export const EMPTY_ACCOUNT_PANEL_NEXT_STEP = EMPTY_ACCOUNT + PANEL;

export const DEMO_ONLY_NEXT_STEP =
  "Only the Kamai demo project, a sample, can be explored on this account; its own drawings cannot be added yet " +
  "(as the notice states). Next step open to the user: explore the demo (for example, count its doors or list its rooms).";

/** The first-run hint of a whole project list: set only when nothing in it is the user's own. */
export function nextStep(
  items: ProjectPage["items"],
  complete: boolean,
  notice: string | undefined,
  chatAttachments = false,
): string | undefined {
  if (!complete || !items.every((p) => p.is_demo === true)) return undefined;
  // An empty list with a notice: the notice is not known to be the demo one, so nothing is claimed.
  if (items.length === 0) return notice ? undefined : chatAttachments ? EMPTY_ACCOUNT_NEXT_STEP : EMPTY_ACCOUNT_PANEL_NEXT_STEP;
  if (notice) return DEMO_ONLY_NEXT_STEP;
  return chatAttachments ? OWN_DRAWING_NEXT_STEP : OWN_DRAWING_PANEL_NEXT_STEP;
}
