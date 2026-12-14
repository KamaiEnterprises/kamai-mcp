---
name: takeoff-from-pdf
description: Run a construction takeoff on a PDF drawing with Kamai, from a new or existing project to the first quantities. Use when the user wants to upload, add or import a blueprint, floor plan or drawing set to Kamai, start a takeoff, or asks what Kamai found on a drawing they just added.
---

# Takeoff from a PDF drawing

Kamai detects rooms, walls, wall surfaces, doors, windows, stairs, elevators and plumbing and
kitchen fixtures on floor plans, and measures areas, lengths and door and window widths. It does not
detect electrical devices such as outlets or light fixtures. Say so up front when the user asks for
something outside that list.

## 1. Pick or create the project

- The user names an existing project: call `list_blueprints` with `project_name` exactly as the
  user wrote it. If several projects share that name, show each one's name and last-modified time
  and ask which one; never pick one yourself.
- The user wants a new project: call `create_project` with the name they gave (and a description
  only if they gave one).
- The user has not said: call `view_projects` so they can pick, or ask for a project name.

## 2. Add the PDF

- Call `view_upload` with the project's id: `id` from `create_project`, or `project_id` from
  `list_blueprints`. The user picks the PDF in that panel and
  watches it process there. The tool's result is the panel's starting state: do not describe the
  project's contents or the upload's outcome from it.
- If the host shows no panel (for example in a terminal), give the `app_url` that `view_upload` or
  `create_project` returned as a link named "Open in Kamai" and ask the user to add the PDF in the Kamai app, then tell you when it is
  in.
- A PDF attached to this conversation cannot be passed to Kamai from here: use the panel or the
  Kamai app.

## 3. Wait until the sheets are ready

A sheet's contents are incomplete until Kamai has finished processing it.

- `list_blueprints` with `project_id` shows `ready` for each sheet of the project.
- `list_jobs` with `project_id` shows each page's job, newest first, with status, progress and any
  error. Refer to jobs by file name, never by id.
- Do not count on or quote a sheet whose `ready` is false or whose state is processing. Tell the
  user what is still processing and offer to check again; do not poll in a tight loop.
- A failed job: tell the user its error as returned.

## 4. Read what Kamai found

1. Call `list_blueprints` with `project_id` and `include_inventory: true`. It lists what each sheet
   contains (classes, types, legend folders and counts), whether it has a scale, its units and the
   drawing's language. Something absent from an indexed sheet's inventory is not on that sheet: say
   "not detected". A sheet with status `not_indexed` is unknown, never empty.
2. For an overview of one sheet, call `view_takeoff` (a panel grouped by Areas, Lines and Objects).
   For the drawing itself, call `view_blueprint`; look at the returned image before you describe the
   drawing.
3. If a sheet reports `needs_scale`, nothing on it can be measured yet. Ask the user for the scale or
   whether to use the one printed on the sheet, then call `set_scale`. Never guess a scale.
4. For specific questions (how many doors, total wall length, a schedule), use the
   `takeoff-quantities` skill: `count_elements`, `find_elements`, `calculate_wall_surface_area`,
   then `render_table` to show the rows on the plan.

## 5. Report

- Name projects and sheets by name. Never show a raw id unless the user asks for one.
- After an action (create, upload, set a scale, export), give its `app_url` as a link named
  "Open in Kamai", never a bare URL.
- Quote measurements exactly as returned, in the drawing's own units. Never add results up
  yourself and never supply a dimension the user or the drawing did not give.
- End with one or two useful next questions, for example a door schedule by type and tag, wall
  length by wall type, or wet-room areas.
