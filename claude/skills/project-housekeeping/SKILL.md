---
name: project-housekeeping
description: Keep Kamai projects and drawings in order. Use when the user wants to rename a project, see what is still processing or why a page failed, stop an upload, organise elements into legend folders, rename or recolour elements, add, delete or retype elements on a sheet, undo such an edit, have Kamai analyse sheets again (Re-process), or open a project or sheet in the Kamai app.
---

# Project housekeeping

Changes here write to the user's Kamai data. Do only what the user asked for, name what will
change before a larger edit, and after each action give its `app_url` as a link named
"Open in Kamai". Name projects, sheets and jobs by name, never by raw id.

## Projects

- Find a project with `list_blueprints` and `project_name` exactly as the user wrote it; if several
  match, ask which one.
- `update_project` changes a project's name, description or door handing convention.
- `view_projects` shows the user's projects as a panel to browse and pick from. `open_kamai` opens
  the Kamai app with a project or sheet; where no panel shows, give the `url` it returns as a link
  named "Open in Kamai".

## Processing jobs

- `list_jobs` lists a project's jobs, newest first, one per uploaded page, with status, progress and
  any error. `latest_upload` is the newest upload.
- `get_job` follows one job.
- `cancel_job` cancels a whole upload, never a single page: cancelling one page's job cancels every
  page of that upload that is still pending or running. To stop the upload the user just started,
  pass `latest_upload`'s `upload_id` as `job_id`. Before cancelling, tell the user that every
  unfinished page of that upload stops. A finished or failed job cannot be cancelled, and work
  already running on Kamai's side may still complete. Cancel only when the user asks.

## Folders and element names

1. `list_folders` gives a sheet's legend folders and their ids.
2. `create_folder` adds a folder (under `parent_id`, or at the root).
3. `move_elements` moves elements or folders into a folder on the same sheet; moved elements take
   the folder's colour.
4. `update_elements` renames or recolours elements or folders. It cannot change geometry.
5. Pass `dry_run: true` first for a change to many elements and show the user what it would do.

Element ids come from `find_elements`, `count_elements` (`element_ids`), `list_elements` or
`list_folders`.

## Edit a drawing

- `edit_drawing` adds, deletes, retypes, renames or refiles elements on one sheet, in one write,
  as the Kamai viewer does. Call `get_geometry` first to place new elements relative to what is
  there. Keep the returned `batch_id`.
- `undo_edit` with that `batch_id` reverses that one edit, only when the user asks. Without
  `batch_id` it changes nothing and lists the sheet's recent edits.
- After a timeout or a lost answer, call `undo_edit` without `batch_id` to see whether the edit
  landed before sending it again; otherwise it is made twice.

## Re-process (two steps, never in one turn)

Kamai can analyse sheets it already analysed again, with its latest version. Pages are charged to
whoever pays for the project: the account's plan or an organisation, as the quote states.

1. `quote_reprocess` runs nothing and charges nothing. Relay what the quote states, without adding
   to it: the sheets that would run (`would_accept`, by name), each sheet that would not with its
   `reason` (`would_reject`), the pages it would charge (`would_charge`), `pages_left` only when it
   is a number (null means no page limit applies or, with `ms_metered`, that the organisation is
   billed through Microsoft after use), the sheets that would run free with their `free_reason`,
   and, when `can_pay` is false, its `can_pay_reason`. Do not say what happens to items the user
   drew or edited: Kamai states that in its confirmation of the run. Then ask whether to run it,
   and wait for their answer. The quote holds for 10 minutes (`expires_at`); after that, quote
   again.
2. Only after the user says yes in their own reply, call `reprocess_sheets` with the quote's
   values copied unchanged. When Kamai asks for confirmation of the charge, in the client or as a
   "Not run" answer with a Kamai link, relay that confirmation as written, including what it says
   about items on the sheets and refunds, and nothing runs until the user confirms. A repeat of an
   accepted call charges nothing more.

Never re-run processing any other way.
