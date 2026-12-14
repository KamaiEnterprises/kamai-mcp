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
  the Kamai app with a project or sheet; outside a panel, give the `app_url` link instead.

## Processing jobs

- `list_jobs` lists a project's jobs, newest first, one per uploaded page, with status, progress and
  any error. `latest_upload` is the newest upload.
- `get_job` follows one job.
- `cancel_job` stops a job that is still pending or running; with the `upload_id` from
  `latest_upload` it stops the whole upload. A finished or failed job cannot be cancelled, and work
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

Kamai can analyse sheets it already analysed again, with its latest version. This uses pages of the
user's Kamai plan.

1. `quote_reprocess` runs nothing and charges nothing. Tell the user, in your own words, which
   sheets would run, which would be rejected and why, how many pages would be charged and how many
   their plan has left, which sheets would run free, and that everything they added themselves
   stays. Then ask whether to run it, and wait for their answer.
2. Only after the user says yes in their own reply, call `reprocess_sheets` with the quote's
   values copied unchanged. A repeat of the same call charges nothing more.

Never re-run processing any other way.
