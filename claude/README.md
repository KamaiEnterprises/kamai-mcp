# Kamai for Claude

Kamai turns PDF construction drawings into takeoff data. On floor plans it detects rooms, walls,
doors, windows, stairs, elevators and plumbing and kitchen fixtures, and measures areas, lengths and
door and window widths; it also reads the words and the tables (schedules) printed on a sheet. It
does not detect electrical devices such as outlets or light fixtures.

This plugin connects Claude to your Kamai account through Kamai's MCP server and adds skills that
teach Claude Kamai's workflows.

## What's inside

- **MCP server** `kamai`: the remote server at `https://mcp.kamai.io/mcp`, the same server as the
  Kamai AI connector in Claude's directory. Nothing runs on your machine: the plugin has no hooks,
  no commands, no scripts and no local server.
- **Skills**
  - `takeoff-from-pdf`: create a project, add a PDF drawing, follow its processing, then read and
    show the takeoff.
  - `takeoff-quantities`: answer how-many and how-much questions (doors, windows, rooms, wall
    length, wall surface area) with each number traceable to its elements on the sheet, and export
    tables and marked-up plans.
  - `sheet-text-and-schedules`: read the words and the printed tables (door, window and finish
    schedules, legends) on a sheet.
  - `project-housekeeping`: rename projects, follow or cancel processing, organise elements in
    legend folders, edit a drawing and undo an edit, and run a Re-process.

## Use it

Install the plugin, connect the Kamai connector and sign in with your Kamai account when Claude
asks. Then ask, for example: "Create a project called Riverside and let me upload the ground floor
plan", "How many doors are on the ground floor, by type?", "What is the paintable wall area of the
bathrooms?" or "Export the door schedule to Excel".

## Sign-in

You sign in with your Kamai account through Kamai's OAuth sign-in page (`auth.kamai.io`). Claude
then calls Kamai as you, with your account's access. The plugin holds no API key and asks for
none.

## Data

- **Sent to Kamai**: what Claude passes to Kamai's tools (project names, sheet and element
  references, the filters of a question, edits you ask for) goes to Kamai's MCP server at
  `mcp.kamai.io` and is processed on Kamai's servers in your Kamai account.
- **Drawings**: a PDF you add through the upload panel goes from that panel to Kamai's file storage
  on Google Cloud Storage, and Kamai processes it on its servers. Panels shown in chat load sheet
  images from the same storage. Download links for exports point to that storage and expire.
- **Opening Kamai**: the "Open in Kamai" links and the Kamai app panel open `app.kamai.io`.
- **Product analytics**: for each tool call, Kamai's server sends one usage event to its product
  analytics (PostHog, through `t.kamai.io`, PostHog's EU region). The event carries your Kamai
  user id, the tool's name, the kind of client, ids, the fixed option words a tool accepts,
  numbers and true/false values, and of a result only its counts and flags. Any other text you
  or Claude pass (names, questions, notes) is reduced to its length and script, an error to its
  class, and a list to its length; tool results themselves are not sent. A call refused because of
  your plan is recorded as its refusal code and the tool's name.
- **Nothing else**: the skills send no data to any other service.

Privacy policy: https://kamai.io/privacy-policy

## Requirements

A Kamai account. Pages are billed to the account's plan or its organisation; when a request goes
past what that allows, Kamai's answer in the conversation says so.

## Support

- Support: https://kamai.io/support
- Email: contact@kamai.io
- Developer documentation: https://kamai.io/developers/mcp
- Source: https://github.com/KamaiEnterprises/kamai-mcp

## License

[Apache-2.0](LICENSE). Copyright 2026 Kamai Enterprises LTD. The Kamai name and logo are trademarks
of Kamai Enterprises LTD and are not covered by the license.
