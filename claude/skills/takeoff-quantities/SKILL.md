---
name: takeoff-quantities
description: Answer quantity questions on Kamai drawings and trace each number back to its elements on the sheet. Use when the user asks how many or how much of something is on their drawings (doors, windows, rooms, fixtures, wall length, floor area, paint or plaster area), wants a door or window schedule built from Kamai's counts, a bill of quantities, or an Excel, CSV or PDF of takeoff results, or asks where a number came from.
---

# Takeoff quantities with traceability

Every number comes from a Kamai tool, and every row can be shown on the plan. Never add results up
yourself, never page through `find_elements` to total something, and never build a spreadsheet or
PDF of Kamai data in a code sandbox: only Kamai's `export` numbers the elements on the plan.

## Before the first count on a project

Call `list_blueprints` with `project_id` and `include_inventory: true` once. Copy folder names (wall
types, legend groups) exactly from it, and note the drawing's language: room names are in that
language and carry a prefix such as "Net area: ", so search them with `name_contains`.

## Pick the tool

| Question | Tool and inputs |
|---|---|
| How many / how much / totals | `count_elements` with `category` and `group_by` |
| Which ones, their sizes, tags, handing | `find_elements` with the same filters |
| Paint, plaster or wall surface area of rooms | `calculate_wall_surface_area` |
| Where elements are, their outlines | `list_elements`, or `view_blueprint` with `refs` |

Common categories: `doors`, `windows`, `rooms`, `wet_rooms`, `walls` (plan area walls cover),
`wall_centerlines` (wall length), `fixtures`, `text`. Never count `walls` and `wall_centerlines` for
the same question: that is one wall drawn twice. A wall's area from `count_elements` is what it
covers on the plan, never its surface.

- Put every split the answer needs in one `group_by` (at most 4 keys), for example a door schedule
  is `["folder", "sub_class", "tag"]`. Send independent counts as parallel calls.
- Doors or windows of a room: find the room with `find_elements`, then filter with `related_to`
  and the room's `ref`. Never a spatial "within" test.
- Wall surface: pass a room, door or window height only when the user stated it, with their own
  words copied into the matching quote field (`room_height_quote`,
  `door_height_quote`, `window_height_quote`). Otherwise leave it out: Kamai then uses a height stored on
  the drawing or its defaults, and `defaulted_heights` says which; tell the user. Quote each room's
  `net_wall_area`. Never invent a height.

## Read the answer as given

- The first result is Kamai's answer, a zero included. Do not resend the same count with other
  wording.
- Read `notes` first. Repeat a `room_scope` note in one sentence: on a project with architectural
  sheets, Kamai counts those and leaves out sheets that draw the same things again.
- `excluded` sheets are unknown, never zero: say the answer is partial and name them. Sheets
  excluded as `timed_out` may be read again with their `blueprint_ids` (at most 25 per call).
- `needs_scale`: the sheet was counted but not measured. Ask for the scale and call `set_scale`.
- Quote `area`, `length`, `perimeter`, `width_min` and `width_max` exactly, in the units returned.
  An absent measurement does not apply; it is never zero.
- A door with no handing is "not determined", never "no handing".

## Show where each number comes from

- `render_table` with `from_result` set to the result's `selection` builds the table from Kamai's
  own rows; each row highlights its elements on the plan. Prefer it over typing a table.
- `view_blueprint` with `refs` from `find_elements` zooms to those elements, so you and the user can
  check a count against the drawing. Say what the drawing shows next to Kamai's count.
- `group_by: ["blueprint_id"]` splits a total by sheet; `folder` or `folder_path` splits it by the
  legend group the elements sit in.

## Files

`export` makes the file. For `xlsx`, `pdf` and `png` it returns a temporary link; `csv` returns
the table as text in the result, with no link:

- A table: `project_id`, `selection` from the result, `format` `xlsx`, `pdf`, `png` or `csv`,
  `language` the language you are writing in, `name` the file's title. A file that includes the
  plan numbers each row's elements #N on it: `xlsx` (unless `include_plan: false`), `png`, and
  `pdf` with `include_plan: true` (with `blueprint_ids` when the rows come from several sheets).
  A `pdf` without it is the table alone.
- A marked-up plan: `blueprint_id`, optionally `highlight` or `element_ids`; `legend: true` only
  when the user asks for a legend.
- Give a link by its `file_name` and say when it expires. Do not open or download it yourself.
  Tell the user about anything listed in `unmatched_highlight` or `missing_ids`.

Name projects and sheets by name, never by raw id, and give `app_url` as a link named
"Open in Kamai".
